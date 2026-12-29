// "stop" from the assistant chat (R4.1, R5.1): the socket control/stop.sock.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { init, layout, startGate, type GateOptions, type RunningGate } from '../src/main.ts';
import {
  MAX_STOP_CONNECTIONS,
  serveStop,
  STOP_CONNECTION_MS,
  STOPPED,
  type StopServer,
} from '../src/server/stop-socket.ts';
import { inPlace } from './support/tool-limit.ts';

let home: string;
let clock: FakeClock;
let said: string[];
let gate: RunningGate | undefined;
let server: StopServer | undefined;
const sockets: Socket[] = [];

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-stop-')));
  clock = new FakeClock();
  said = [];
  init(home, clock);
});

afterEach(async () => {
  vi.useRealTimers();
  sockets.splice(0).forEach((socket) => socket.destroy());
  await gate?.close();
  await server?.close();
  gate = server = undefined;
  rmSync(home, { recursive: true, force: true });
});

const path = () => layout(home).stopSocket;
const log = () => {
  const file = layout(home).log;
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};
const stopped = () => JSON.parse(readFileSync(layout(home).stop, 'utf8')).stopped;

async function start(options: Partial<GateOptions> = {}) {
  gate = await startGate({
    home,
    clock,
    say: (line) => said.push(line),
    toolLimit: inPlace,
    ...options,
  });
  return gate;
}

async function open(): Promise<Socket> {
  const socket = connect(path());
  sockets.push(socket);
  socket.on('error', () => {});
  await new Promise((resolve) => socket.once('connect', resolve));
  return socket;
}

/** All that comes back before the connection ends. */
function answerOf(socket: Socket): Promise<string> {
  let answer = '';
  socket.on('data', (data) => (answer += data));
  return new Promise((resolve) => socket.once('close', () => resolve(answer)));
}

async function send(bytes: string | Buffer): Promise<string> {
  const socket = await open();
  const answer = answerOf(socket);
  socket.write(bytes);
  return answer;
}

describe('any bytes stop, and do nothing else', () => {
  test.each([
    'stop',
    'start',
    'yes 123456',
    '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
    '\0',
    'PRIVATE WORDS',
  ])('%j', async (bytes) => {
    await start();
    expect(await send(bytes)).toBe(STOPPED);
    expect(stopped()).toBe(true);
    expect(log()).toContain('"rule":"relay"');
    expect(log()).not.toContain('PRIVATE');
    expect(log()).not.toContain('"start"');
    expect(said.join()).not.toContain('PRIVATE');
    // Also a second time, when it is stopped already: nothing here starts it again.
    expect(await send(bytes)).toBe(STOPPED);
    expect(stopped()).toBe(true);
  });

  test('a connection without bytes means nothing', async () => {
    await start();
    const socket = await open();
    const answer = answerOf(socket);
    socket.end();
    expect(await answer).toBe('');
    expect(stopped()).toBe(false);
    expect(log()).toBe('');
  });

  test('once for each connection, however much is sent', async () => {
    await start();
    const socket = await open();
    const answer = answerOf(socket);
    const before = performance.now();
    socket.write('a');
    for (let n = 0; n < 64; n++) socket.write(Buffer.alloc(64 * 1024, 'b'));
    expect(await answer).toBe(STOPPED);
    expect(performance.now() - before).toBeLessThan(250);
    expect(log().split('\n').filter(Boolean)).toHaveLength(1);
  });

  test('a sender that half closes still gets the answer', async () => {
    await start();
    const socket = await open();
    const answer = answerOf(socket);
    socket.end('stop');
    expect(await answer).toBe(STOPPED);
  });

  test('with a chat, the user is told there', async () => {
    const chat = new FakeChat({ clock });
    await start({ chat });
    expect(await send('x')).toBe(STOPPED);
    await gate!.idle();
    expect(chat.sent).toEqual([expect.stringMatching(/^Stopped\. /)]);
  });

  test.each(['with', 'without'])(
    '%s a chat, a "stop" that may not last is not answered',
    async (w) => {
      await start(w === 'with' ? { chat: new FakeChat({ clock }) } : {});
      // Nothing can be saved where the folder of the state is gone.
      rmSync(layout(home).folders.state, { recursive: true });
      expect(await send('stop')).toBe('');
    },
  );
});

describe('connections are bounded, and cannot keep a "stop" out', () => {
  test('with all held open and silent, a new one is taken at once, the oldest closed', async () => {
    await start();
    const held: Socket[] = [];
    for (let n = 0; n < MAX_STOP_CONNECTIONS; n++) held.push(await open());
    const oldest = answerOf(held[0]!);
    const before = performance.now();
    expect(await send('stop')).toBe(STOPPED);
    expect(performance.now() - before).toBeLessThan(250);
    expect(await oldest).toBe('');
    expect(held.filter((socket) => !socket.readableEnded && !socket.destroyed)).toHaveLength(
      MAX_STOP_CONNECTIONS - 1,
    );
  });

  test('after many silent ones', async () => {
    await start();
    for (let n = 0; n < 200; n++) await open();
    const before = performance.now();
    expect(await send('stop')).toBe(STOPPED);
    expect(performance.now() - before).toBeLessThan(250);
  });

  test('senders that vanish while the answer is written end nothing', async () => {
    let stops = 0;
    server = await serveStop(path(), () => (stops++, true));
    await Promise.all(
      Array.from({ length: 300 }, async () => {
        const socket = await open();
        socket.write('stop', () => socket.destroy());
        await new Promise((resolve) => socket.once('close', resolve));
      }),
    );
    expect(await send('stop')).toBe(STOPPED);
    expect(stops).toBeGreaterThan(1);
  });

  test('a silent one is closed after its time, and stops nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let stops = 0;
    server = await serveStop(path(), () => (stops++, true));
    const socket = await open();
    const answer = answerOf(socket);
    // Once another is answered, the first is surely taken.
    await send('x');
    vi.advanceTimersByTime(STOP_CONNECTION_MS - 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(socket.destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(await answer).toBe('');
    expect(stops).toBe(1);
  });
});

describe('the socket', () => {
  test('is for the owner only, and is gone with the gate, open connections too', async () => {
    await start();
    expect(lstatSync(path()).isSocket()).toBe(true);
    expect(statSync(path()).mode & 0o777).toBe(0o600);
    const held = answerOf(await open());
    await gate!.close();
    expect(await held).toBe('');
    expect(existsSync(path())).toBe(false);
  });

  test('one left by a crash is replaced', async () => {
    writeFileSync(path(), 'left over');
    await start();
    expect(await send('stop')).toBe(STOPPED);
  });

  test('one that cannot be made stops the start, which leaves nothing behind', async () => {
    mkdirSync(path());
    await expect(start()).rejects.toThrow(/EISDIR|EPERM/);
    expect(existsSync(layout(home).socket)).toBe(false);
    rmSync(path(), { recursive: true });
    await start();
  });

  test('is closed again if the start fails after it was made', async () => {
    const starting = start();
    // Taken while the stop socket is being made, so that the assistant's socket fails.
    mkdirSync(layout(home).socket);
    await expect(starting).rejects.toThrow(/EADDRINUSE/);
    expect(existsSync(path())).toBe(false);
  });

  test('a path too long for a socket stops the start', async () => {
    // Fits for run/inky.sock, not for the longer control/stop.sock.
    const parent = join(home, 'x');
    const long = join(parent, 'y'.repeat(107 - '/run/inky.sock'.length - parent.length - 1));
    init(long, clock);
    await expect(
      startGate({ home: long, clock, say: () => {}, toolLimit: inPlace }),
    ).rejects.toThrow(/too long for a socket: .*stop\.sock$/);
    expect(readdirSync(layout(long).folders.control)).toEqual([]);
  });
});
