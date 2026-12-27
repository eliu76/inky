// The whole gate process with the Google connection (T14b), against the loopback imitation of
// `fakes/google-api.ts`. Every credential here is made up. No request can reach Google: the only
// address a test can choose is a port on this computer, and `setup/no-network.ts` blocks all else.

import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import https from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { asReply, FAKE_CREDENTIALS, FakeGoogleApi, reply } from '../fakes/google-api.ts';
import { MAX_REPLY_MARKS } from '../src/calendar/google.ts';
import { init, layout, startGate, type GateOptions, type RunningGate } from '../src/main.ts';
import type { GateResponse } from '../src/types.ts';

const VARIABLES = {
  GOOGLE_CLIENT_ID: FAKE_CREDENTIALS.clientId,
  GOOGLE_CLIENT_SECRET: FAKE_CREDENTIALS.clientSecret,
  GOOGLE_REFRESH_TOKEN: FAKE_CREDENTIALS.refreshToken,
};
/** Stands for whatever text a reply of Google may hold. */
const MARKER = 'MARKER-from-google';
const SECRETS = [...Object.values(FAKE_CREDENTIALS), 'made-up-access-token', MARKER];

const at = (time: string) => `2026-03-09T${time}:00-07:00`;
const TIMES = { start: at('10:00'), end: at('10:30') };
const LATER = { start: at('14:00'), end: at('14:30') };
const RANGE = { from: at('00:00'), to: at('23:00') };
const CREATE = { title: 'Planning', ...LATER, guests: [] as string[] };

let home: string;
let clock: FakeClock;
let calendar: FakeCalendar;
let api: FakeGoogleApi;
let chat: FakeChat;
let said: string[];
/** Every response the assistant got, as text. */
let responses: string[];
let running: RunningGate | undefined;

beforeEach(async () => {
  for (const [name, value] of Object.entries(VARIABLES)) vi.stubEnv(name, value);
  home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-goog-')));
  clock = new FakeClock();
  init(home, clock);
  const { settings } = layout(home);
  writeFileSync(
    settings,
    readFileSync(settings, 'utf8').replace('provider: none', 'provider: google'),
  );
  calendar = new FakeCalendar();
  api = await FakeGoogleApi.start(calendar);
  chat = new FakeChat({ clock });
  said = [];
  responses = [];
  running = undefined;
});

afterEach(async () => {
  await running?.close();
  await api.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  let log = '';
  try {
    log = readFileSync(layout(home).log, 'utf8');
  } catch {
    // No entry was written.
  }
  rmSync(home, { recursive: true, force: true });
  const shown = [log, ...said, ...responses, ...chat.sent].join('\n');
  for (const secret of SECRETS) expect(shown).not.toContain(secret);
});

async function start(more: Partial<GateOptions> = {}): Promise<RunningGate> {
  running = await startGate({
    home,
    clock,
    chat,
    say: (line) => said.push(line),
    googleTestPort: api.port,
    ...more,
  });
  return running;
}

async function ask(
  name: string,
  args: Record<string, unknown> = {},
  socketPath = running!.socketPath,
): Promise<any> {
  const socket = connect(socketPath);
  const client = new Client({ name: 'assistant', version: '1' });
  await client.connect(new StdioServerTransport(socket, socket));
  const result = await client.callTool({ name, arguments: args });
  socket.destroy();
  const { text } = (result.content as { text: string }[])[0]!;
  responses.push(text);
  return JSON.parse(text) as GateResponse;
}

async function say(text: string): Promise<void> {
  await chat.asUser(text);
  await running!.idle();
}
const code = () => /"yes (\d{6})"/.exec(chat.sent.findLast((t) => t.startsWith('Inky asks'))!)![1];

const seed = (id: string) =>
  calendar.seed({
    id,
    summary: 'Review',
    start: { dateTime: TIMES.start },
    end: { dateTime: TIMES.end },
  });
const sent = () => api.requests.map((request) => request.method);
const written = () => sent().filter((method) => method !== 'GET');
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const records = (): { state: string }[] => {
  try {
    return json(layout(home).undo).records;
  } catch {
    return [];
  }
};
const counted = (): unknown[] => json(layout(home).limit).changes;
const quiet = () => vi.waitFor(() => expect(api.openConnections).toBe(0), { timeout: 2000 });

/** Holds the next request to the calendar until the test answers it. */
function hold() {
  const arrived = Promise.withResolvers<ServerResponse>();
  api.next((response) => arrived.resolve(response));
  return arrived.promise;
}

describe('the whole process with Google (criterion 8)', () => {
  test('reads the calendar with the credentials of the environment', async () => {
    seed('mine1');
    await start();
    expect(await ask('list_events', RANGE)).toMatchObject({
      status: 'ok',
      result: { events: [{ eventId: 'mine1' }] },
    });
    expect(api.refreshes).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(api.refreshes[0]!.body))).toMatchObject({
      client_id: FAKE_CREDENTIALS.clientId,
      client_secret: FAKE_CREDENTIALS.clientSecret,
      refresh_token: FAKE_CREDENTIALS.refreshToken,
    });
    expect(said.join('\n')).not.toContain('No calendar');
    await quiet();
  });

  test('creates a solo event at once', async () => {
    await start();
    expect(await ask('create_event', CREATE)).toMatchObject({ status: 'ok' });
    expect(calendar.events()).toMatchObject([{ summary: 'Planning' }]);
    expect(written()).toEqual(['POST']);
    expect(calendar.invites).toEqual([]);
    expect(records()).toMatchObject([{ state: 'done' }]);
    await quiet();
  });

  test('invites only after "yes"', async () => {
    await start();
    const asked = await ask('create_event', { ...CREATE, guests: ['Sam'] });
    expect(asked).toMatchObject({ status: 'pending_approval' });
    expect(written()).toEqual([]);
    await say(`yes ${code()}`);
    expect(written()).toEqual(['POST']);
    expect(calendar.invites).toMatchObject([{ kind: 'invite', to: ['sam@example.com'] }]);
    expect(chat.sent.at(-1)).toMatch(/^Done: /);
  });

  test('"stop" between the read and the write keeps the write back', async () => {
    const event = seed('mine1');
    await start();
    const held = hold();
    const moving = ask('move_event', { eventId: 'mine1', ...LATER });
    const response = await held;
    await say('stop');
    reply(response, 200, asReply(event));
    expect(await moving).toMatchObject({ status: 'failed', reason: 'stopped' });
    expect(written()).toEqual([]);
    expect(await ask('list_events', RANGE)).toMatchObject({ reason: 'stopped' });
    expect(sent()).toEqual(['GET']);
    await quiet();
  });

  test('"stop" during a write names it, and nothing more is sent', async () => {
    await start();
    api.next((response) => reply(response, 200, { kind: 'calendar#events', items: [] }));
    const held = hold();
    const creating = ask('create_event', CREATE);
    const response = await held;
    await say('stop');
    expect(chat.sent.at(-1)).toContain('Create an event, Monday 2026-03-09 14:00');
    reply(response, 500, { error: { message: MARKER } });
    expect(await creating).toMatchObject({ status: 'failed', reason: 'unknown_result' });
    expect(await ask('create_event', CREATE)).toMatchObject({ reason: 'stopped' });
    expect(written()).toEqual(['POST']);
    expect(records()).toMatchObject([{ state: 'unknown' }]);
    await quiet();
  });

  test('expired access: "try again" first, expired once the refresh is refused', async () => {
    await start();
    await ask('list_events', RANGE);
    calendar.authExpired = true;
    expect(await ask('list_events', RANGE)).toMatchObject({
      reason: 'try_again',
      message: 'Your calendar did not take the request just now. Try again later.',
    });
    expect(await ask('list_events', RANGE)).toMatchObject({
      reason: 'auth_expired',
      message: 'Access to your calendar has expired. It has to be connected again.',
    });
  });

  test('a 401 to a write says "try again" and it is not sent again', async () => {
    await start();
    await ask('list_events', RANGE);
    api.requests.length = 0;
    api.next((response) => reply(response, 200, { kind: 'calendar#events', items: [] }));
    api.next((response) => reply(response, 401, { error: { message: MARKER } }));
    expect(await ask('create_event', CREATE)).toMatchObject({
      reason: 'try_again',
      message:
        'Your calendar did not take the request just now. Nothing was changed. Try again later.',
    });
    expect(sent()).toEqual(['GET', 'POST']);
  });

  const reason = (word: string) => ({
    error: { message: MARKER, errors: [{ reason: word, message: MARKER }] },
  });
  const LATER_READ = 'Your calendar did not take the request just now. Try again later.';
  const LATER_WRITE =
    'Your calendar did not take the request just now. Nothing was changed. Try again later.';
  const DOWN_READ =
    'Your calendar turned the request down. Check the settings and your rights to this calendar.';
  const DOWN_WRITE =
    'Your calendar turned the request down. Nothing was changed. Check the settings and your rights to this calendar.';

  test.each([
    ['429', 429, reason('x'), 'try_again', LATER_READ, LATER_WRITE],
    ['a 403 rate limit', 403, reason('rateLimitExceeded'), 'try_again', LATER_READ, LATER_WRITE],
    ['a 403 without rights', 403, reason('forbidden'), 'turned_down', DOWN_READ, DOWN_WRITE],
    ['400', 400, reason('invalid'), 'turned_down', DOWN_READ, DOWN_WRITE],
  ])('%s is said as it is', async (_, status, body, kind, onRead, onWrite) => {
    await start();
    api.next((response) => reply(response, status, body));
    expect(await ask('list_events', RANGE)).toMatchObject({ reason: kind, message: onRead });
    // The read before the write is let through; the write is turned down.
    api.next((response) => reply(response, 200, { kind: 'calendar#events', items: [] }));
    api.next((response) => reply(response, status, body));
    expect(await ask('create_event', CREATE)).toMatchObject({ reason: kind, message: onWrite });
    expect(written()).toEqual(['POST']);
    // Certain that nothing changed, so nothing to undo. It was sent, so it stays counted.
    expect(records()).toEqual([]);
    expect(counted()).toHaveLength(1);
  });

  test('an approved invite that is rate limited is used up and not sent again', async () => {
    await start();
    await ask('create_event', { ...CREATE, guests: ['Sam'] });
    api.next((response) => reply(response, 200, { kind: 'calendar#events', items: [] }));
    api.next((response) => reply(response, 429, reason('x')));
    await say(`yes ${code()}`);
    expect(chat.sent.at(-1)).toContain(`${LATER_WRITE} Its approval is used up.`);
    expect(written()).toEqual(['POST']);
  });
});

describe('a reply that is too large is not called unreachable', () => {
  const IN_RANGE =
    'There is too much in your calendar for that range to read at once, so none is shown. Ask for a shorter range.';
  const AROUND =
    'Your calendar holds too much at or around that event or time to read at once, so Inky could not check it. Nothing was changed. You can make this change in your calendar yourself.';
  const huge = (response: ServerResponse) =>
    reply(response, 200, {
      kind: 'calendar#events',
      items: [],
      x: Array<number>(MAX_REPLY_MARKS).fill(0),
    });

  test.each([
    ['list_events', RANGE, IN_RANGE],
    ['create_event', CREATE, AROUND],
    ['cancel_event', { eventId: 'meeting' }, AROUND],
  ])('%s says so, and changes nothing', async (name, args, message) => {
    await start();
    api.next(huge);
    expect(await ask(name, args)).toMatchObject({
      status: 'failed',
      reason: 'too_large',
      message,
    });
    expect(written()).toEqual([]);
    expect(chat.sent).toEqual([]);
  });
});

describe('what is given back after a write (criterion 5)', () => {
  const emptyList = (response: ServerResponse) =>
    reply(response, 200, { kind: 'calendar#events', items: [] });

  test('nothing, where the result is unknown', async () => {
    await start();
    api.next(emptyList);
    api.next((response) => reply(response, 503));
    expect(await ask('create_event', CREATE)).toMatchObject({ reason: 'unknown_result' });
    expect(records()).toMatchObject([{ state: 'unknown' }]);
    expect(counted()).toHaveLength(1);
  });

  test('both, where the refresh was refused and nothing was sent', async () => {
    await start();
    api.nextToken((response) => reply(response, 400, { error: 'invalid_grant' }));
    expect(await ask('create_event', CREATE)).toMatchObject({ reason: 'auth_expired' });
    expect(api.requests).toEqual([]);
    expect(records()).toEqual([]);
    expect(counted()).toEqual([]);
  });

  test('the claim of an undo that was turned down, so that it can be tried again', async () => {
    await start();
    await ask('create_event', CREATE);
    const [made] = calendar.events();
    api.next((response) => reply(response, 200, asReply(made!)));
    api.next((response) => reply(response, 429));
    expect(await ask('undo')).toMatchObject({ reason: 'try_again' });
    expect(records()).toMatchObject([{ state: 'done' }]);
    expect(await ask('undo')).toMatchObject({ status: 'ok' });
  });
});

describe('no socket is left (criterion 7)', () => {
  test('a refused refresh whose body never ends', async () => {
    await start();
    const closed = Promise.withResolvers<void>();
    api.nextToken((response) => {
      response.socket!.once('close', () => closed.resolve());
      response.writeHead(400, { 'content-length': '1000' });
      response.write('{"error":');
    });
    expect(await ask('list_events', RANGE)).toMatchObject({ reason: 'auth_expired' });
    // Far less than the time limit of a request, which would end it too.
    await quiet();
    await closed.promise;
  });

  test.each(['token', 'calendar'])(
    'a gate that is closed while the %s is silent',
    async (which) => {
      await start();
      const arrived = Promise.withResolvers<void>();
      const silent = () => arrived.resolve();
      if (which === 'token') api.nextToken(silent);
      else api.next(silent);
      const reading = ask('list_events', RANGE).catch(() => {});
      await arrived.promise;
      expect(api.openConnections).toBeGreaterThan(0);
      await running!.close();
      running = undefined;
      await quiet();
      void reading;
    },
  );
});

describe('the start (criteria 1 to 3)', () => {
  test.each(Object.keys(VARIABLES))('without %s it does not start, and names it', async (name) => {
    for (const value of [undefined, '', '   ']) {
      vi.stubEnv(name, value);
      const error = await start().then(
        () => expect.fail('it started'),
        (thrown: Error) => thrown,
      );
      expect(error.message).toBe(
        `Inky did not start: the settings name the Google calendar, but the environment has no value for ${name}.`,
      );
      said.push(error.message);
    }
    // The lock was given back.
    vi.stubEnv(name, VARIABLES[name as keyof typeof VARIABLES]);
    await start();
  });

  test('without a gate chat it does not start, and says why', async () => {
    const { settings } = layout(home);
    await expect(start({ chat: undefined })).rejects.toThrow(
      `Inky did not start: the Google calendar needs the gate's own chat, and none is connected. Without it no question could be answered and "stop" could not be sent. To start without a calendar, set calendar.provider to none in ${settings}.`,
    );
    expect([...api.requests, ...api.refreshes]).toEqual([]);
  });

  test.each([
    ['a calendar', () => new FakeCalendar()],
    ['nothing', () => undefined],
  ])('a connector that returns %s takes the place of Google', async (name, made) => {
    const out = vi.spyOn(https, 'request');
    await start({ connector: made, googleTestPort: undefined });
    await ask('list_events', RANGE);
    if (name === 'nothing') {
      expect(said.join('\n')).toContain('No calendar is connected');
      expect(await ask('list_events', RANGE)).toMatchObject({ reason: 'not_connected' });
    }
    expect([...api.requests, ...api.refreshes]).toEqual([]);
    expect(out).not.toHaveBeenCalled();
  });

  test('a connector needs neither credentials nor a chat', async () => {
    for (const name of Object.keys(VARIABLES)) vi.stubEnv(name, undefined);
    await start({ connector: () => undefined, chat: undefined });
  });

  test('without a provider nothing of Google is needed', async () => {
    for (const name of Object.keys(VARIABLES)) vi.stubEnv(name, undefined);
    const { settings } = layout(home);
    writeFileSync(settings, readFileSync(settings, 'utf8').replace('google', 'none'));
    await start({ chat: undefined });
    expect(await ask('list_events', RANGE)).toMatchObject({ reason: 'not_connected' });
  });

  test.each([0, 1.5, 70_000, '80@example.com' as never])(
    'the test address takes a port and nothing else: %j',
    async (port) => {
      await expect(start({ googleTestPort: port })).rejects.toThrow('not a port');
    },
  );

  // `main.ts` as the owner runs it. It has no chat yet (T15), so it stops before any request.
  test.each([
    ['all three values', VARIABLES, "needs the gate's own chat"],
    ['one missing', { ...VARIABLES, GOOGLE_CLIENT_SECRET: '' }, 'for GOOGLE_CLIENT_SECRET.'],
  ])('the command with %s', async (_, variables, words) => {
    const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
    const env = { PATH: process.env['PATH'], INKY_HOME: home, ...variables };
    const failed = await promisify(execFile)(process.execPath, [main, 'gate'], {
      env,
      timeout: 4000,
    }).then(
      () => expect.fail('it started'),
      (error: { code: number; stdout: string; stderr: string }) => error,
    );
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain(words);
    said.push(failed.stdout, failed.stderr);
  });
});

// The process as the owner runs it, with a chat (which `main.ts` does not have before T15). The
// chat's messages travel over the channel between the two processes.
const GATE_PROCESS = `
  import { endOnSignals, startGate } from ${JSON.stringify(new URL('../src/main.ts', import.meta.url))};
  import { FakeChat } from ${JSON.stringify(new URL('../fakes/chat.ts', import.meta.url))};
  const now = () => new Date('2026-03-02T10:00:00-08:00');
  const clock = { now, monotonicMs: () => performance.now() };
  const chat = new FakeChat({ clock });
  // After a question, a chat that hangs confirms no message.
  chat.send = (text) => {
    process.send({ chat: text });
    const hangs = process.env.CHAT_HANGS && !text.startsWith('Inky asks');
    return hangs ? new Promise(() => {}) : Promise.resolve();
  };
  process.on('message', (text) => void chat.asUser(text));
  const port = Number(process.env.PORT);
  const running = await startGate({ home: process.env.INKY_HOME, clock, chat, googleTestPort: port });
  endOnSignals(running);
  process.send({ ready: running.socketPath });
`;

describe('a signal while a write is under way', () => {
  const UNKNOWN =
    'The change was sent but its result is unknown. Check your calendar. Inky will not try again.';
  let child: ReturnType<typeof spawn> | undefined;

  afterEach(() => {
    child?.kill('SIGKILL');
    child = undefined;
  });

  /** The gate in a process of its own, with a write that Google does not answer. */
  async function writing(kind: 'direct' | 'approved', env: Record<string, string> = {}) {
    const messages: string[] = [];
    const waiting: (() => void)[] = [];
    const ready = Promise.withResolvers<string>();
    child = spawn(process.execPath, ['--input-type=module', '--eval', GATE_PROCESS], {
      env: {
        PATH: process.env['PATH'],
        INKY_HOME: home,
        PORT: String(api.port),
        ...VARIABLES,
        ...env,
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const stderr: string[] = [];
    child.stderr!.on('data', (data) => stderr.push(String(data)));
    child.on('message', (message: { ready?: string; chat?: string }) => {
      if (message.ready) return ready.resolve(message.ready);
      messages.push(message.chat!);
      said.push(message.chat!);
      for (const look of waiting) look();
    });
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
      child!.once('exit', (code, signal) => {
        said.push(...stderr);
        resolve({ code, signal });
      }),
    );
    /** The first message of the gate that holds `words`, once it is there. */
    const told = (words: string) =>
      new Promise<string>((resolve) => {
        const look = () => {
          const found = messages.find((text) => text.includes(words));
          if (found) resolve(found);
        };
        waiting.push(look);
        look();
      });

    const socket = await ready.promise;
    api.next((response) => reply(response, 200, { kind: 'calendar#events', items: [] }));
    let held: Promise<unknown>;
    if (kind === 'direct') {
      held = hold();
      // No reply reaches the assistant: its connection is closed at once.
      void ask('create_event', CREATE, socket).catch(() => {});
    } else {
      await ask('create_event', { ...CREATE, guests: ['Sam'] }, socket);
      // After "yes" the calendar is read once more before the write.
      api.next((response) => reply(response, 200, { kind: 'calendar#events', items: [] }));
      held = hold();
      child.send(`yes ${/"yes (\d{6})"/.exec(await told('Inky asks'))![1]}`);
    }
    await held;
    return { messages, told, exited, stderr, socket };
  }

  const entries = () =>
    readFileSync(layout(home).log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  const result = { decision: 'result', rule: 'failed', result: 'unknown_result' };

  test.each([
    ['SIGTERM', 'direct'],
    ['SIGINT', 'direct'],
    ['SIGTERM', 'approved'],
    ['SIGINT', 'approved'],
  ] as const)('%s ends a %s write as unknown, logged and told', async (signal, kind) => {
    const gate = await writing(kind);
    const before = api.requests.length;
    child!.kill(signal);
    expect(await gate.exited).toEqual({ code: 0, signal: null });
    const used = kind === 'approved' ? ' Its approval is used up.' : '';
    const reports = gate.messages.filter((text) => text.includes('unknown'));
    expect(reports).toEqual([expect.stringMatching(/^Create an event, Monday 2026-03-09 14:00/)]);
    expect(reports[0]).toContain(`: ${UNKNOWN}${used}`);
    expect(entries().at(-1)).toMatchObject({ action: 'create_event', ...result });
    expect(records()).toMatchObject([{ state: 'unknown' }]);
    // A change without a code keeps its place in the limit; an approved one has none.
    expect(counted()).toHaveLength(kind === 'direct' ? 1 : 0);
    expect(api.requests).toHaveLength(before);
    expect(gate.stderr.join('')).not.toContain('Inky ends before');
    await quiet();
  });

  test.each([
    ['SIGTERM', 'SIGINT'],
    ['SIGINT', 'SIGTERM'],
  ] as const)(
    'with a chat that hangs, %s ends the process in time, and %s does no harm',
    async (first, second) => {
      const gate = await writing('approved', { CHAT_HANGS: '1' });
      const began = performance.now();
      child!.kill(first);
      await gate.told(UNKNOWN);
      // It is waiting for the chat now. Nothing new is taken, but "stop" still holds.
      const refused = await new Promise<string>((resolve) => {
        connect(gate.socket)
          .on('connect', () => resolve('connected'))
          .on('error', (error: NodeJS.ErrnoException) => resolve(error.code!));
      });
      expect(refused).toBe('ENOENT');
      child!.send('yes 123456');
      await gate.told('Inky is shutting down, so that message was not taken.');
      child!.send('stop');
      await gate.told('Stopped.');
      child!.kill(second);
      child!.kill(first);
      expect(await gate.exited).toEqual({ code: 0, signal: null });
      expect(performance.now() - began).toBeLessThan(5000);
      expect(gate.stderr.join('')).toContain('Inky ends before all it had begun has finished.');
      expect(entries()).toContainEqual(expect.objectContaining(result));
      expect(entries()).toContainEqual(expect.objectContaining({ rule: 'shutting_down' }));
      expect(json(layout(home).stop).stopped).toBe(true);
      expect(records()).toMatchObject([{ state: 'unknown' }]);
    },
    15_000,
  );
});

describe('an unknown result after "stop"', () => {
  test.each(['direct', 'approved'])('is told once for a %s write', async (kind) => {
    await start();
    api.next((response) => reply(response, 200, { kind: 'calendar#events', items: [] }));
    let held: Promise<ServerResponse>;
    let writing: Promise<unknown>;
    if (kind === 'direct') {
      held = hold();
      writing = ask('create_event', CREATE);
    } else {
      await ask('create_event', { ...CREATE, guests: ['Sam'] });
      api.next((response) => reply(response, 200, { kind: 'calendar#events', items: [] }));
      held = hold();
      writing = chat.asUser(`yes ${code()}`);
    }
    const response = await held;
    await say1('stop');
    reply(response, 500);
    await writing;
    await running!.idle();
    expect(chat.sent.filter((text) => text.includes('its result is unknown'))).toHaveLength(1);
  });
});

/** Says something while a reply is still held, so without waiting for everything. */
async function say1(text: string): Promise<void> {
  await chat.asUser(text);
  await new Promise((resolve) => setImmediate(resolve));
}
