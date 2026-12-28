// "stop" from the assistant chat: nanoclaw/host/stop-relay.ts, with the gate's own stop socket
// (R4.1, R5.1, R5.2, R5.7, R12.3).

import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import {
  FAILED_REPLY,
  isStop,
  sendStop,
  STOPPED_REPLY,
  stopInterceptor,
  stopSocketPath,
  TIMING,
  type RelayEvent,
  type RelayHost,
} from '../nanoclaw/host/stop-relay.ts';
import { ChatRoute } from '../src/gate/chat.ts';
import { init, layout, startGate, type RunningGate } from '../src/main.ts';
import { serveStop, type StopServer } from '../src/server/stop-socket.ts';
import { inPlace } from './support/tool-limit.ts';

const OWNER = '1000001';
const STRANGER = '2000002';
const QUICK = { attempts: 3, waitMs: 100, pauseMs: 10 };

let folder: string;
let socketPath: string;
let gate: RunningGate | undefined;
let server: StopServer | undefined;
/** A server that stands in for a gate that misbehaves. */
let other: Server | undefined;
const held: Socket[] = [];
let replies: string[];
let errors: unknown[];
let asked: string[];

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-relay-')));
  socketPath = join(folder, 'stop.sock');
  replies = [];
  errors = [];
  asked = [];
});

afterEach(async () => {
  held.splice(0).forEach((socket) => socket.destroy());
  await gate?.close();
  await server?.close();
  await new Promise((resolve) => (other ? other.close(resolve) : resolve(undefined)));
  gate = server = other = undefined;
  rmSync(folder, { recursive: true, force: true });
});

async function misbehave(each: (socket: Socket, connection: number) => void): Promise<void> {
  let connections = 0;
  other = createServer((socket) => {
    held.push(socket);
    socket.on('error', () => {});
    each(socket, ++connections);
  });
  await new Promise<void>((resolve) => other!.listen(socketPath, resolve));
}

function event(content: unknown, channelType = 'telegram'): RelayEvent {
  return {
    channelType,
    platformId: `${channelType}:${OWNER}`,
    threadId: null,
    message: { content: typeof content === 'string' ? content : JSON.stringify(content) },
  };
}

/** A message as NanoClaw's chat bridge hands it over. */
const from = (sender: string, text: string) =>
  event({ text, senderId: sender, sender: 'A Name', author: { userId: sender } });

function relay(parts: Partial<RelayHost> = {}) {
  return stopInterceptor(
    {
      socketPath,
      isOwner: async (userId) => (asked.push(userId), userId === `telegram:${OWNER}`),
      getDeliveryAdapter: () => ({
        deliver: async (...sent) => void replies.push(JSON.parse(sent[4]).text),
      }),
      report: (error) => void errors.push(error),
      ...parts,
    },
    QUICK,
  );
}

const WAIT = { timeout: 2500, interval: 5 };

/** Waits until the reply is there. It comes after the interceptor has returned. */
async function reply(): Promise<string> {
  await vi.waitFor(() => expect(replies).toHaveLength(1), WAIT);
  return replies[0]!;
}

async function served(holds = true) {
  const calls = { stops: 0 };
  server = await serveStop(socketPath, () => (calls.stops++, holds));
  return calls;
}

describe('"stop" is recognised as the gate does it', () => {
  const marks = ['', ' ', '\n', '\t', '!', '.', '...', '"', '/', '*', '-', '🛑', '✋🏽', '❤️', '＋'];
  const words = ['stop', 'STOP', 'Stop', 'sToP'];
  const others = [
    '',
    ' ',
    '!',
    '🛑',
    'st op',
    's.t.o.p',
    'stopp',
    'stops',
    'unstop',
    'stop it',
    'please stop',
    'do not stop',
    'stop\nstart',
    'stop 1',
    '1 stop',
    'start',
    'ｓｔｏｐ',
    'st\u200Bop',
    'stop\u200B',
    '\u200Dstop',
    'stop\u0000',
    '👨‍👩‍👧 stop',
  ];
  const texts = [
    ...words.flatMap((word) => marks.flatMap((mark) => [mark + word, word + mark])),
    ...marks.map((mark) => `${mark}${mark} stop ${mark}`),
    ...others,
  ];

  test('text for text, beside the gate itself', async () => {
    const clock = new FakeClock();
    init(folder, clock);
    let stops = 0;
    const chat = new FakeChat({ clock });
    const gateStub = {
      stopped: false,
      connectChat: () => {},
      onLateResult: () => {},
      openQuestions: () => [],
      stop: () => (stops++, { saved: true, logged: true, sent: [], direct: [] }),
    };
    new ChatRoute({
      gate: gateStub as never,
      port: chat,
      clock,
      log: { write: () => {} },
      settingsPath: layout(folder).settings,
    });
    const differs: string[] = [];
    for (const text of texts) {
      const before = stops;
      await chat.asUser(text);
      if (isStop(text) !== stops > before) differs.push(JSON.stringify(text));
    }
    expect(differs).toEqual([]);
    expect(stops).toBeGreaterThan(100);
  });

  test.each(others)('%j is not one', (text) => {
    expect(isStop(text)).toBe(false);
  });

  test.each([undefined, null, 1, ['stop'], { text: 'stop' }])('%j is not a text', (value) => {
    expect(isStop(value)).toBe(false);
  });
});

describe('only the owner, and only "stop"', () => {
  test.each([
    ['a stranger', from(STRANGER, 'stop')],
    ['a stranger named like the owner', event({ text: 'stop', sender: OWNER, senderId: STRANGER })],
    ['the same number on another channel', event(from(OWNER, 'stop').message.content, 'other')],
    ['nobody', event({ text: 'stop' })],
    ['a sender that is no text', event({ text: 'stop', senderId: Number(OWNER) })],
    ['what is not JSON', event('stop')],
    ['JSON that is no object', event('null')],
    ['the owner saying something else', from(OWNER, 'please stop')],
    ['the owner saying "start"', from(OWNER, 'start')],
    [
      'a stranger whose `author` is the owner',
      event({ text: 'stop', senderId: STRANGER, author: { userId: OWNER } }),
    ],
    ['an empty `senderId` beside the owner', event({ text: 'stop', senderId: '', sender: OWNER })],
    ['"stop" only in the quoted message', event({ text: 'ok', senderId: OWNER, replyTo: 'stop' })],
  ])('%s: the message goes on, and nothing is sent', async (_, message) => {
    const calls = await served();
    expect(await relay()(message)).toBe(false);
    await sleep(50);
    expect(calls.stops).toBe(0);
    expect(replies).toEqual([]);
  });

  test('an owner check that fails: taken and reported, with no stop and no reply', async () => {
    const calls = await served();
    const broken = new Error('database');
    const taken = await relay({ isOwner: () => Promise.reject(broken) })(from(STRANGER, 'stop'));
    expect(taken).toBe(true);
    await sleep(50);
    expect(errors).toEqual([broken]);
    expect(calls.stops).toBe(0);
    expect(replies).toEqual([]);
  });

  test.each(['/stop', '/stop@inky_bot', ' /STOP@Some_Bot '])('%j is a "stop"', (text) => {
    expect(isStop(text)).toBe(true);
  });

  test.each(['/stop@bot now', 'stop@bot', '/start@bot', '/stop @bot', 'x /stop@bot'])(
    '%j is not a "stop"',
    (text) => {
      expect(isStop(text)).toBe(false);
    },
  );

  test('other messages are not even looked up', async () => {
    await relay()(from(OWNER, 'move my gym session'));
    expect(asked).toEqual([]);
  });

  test.each([
    ['as the bridge sends it', from(OWNER, 'Stop!')],
    ['with the sender in `sender`', event({ text: 'stop', sender: OWNER })],
    ['with the sender in `author`', event({ text: 'stop', author: { userId: OWNER } })],
    ['with a full user ID', event({ text: 'stop', senderId: `telegram:${OWNER}` })],
  ])('the owner, %s: taken and relayed', async (_, message) => {
    const calls = await served();
    expect(await relay()(message)).toBe(true);
    expect(await reply()).toBe(STOPPED_REPLY);
    expect(calls.stops).toBe(1);
  });

  test('nothing of the message reaches the gate', async () => {
    let received = '';
    await misbehave((socket) =>
      socket.on('data', (data) => {
        received += data;
        socket.end('stopped\n');
      }),
    );
    await relay()(
      event({ text: '🛑 STOP!!!', senderId: OWNER, sender: 'A Name', replyTo: 'start' }),
    );
    await reply();
    expect(received).toBe('stop\n');
  });
});

describe('with the real stop socket', () => {
  test('a running gate is stopped, and stays so', async () => {
    const home = join(folder, 'home');
    const clock = new FakeClock();
    init(home, clock);
    gate = await startGate({ home, clock, say: () => {}, toolLimit: inPlace });
    await relay({ socketPath: layout(home).stopSocket })(from(OWNER, 'stop'));
    expect(await reply()).toBe(STOPPED_REPLY);
    expect(JSON.parse(readFileSync(layout(home).stop, 'utf8')).stopped).toBe(true);
    // Nothing the relay can be given starts it again.
    await relay({ socketPath: layout(home).stopSocket })(from(OWNER, 'start'));
    expect(JSON.parse(readFileSync(layout(home).stop, 'utf8')).stopped).toBe(true);
  });

  test('a "stop" that may not last: tried a few times, then told as not confirmed', async () => {
    const calls = await served(false);
    await relay()(from(OWNER, 'stop'));
    expect(await reply()).toBe(FAILED_REPLY);
    expect(calls.stops).toBe(QUICK.attempts);
  });

  test('no gate: told as not confirmed, soon', async () => {
    const before = performance.now();
    await relay()(from(OWNER, 'stop'));
    expect(await reply()).toBe(FAILED_REPLY);
    expect(performance.now() - before).toBeLessThan(1000);
  });

  test('a gate that comes up between two tries is reached', async () => {
    const sent = sendStop(socketPath, { attempts: 3, waitMs: 500, pauseMs: 200 });
    await sleep(50);
    const calls = await served();
    expect(await sent).toBe(true);
    expect(calls.stops).toBe(1);
  });
});

describe('a gate that misbehaves', () => {
  test('a silent one holds nothing up, gets a few tries, and is then told as such', async () => {
    let connections = 0;
    await misbehave((_, n) => (connections = n));
    const before = performance.now();
    expect(await relay()(from(OWNER, 'stop'))).toBe(true);
    expect(performance.now() - before).toBeLessThan(50);
    expect(replies).toEqual([]);
    expect(await reply()).toBe(FAILED_REPLY);
    expect(connections).toBe(QUICK.attempts);
    expect(performance.now() - before).toBeLessThan(1000);
  });

  test('each connection to a silent one is closed again', async () => {
    let opened = 0;
    let closed = 0;
    await misbehave((socket) => {
      opened++;
      socket.resume();
      socket.on('close', () => closed++);
    });
    expect(await sendStop(socketPath, QUICK)).toBe(false);
    await vi.waitFor(() => expect(closed).toBe(QUICK.attempts), WAIT);
    expect(opened).toBe(QUICK.attempts);
  });

  test('one that closes the first connection without a word is asked again', async () => {
    await misbehave((socket, n) => (n === 1 ? socket.destroy() : socket.end('stopped\n')));
    expect(await sendStop(socketPath, QUICK)).toBe(true);
  });

  test.each(['', 'stop', 'not stopped\n', 'x'.repeat(100_000)])(
    'an answer that is not the word (%#) is no "stopped"',
    async (answer) => {
      await misbehave((socket) => socket.end(answer));
      expect(await sendStop(socketPath, QUICK)).toBe(false);
    },
  );

  test('the word in two parts counts', async () => {
    await misbehave((socket) => {
      socket.write('stop');
      setTimeout(() => socket.write('ped\n'), 20);
    });
    expect(await sendStop(socketPath, QUICK)).toBe(true);
  });

  test('the usual timing is short', () => {
    const longest = TIMING.attempts * TIMING.waitMs + (TIMING.attempts - 1) * TIMING.pauseMs;
    expect(TIMING.attempts).toBeLessThanOrEqual(3);
    expect(longest).toBeLessThan(7000);
  });
});

test('the reply goes to the chat the message came from', async () => {
  await served();
  const deliver = vi.fn(async () => {});
  const message = { ...from(OWNER, 'stop'), threadId: 'a thread', instance: 'a bot' };
  await relay({ getDeliveryAdapter: () => ({ deliver }) })(message);
  await vi.waitFor(() => expect(deliver).toHaveBeenCalled(), WAIT);
  const content = JSON.stringify({ text: STOPPED_REPLY });
  expect(deliver.mock.calls).toEqual([
    ['telegram', `telegram:${OWNER}`, 'a thread', 'chat-sdk', content, undefined, 'a bot'],
  ]);
});

test.each<[string, RelayHost['getDeliveryAdapter']]>([
  ['the chat is down', () => ({ deliver: () => Promise.reject(new Error('chat down')) })],
  ['no channel is up', () => null],
])('%s: that is reported, and nothing is thrown', async (_, getDeliveryAdapter) => {
  await served();
  expect(await relay({ getDeliveryAdapter })(from(OWNER, 'stop'))).toBe(true);
  await vi.waitFor(() => expect(errors).toHaveLength(1), WAIT);
});

test("the socket is looked for where the gate's `init` puts it", () => {
  expect(stopSocketPath({ INKY_HOME: folder })).toBe(layout(folder).stopSocket);
  const usual = layout(join(homedir(), '.inky')).stopSocket;
  expect(stopSocketPath({})).toBe(usual);
  expect(stopSocketPath({ INKY_HOME: '' })).toBe(usual);
});
