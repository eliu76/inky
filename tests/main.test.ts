// The wiring of the gate process: the Telegram chat and the stop socket (R3, R4, R5, R12.3), with
// the fake Telegram server and the fake calendar.

import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import https from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect, promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeClock } from '../fakes/clock.ts';
import { FAKE_TOKEN, FAKE_USER, FakeTelegramApi, refuse } from '../fakes/telegram-api.ts';
import { CHAT_FAULTS } from '../src/gate/chat.ts';
import { init, layout, startGate, type GateOptions, type RunningGate } from '../src/main.ts';
import { STOPPED } from '../src/server/stop-socket.ts';

let home: string;
let clock: FakeClock;
let telegram: FakeTelegramApi;
let calendar: FakeCalendar;
let gate: RunningGate | undefined;
let said: string[];

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-main-')));
  clock = new FakeClock();
  calendar = new FakeCalendar();
  telegram = await FakeTelegramApi.start();
  telegram.now = () => Math.floor(clock.now().getTime() / 1000);
  said = [];
  init(home, clock);
  const { settings } = layout(home);
  const text = readFileSync(settings, 'utf8');
  writeFileSync(settings, text.replace('provider: none', 'provider: google'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await gate?.close();
  gate = undefined;
  await telegram.close();
  rmSync(home, { recursive: true, force: true });
});

async function start(options: Partial<GateOptions> = {}) {
  gate = await startGate({
    home,
    clock,
    say: (line) => said.push(line),
    telegramToken: FAKE_TOKEN,
    telegramTestPort: telegram.port,
    connector: (_, beforeRequest) => {
      calendar.beforeRequest = beforeRequest;
      return calendar;
    },
    ...options,
  });
  return gate;
}

const until = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 5 });
const told = (words: string | RegExp) =>
  until(() => expect(telegram.sent.join('\n')).toMatch(words));
const stopped = () => JSON.parse(readFileSync(layout(home).stop, 'utf8')).stopped;
const polls = () => telegram.requests.filter(({ method }) => method === 'getUpdates');

/** What the user types, a second after what came before. */
function userSays(text: string, fields: Record<string, unknown> = {}) {
  clock.advance(1000);
  return telegram.say(text, fields);
}

async function create(title = 'Planning', guests = ['Sam']) {
  const socket = connect(gate!.socketPath);
  const client = new Client({ name: 'assistant', version: '1' });
  await client.connect(new StdioServerTransport(socket, socket));
  const result = await client.callTool({
    name: 'create_event',
    arguments: {
      title,
      start: '2026-03-09T14:00:00-07:00',
      end: '2026-03-09T14:30:00-07:00',
      guests,
    },
  });
  socket.destroy();
  return JSON.parse((result.content as { text: string }[])[0]!.text);
}

const code = () => /"yes (\d{6})"/.exec(telegram.sent.findLast((t) => t.includes('"yes '))!)![1]!;

function relay(bytes: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(layout(home).stopSocket, () => socket.write(bytes));
    let answer = '';
    socket.on('data', (data) => (answer += data));
    socket.on('error', reject);
    socket.on('close', () => resolve(answer));
  });
}

/** Every file Inky keeps, and everything it said, sent or logged. */
function everything(): string {
  const names = readdirSync(home, { recursive: true, withFileTypes: true });
  const files = names
    .filter((one) => one.isFile())
    .map((one) => readFileSync(join(one.parentPath, one.name), 'utf8'));
  return [...files, ...said, ...telegram.sent].join('\n');
}

describe('end to end with the fake Telegram and the fake calendar', () => {
  test('ask, approve, stop both ways, and a restart that takes no old "yes" again', async () => {
    await start();
    expect(await create()).toMatchObject({ status: 'pending_approval' });
    await told('Inky asks');
    expect(calendar.events()).toEqual([]);
    const first = code();
    userSays(`yes ${first}`);
    await told('Done:');
    expect(calendar.events()).toHaveLength(1);

    userSays('stop');
    await told('Stopped.');
    expect(stopped()).toBe(true);
    expect(await create()).toMatchObject({ status: 'refused', reason: 'stopped' });
    userSays('start');
    await told('Started.');

    expect(await relay('stop')).toBe(STOPPED);
    expect(stopped()).toBe(true);
    await until(() =>
      expect(telegram.sent.filter((t) => t.startsWith('Stopped.'))).toHaveLength(2),
    );
    // The relay gives no time of the message, so the first "start" may be an older one.
    userSays('start');
    await told('Send "start" again.');
    userSays('start');
    await until(() => expect(stopped()).toBe(false));
    await until(() => expect(telegram.pending).toEqual([]));
    expect(existsSync(layout(home).chatOffset)).toBe(true);

    await gate!.close();
    // As if Telegram had not heard that it was handled.
    telegram.nextId = 501;
    clock.advance(1000);
    const sent = telegram.sent.length;
    const old = telegram.message({ text: `yes ${first}`, date: telegram.now() - 3600 });
    telegram.pending.push({ update_id: 500, message: old });
    await start();
    await until(() => expect(telegram.pending).toEqual([]));
    userSays('hello');
    await told('That did not answer');
    expect(telegram.sent).toHaveLength(sent + 1);
    expect(calendar.events()).toHaveLength(1);
    expect(everything()).not.toContain(FAKE_TOKEN);
  });

  test('a stranger cannot approve, stop or be answered', async () => {
    await start();
    await create();
    await told('Inky asks');
    const other = { from: { id: 2000002 }, chat: { id: 2000002, type: 'private' } };
    userSays(`yes ${code()}`, other);
    userSays('stop', other);
    userSays(`yes ${code()}`, { ...other, forward_origin: {} });
    await until(() => expect(telegram.pending).toEqual([]));
    await gate!.idle();
    expect(calendar.events()).toEqual([]);
    expect(stopped()).toBe(false);
    expect(telegram.sent).toHaveLength(1);
  });

  test('a forwarded "yes" changes nothing and is answered', async () => {
    await start();
    await create();
    await told('Inky asks');
    userSays(`yes ${code()}`, { forward_origin: {} });
    await told('forwarded or quoted');
    expect(calendar.events()).toEqual([]);
  });

  test.each(['the chat', 'the relay'])('a "stop" from %s during a write', async (way) => {
    await start();
    const held = calendar.holdReply('insertEvent');
    const asked = create('Solo', []);
    await held.received;
    const before = performance.now();
    if (way === 'the chat') userSays('stop');
    else expect(await relay('start')).toBe(STOPPED);
    await until(() => expect(stopped()).toBe(true));
    expect(performance.now() - before).toBeLessThan(250);
    await told('Already being sent');
    held.release();
    await asked;
  });
});

describe('closing', () => {
  test('ends the chat, also the request that waits for messages', async () => {
    await start();
    await until(() => expect(polls()).toHaveLength(1));
    await gate!.close();
    await until(() => expect(telegram.openConnections).toBe(0));
  });

  test('a start that fails ends the chat too', async () => {
    mkdirSync(layout(home).stopSocket);
    await expect(start()).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(telegram.requests).toEqual([]);
  });

  /** A close that waits, because a reply to the user is not confirmed. */
  async function held() {
    await start();
    await until(() => expect(polls()).toHaveLength(1));
    let answer!: () => void;
    telegram.next('sendMessage', (response) => {
      answer = () => refuse(response, 400, 'Bad Request');
    });
    userSays('hello');
    await until(() => expect(answer).toBeDefined());
    const closing = gate!.close();
    return { closing, answer: () => answer() };
  }

  test('takes nothing more from the chat, and a "stop" sent meanwhile comes again', async () => {
    const { closing, answer } = await held();
    userSays('stop');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(stopped()).toBe(false);
    answer();
    await closing;
    expect(telegram.pending).toHaveLength(1);
    const asked = telegram.requests.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(telegram.requests).toHaveLength(asked);

    await start();
    await until(() => expect(stopped()).toBe(true));
    await told('Stopped.');
  });

  test('still takes a "stop" from the relay, which holds after it', async () => {
    const { closing, answer } = await held();
    expect(await relay('stop')).toBe(STOPPED);
    answer();
    await closing;
    expect(stopped()).toBe(true);
    expect(existsSync(layout(home).stopSocket)).toBe(false);
  });

  test('ends within its limit although Telegram answers nothing', async () => {
    await start();
    telegram.next('sendMessage', () => {});
    userSays('hello');
    await until(() => expect(telegram.requests.at(-1)!.method).toBe('sendMessage'));
    const before = performance.now();
    await gate!.close();
    expect(performance.now() - before).toBeLessThan(5000);
  }, 10_000);
});

describe('the chat ID and the faults', () => {
  test('the chat ID is read anew, and the last valid one serves while the file is broken', async () => {
    await start();
    const { settings } = layout(home);
    const text = readFileSync(settings, 'utf8');
    userSays('hello');
    await told('That did not answer');

    writeFileSync(settings, 'x: 1');
    userSays('stop');
    await told('Stopped.');

    writeFileSync(settings, text.replaceAll(String(FAKE_USER), '5'));
    const sends = () => telegram.requests.filter(({ method }) => method === 'sendMessage');
    userSays('hello', { from: { id: 5 }, chat: { id: 5, type: 'private' } });
    await until(() => expect(sends().at(-1)!.body['chat_id']).toBe('5'));
  });

  test('lost messages are told on the console in fixed words', async () => {
    telegram.next('getUpdates', (response) => refuse(response, 409, `Conflict ${FAKE_TOKEN}`));
    await start();
    await until(() => expect(said).toContain(CHAT_FAULTS.another_poller));
    expect(everything()).not.toContain(FAKE_TOKEN);
  });

  test('an error that holds the address does not bring the token out', async () => {
    vi.spyOn(https, 'request').mockImplementation(() => {
      throw new Error(`https://api.telegram.org/bot${FAKE_TOKEN}/getUpdates`);
    });
    await start({ telegramTestPort: undefined });
    await until(() => expect(said).toContain(CHAT_FAULTS.unreachable));
    await gate!.close();
    expect(everything()).not.toContain(FAKE_TOKEN);
  });
});

describe('the token', () => {
  test.each([
    'SECRET',
    '12345:SECRET/../sendMessage',
    '12345:SECRET?x=1',
    '12345:SECRET@example.org',
    ' 12345:SECRET',
    '12345:SECRET\n',
    `12345:SECRET${'a'.repeat(200)}`,
  ])('a malformed one, %j, stops the start and is not repeated', async (telegramToken) => {
    const error = await start({ telegramToken }).then(
      () => expect.fail('it started'),
      (error: Error) => error,
    );
    expect(error.message).toMatch(/^TELEGRAM_BOT_TOKEN is not a Telegram bot token\. /);
    expect(inspect(error)).not.toContain('SECRET');
    expect(everything()).not.toContain('SECRET');
    expect(telegram.requests).toEqual([]);
    // Nothing is left that would hinder the next start.
    await start();
  });

  test.each([undefined, ''])('with %j there is no chat, and it says so', async (telegramToken) => {
    await start({ telegramToken });
    expect(said.join('\n')).toContain('No chat is connected (no TELEGRAM_BOT_TOKEN)');
    expect(await create()).toMatchObject({ status: 'refused', reason: 'chat_unavailable' });
    expect(await relay('stop')).toBe(STOPPED);
    expect(stopped()).toBe(true);
    expect(telegram.requests).toEqual([]);
  });

  // The command as the owner runs it. Its requests are caught before they leave the program, and
  // tests/setup/no-network.ts blocks any that would not be.
  const CATCH = `data:text/javascript,
    import https from 'node:https';
    https.request = (to) => {
      console.error('ASKED', to.hostname, 'TOKEN LEFT', 'TELEGRAM_BOT_TOKEN' in process.env);
      throw new Error(to.path);
    };`;
  const command = (token: string) => {
    const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
    const env = { PATH: process.env['PATH'], INKY_HOME: home, TELEGRAM_BOT_TOKEN: token };
    const running = promisify(execFile)(process.execPath, ['--import', CATCH, main, 'gate'], {
      env,
      timeout: 15_000,
    });
    let output = '';
    running.child.stdout!.on('data', (data) => (output += data));
    running.child.stderr!.on('data', (data) => (output += data));
    return { running, child: running.child, output: () => output };
  };
  const useNoCalendar = () => {
    const { settings } = layout(home);
    writeFileSync(settings, readFileSync(settings, 'utf8').replace('google', 'none'));
  };

  test('the gate command makes the chat from the environment, and keeps the token', async () => {
    useNoCalendar();
    const gate = command(FAKE_TOKEN);
    await vi.waitFor(() => expect(gate.output()).toContain(CHAT_FAULTS.unreachable), {
      timeout: 10_000,
    });
    gate.child.kill('SIGTERM');
    await gate.running;
    expect(gate.output()).toContain('ASKED api.telegram.org TOKEN LEFT false');
    expect(gate.output()).not.toContain('No chat is connected');
    expect(gate.output()).not.toContain(FAKE_TOKEN);
    expect(everything()).not.toContain(FAKE_TOKEN);
  }, 20_000);

  test('the gate command with a malformed one ends with the message alone', async () => {
    const gate = command('12345:SECRET/x');
    await expect(gate.running).rejects.toMatchObject({ code: 1 });
    expect(gate.output()).toContain('TELEGRAM_BOT_TOKEN is not a Telegram bot token');
    expect(gate.output()).not.toContain('SECRET');
    expect(gate.output()).not.toMatch(/^\s+at /m);
  }, 20_000);
});
