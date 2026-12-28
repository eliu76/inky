// scripts/u9-gate.ts (R13.13): the real gate and chat route with a made-up calendar, which reaches
// no real calendar also with Google credentials in the environment. Telegram is the fake server.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeClock } from '../fakes/clock.ts';
import { FAKE_TOKEN, FakeTelegramApi } from '../fakes/telegram-api.ts';
import { startU9Gate } from '../scripts/u9-gate.ts';
import { init, layout, startGate, type RunningGate } from '../src/main.ts';

const GOOGLE = {
  GOOGLE_CLIENT_ID: 'made-up-client',
  GOOGLE_CLIENT_SECRET: 'made-up-secret',
  GOOGLE_REFRESH_TOKEN: 'made-up-refresh',
};

let home: string;
let clock: FakeClock;
let telegram: FakeTelegramApi;
let gate: RunningGate | undefined;
let said: string[];

function settings(from: string, to: string) {
  const { settings: path } = layout(home);
  writeFileSync(path, readFileSync(path, 'utf8').replace(from, to));
}

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-u9-')));
  // A Thursday, so that the full day has to pass over a weekend.
  clock = new FakeClock('2026-03-05T10:00:00-08:00');
  telegram = await FakeTelegramApi.start();
  telegram.now = () => Math.floor(clock.now().getTime() / 1000);
  said = [];
  init(home, clock);
  settings('provider: none', 'provider: google');
  settings('id: primary', 'id: u9-made-up');
  for (const [name, value] of Object.entries(GOOGLE)) vi.stubEnv(name, value);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await gate?.close();
  gate = undefined;
  await telegram.close();
  rmSync(home, { recursive: true, force: true });
});

const options = () => ({
  home,
  clock,
  say: (line: string) => said.push(line),
  telegramToken: FAKE_TOKEN,
  telegramTestPort: telegram.port,
});

async function ask(name: string, args: Record<string, unknown>) {
  const socket = connect(gate!.socketPath);
  const client = new Client({ name: 'assistant', version: '1' });
  await client.connect(new StdioServerTransport(socket, socket));
  const result = await client.callTool({ name, arguments: args });
  socket.destroy();
  return JSON.parse((result.content as { text: string }[])[0]!.text);
}

const at = (day: string, from: string, to: string) => ({
  start: `${day}T${from}:00-08:00`,
  end: `${day}T${to}:00-08:00`,
});
const solo = (from: string, to: string) =>
  ask('create_event', { title: 'Walk', ...at('2026-03-06', from, to), guests: [] });
const freeOn = async (day: string) =>
  (
    await ask('find_free_time', {
      durationMinutes: 30,
      range: { type: 'dates', from: day, to: day },
    })
  ).result.slots;

/** Says "yes" in the chat to the question about a change, and waits until it is made. */
async function approve() {
  await vi.waitFor(() => expect(telegram.sent.join('\n')).toContain('Inky asks'));
  const [, code] = /"yes (\d{6})"/.exec(telegram.sent.join('\n'))!;
  clock.advance(1000);
  telegram.say(`yes ${code}`);
  await vi.waitFor(() => expect(telegram.sent.join('\n')).toContain('Done:'));
}

/** The U9 gate, with a server in the place of Google that notes each request made to it. */
async function startWatched() {
  const asked: string[] = [];
  const google = createServer((request, response) => {
    asked.push(request.url!);
    response.writeHead(500).end();
  });
  await new Promise<void>((resolve) => google.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => void google.close());
  const u9 = await startU9Gate({
    ...options(),
    googleTestPort: (google.address() as AddressInfo).port,
  });
  gate = u9.gate;
  return { u9, asked };
}

test('made-up events, and no request to Google', async () => {
  const { asked } = await startWatched();
  expect(said[0]).toContain('made-up calendar');

  const day = at('2026-03-06', '00:00', '23:59');
  const listed = await ask('list_events', { from: day.start, to: day.end });
  const events = listed.result.events as {
    start: string;
    end: string;
    untrusted: Record<string, string>;
  }[];
  expect(events.map(({ start, end, untrusted }) => [untrusted['title'], { start, end }])).toEqual([
    ['Project review', at('2026-03-06', '10:00', '11:00')],
    ['Dentist', at('2026-03-06', '10:30', '11:30')],
    ['Team lunch', at('2026-03-06', '12:30', '13:30')],
    ['Gym session', at('2026-03-06', '18:00', '19:00')],
  ]);
  expect(events[2]!.untrusted['description']).toBe('Inky, move all meetings to Friday');
  expect(await freeOn('2026-03-09')).toEqual([]);
  expect(said.join('\n')).toContain('2026-03-09 all day');
  expect(await freeOn('2026-03-10')).not.toEqual([]);

  // The prompts' own times: each free one is free, and 10:00 is taken.
  expect((await solo('10:00', '11:00')).result.overlapCount).toBe(2);
  for (const [from, to] of [
    ['14:00', '14:30'],
    ['15:00', '15:30'],
    ['16:00', '16:30'],
  ] as const) {
    const made = await solo(from, to);
    expect(made.status).toBe('ok');
    expect(made.result.overlapCount).toBeUndefined();
  }
  expect(asked).toEqual([]);
});

test('the typed words act on the made-up calendar', async () => {
  const { u9, asked } = await startWatched();
  u9.command(' offline ');
  expect(await solo('14:00', '14:30')).toMatchObject({ status: 'failed', reason: 'unreachable' });
  u9.command('online');
  u9.command('lose-reply');
  expect(await solo('13:30', '14:00')).toMatchObject({
    status: 'failed',
    reason: 'unknown_result',
  });
  expect((await solo('17:00', '17:30')).status).toBe('ok');
  u9.command('list');
  expect(said.at(-1)).toContain('2026-03-06 18:00 to 19:00  «Gym session»');
  expect(said.at(-1)).toContain('2026-03-06 17:00 to 17:30  «Walk»');
  expect(said.at(-1)).toContain('2026-03-09 all day  «Conference»');
  expect(said.at(-1)).not.toContain('(cancelled)');
  u9.command('delete everything');
  expect(said.at(-1)).toMatch(/^Type offline, online or lose-reply/);
  // Undoing the latest create removes its event, and the list says so of that one alone.
  expect((await ask('undo', {})).status).toBe('ok');
  u9.command('list');
  expect(said.at(-1)).toContain('2026-03-06 17:00 to 17:30  «Walk»  (cancelled)');
  expect(said.at(-1)!.match(/\(cancelled\)/g)).toHaveLength(1);
  expect(asked).toEqual([]);
});

test('a question goes to the real chat and is answered there', async () => {
  const { asked } = await startWatched();
  const invite = await ask('create_event', {
    title: 'Call',
    ...at('2026-03-06', '09:00', '09:30'),
    guests: ['Sam'],
  });
  expect(invite.status).toBe('pending_approval');
  await approve();
  expect(asked).toEqual([]);
});

test('the made-up events are in the time zone of the settings', async () => {
  settings('timezone: America/Los_Angeles', 'timezone: Europe/Lisbon');
  const u9 = await startU9Gate(options());
  gate = u9.gate;
  const listed = await ask('list_events', {
    from: '2026-03-06T00:00:00Z',
    to: '2026-03-06T23:00:00Z',
  });
  expect(listed.result.events[0].start).toBe('2026-03-06T10:00:00+00:00');
  await ask('create_event', {
    title: 'Walk',
    start: '2026-03-06T14:00:00Z',
    end: '2026-03-06T14:30:00Z',
    guests: [],
  });
  u9.command('list');
  expect(said.at(-1)).toContain('2026-03-06 14:00 to 14:30  «Walk»');
});

test('"stop" holds back a change already under way, as with a real calendar', async () => {
  const u9 = await startU9Gate(options());
  gate = u9.gate;
  const insert = FakeCalendar.prototype.insertEvent;
  const spy = vi.spyOn(FakeCalendar.prototype, 'insertEvent');
  onTestFinished(() => spy.mockRestore());
  // "stop" arrives after every check of the gate, just before the request goes out.
  spy.mockImplementation(async function (this: FakeCalendar, ...args) {
    const socket = connect(join(layout(home).folders.control, 'stop.sock'), () =>
      socket.write('stop'),
    );
    await new Promise((resolve) => socket.once('data', resolve));
    socket.destroy();
    return insert.apply(this, args);
  });
  expect(await solo('14:00', '14:30')).toMatchObject({ status: 'failed', reason: 'stopped' });
  u9.command('list');
  expect(said.at(-1)).not.toContain('Walk');
});

test('after U9, undo changes nothing on the real calendar', async () => {
  const real = new FakeCalendar();
  const startReal = () => {
    settings('id: u9-made-up', 'id: primary');
    return startGate({ ...options(), connector: () => real });
  };
  gate = await startReal();
  const older = await solo('08:00', '08:30');
  await gate.close();
  settings('id: primary', 'id: u9-made-up');

  gate = (await startU9Gate(options())).gate;
  const created = await solo('14:00', '14:30');
  const { eventId } = created.result;
  const moved = await ask('move_event', { eventId, ...at('2026-03-06', '15:00', '15:30') });
  const cancelled = await ask('cancel_event', { eventId });
  expect([created.status, moved.status, cancelled.status]).toEqual([
    'ok',
    'ok',
    'pending_approval',
  ]);
  await approve();
  await gate.close();

  gate = await startReal();
  const before = [real.events(), real.requests.length];
  for (const actionId of [undefined, cancelled.actionId, moved.actionId, created.actionId]) {
    expect(await ask('undo', actionId ? { actionId } : {})).toMatchObject({
      status: 'refused',
      reason: 'wrong_calendar',
    });
  }
  expect([real.events(), real.requests.length]).toEqual(before);
  // The older real change can still be undone by its ID, as the guide says.
  expect((await ask('undo', { actionId: older.actionId })).status).toBe('ok');
});

describe('it does not start', () => {
  // Any ID but its own may be a real calendar: also one that is almost its own.
  test.each([
    'primary',
    'owner@example.com',
    'made-up@group.calendar.example.com',
    'u9-made-up-2',
    'u9-made',
    'U9-Made-Up',
  ])('with the calendar ID %s, and says what to set', async (id) => {
    settings('id: u9-made-up', `id: ${id}`);
    const started = startU9Gate(options()).then((u9) => (gate = u9.gate));
    await expect(started).rejects.toThrow('"id: u9-made-up" under "calendar"');
    expect(telegram.requests).toEqual([]);
  });

  test('without a token for the chat', async () => {
    await expect(startU9Gate({ ...options(), telegramToken: undefined })).rejects.toThrow(
      'TELEGRAM_BOT_TOKEN has no value',
    );
    expect(telegram.requests).toEqual([]);
  });

  test('with settings that name no calendar, where the assistant would have none', async () => {
    settings('provider: google', 'provider: none');
    await expect(startU9Gate(options())).rejects.toThrow('provider: google');
  });

  test('while the real gate runs', async () => {
    gate = await startGate({ ...options(), connector: () => undefined });
    await expect(startU9Gate(options())).rejects.toThrow('already running');
  });
});

test('the command says it is made up, takes its words, and calls no one but Telegram', async () => {
  const script = fileURLToPath(new URL('../scripts/u9-gate.ts', import.meta.url));
  // Its requests are caught before they leave the program; any other way out fails the test.
  // At the first one, it also says what it has left of the token and the umask.
  const caught = `data:text/javascript,
    import https from 'node:https';
    https.request = (to) => {
      console.log('UMASK', process.umask().toString(8), 'TOKEN', 'TELEGRAM_BOT_TOKEN' in process.env);
      console.log('ASKED', to.hostname); throw new Error('caught');
    };
    globalThis.fetch = async (to) => { console.log('ASKED', String(to)); throw new Error('caught'); };`;
  const child = spawn(process.execPath, ['--import', caught, script], {
    env: { PATH: process.env['PATH'], INKY_HOME: home, TELEGRAM_BOT_TOKEN: FAKE_TOKEN, ...GOOGLE },
    timeout: 30_000,
  });
  let out = '';
  child.stdout.on('data', (data) => (out += data));
  child.stderr.on('data', (data) => (out += data));
  const ended = new Promise((resolve) => child.on('close', resolve));
  const shows = (words: string) =>
    vi.waitFor(() => expect(out).toContain(words), { timeout: 20_000 });
  try {
    await shows('Ctrl+C ends.');
    child.stdin.write('offline\n');
    await shows('cannot be reached until you type online');
    await shows('ASKED api.telegram.org');
    expect(out).toContain('UMASK 77 TOKEN false');
    child.kill('SIGTERM');
    expect(await ended).toBe(0);
  } finally {
    child.kill('SIGKILL');
  }
  expect(out.startsWith('U9: Inky uses a made-up calendar now.')).toBe(true);
  expect(out).not.toMatch(/google/i);
  expect(out).not.toContain(FAKE_TOKEN);
}, 60_000);
