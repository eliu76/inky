// The web page's server, its one-time link and its sign-in (R39.1, R40, R43), over real connections
// on this computer.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect, createServer, Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import { init, layout, startGate, type RunningGate } from '../src/main.ts';
import { claim, newLink } from '../src/page-link.ts';
import { STOPPED } from '../src/server/stop-socket.ts';
import { serveWeb } from '../src/web/server.ts';
import type { PageApi, View } from '../src/web/types.ts';
import { inPlace } from './support/tool-limit.ts';

// So that one test can make the removal of a link fail.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, unlinkSync: vi.fn(fs.unlinkSync) };
});

const HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
  'cache-control': 'no-store',
};
const DAY = 24 * 60 * 60 * 1000;
const VIEW = { marker: 'private' } as unknown as View;

let home: string;
let clock: FakeClock;
let port: number;
let said: string[];
let opened: boolean[];
let gate: RunningGate | undefined;
let closers: (() => unknown)[];

/** A port that nothing listens on. */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

const page: PageApi = {
  view: (first) => {
    opened.push(first);
    return VIEW;
  },
};

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-page-')));
  clock = new FakeClock();
  port = await freePort();
  said = [];
  opened = [];
  closers = [];
  init(home, clock);
  mkdirSync(join(home, 'web'));
  for (const name of ['index.html', 'app.js', 'view.js', 'draw.js', 'style.css', 'icon.svg']) {
    writeFileSync(join(home, 'web', name), `the file ${name}`);
  }
});

afterEach(async () => {
  for (const close of closers) await close();
  await gate?.close();
  gate = undefined;
  rmSync(home, { recursive: true, force: true });
});

const switchOn = () =>
  appendFileSync(layout(home).settings, `webPage: { port: ${port} }\n`, 'utf8');
const link = () => newLink(layout(home), clock);
const tokenOf = (url: string) => url.split('#k=')[1]!;

async function start() {
  gate = await startGate({
    home,
    clock,
    say: (line) => said.push(line),
    toolLimit: inPlace,
    page,
    pageFolder: join(home, 'web'),
  });
  return gate;
}

type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

function ask(
  path: string,
  { host = '127.0.0.1', method = 'GET', headers = {} as Record<string, string>, body = '' } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const sent = request({ host, port, path, method, headers, agent: false });
    sent.on('error', reject);
    sent.on('response', (response) => {
      let text = '';
      response.on('data', (data) => (text += data));
      response.on('end', () =>
        resolve({ status: response.statusCode!, headers: response.headers, body: text }),
      );
    });
    sent.end(body);
  });
}

const signIn = (token: string) =>
  ask('/signin', { method: 'POST', headers: { authorization: `Link ${token}` } });
const view = (key: string, path = '/view') =>
  ask(path, { headers: { authorization: `Bearer ${key}` } });
const newKey = async () => JSON.parse((await signIn(tokenOf(link()))).body).key as string;

describe('the server', () => {
  beforeEach(async () => {
    switchOn();
    await start();
  });

  test('is on at the address that the window names, and shows the static files to anyone', async () => {
    expect(said).toContain(
      `The web page is on at http://127.0.0.1:${port}. For a link: pnpm run page-link`,
    );
    expect(await ask('/')).toMatchObject({ status: 200, body: 'the file index.html' });
    expect((await ask('/app.js')).headers['content-type']).toBe('text/javascript; charset=utf-8');
    for (const path of ['/view.js', '/draw.js', '/style.css', '/icon.svg']) {
      expect((await ask(path)).status).toBe(200);
    }
    // Not at another address, also not another of this computer's own.
    await expect(ask('/', { host: '127.0.0.2' })).rejects.toThrow('ECONNREFUSED');
  });

  test('gives the view to the key of a signed-in browser only, with the headers', async () => {
    const key = await newKey();
    const reply = await view(key, '/view?opened=1');
    expect(JSON.parse(reply.body)).toEqual(VIEW);
    await view(key);
    expect(opened).toEqual([true, false]);
    expect(reply.headers).toMatchObject(HEADERS);
    for (const wrong of ['', 'x'.repeat(43)]) {
      expect(await view(wrong)).toMatchObject({ status: 401, body: '' });
    }
    expect((await ask('/view', { headers: { authorization: key } })).status).toBe(401);
    expect(opened).toHaveLength(2);
  });

  test('refuses all else, in the order of the checks, saying and logging nothing', async () => {
    const authorization = `Bearer ${await newKey()}`;
    const token = tokenOf(link());
    const log = () => readFileSync(layout(home).log, 'utf8');
    const before = { log: existsSync(layout(home).log) ? log() : '', said: said.length };
    const own = `http://127.0.0.1:${port}`;
    const cases: [number, string, Parameters<typeof ask>[1]][] = [
      [403, '/view', { headers: { host: `localhost:${port}`, authorization } }],
      [403, '/', { headers: { host: `evil.example:${port}` } }],
      [403, '/nothing', { headers: { origin: 'http://evil.example' } }],
      [403, '/view', { headers: { origin: 'null', authorization } }],
      [403, '/view', { headers: { 'sec-fetch-site': 'same-site', authorization } }],
      [403, '/', { headers: { 'sec-fetch-site': 'cross-site' } }],
      [400, '/view', { headers: { 'content-length': '2', authorization }, body: 'go' }],
      [400, '/nothing', { headers: { 'transfer-encoding': 'chunked' } }],
      [404, '/view?opened=2', { headers: { authorization } }],
      [404, '/view', { method: 'POST', headers: { authorization } }],
      [404, '/view', { method: 'OPTIONS', headers: { origin: own } }],
      [404, '/', { method: 'HEAD' }],
      [404, '/signin', { headers: { authorization: `Link ${token}` } }],
      [404, '/stop', { method: 'POST', headers: { authorization } }],
      [404, '/../web/index.html', {}],
    ];
    for (const [status, path, options] of cases) {
      // Asked to stay open, the connection of a refused request still ends.
      const headers = { connection: 'keep-alive', ...options?.headers };
      const reply = await ask(path, { ...options, headers });
      expect([path, reply.status, reply.body]).toEqual([path, status, '']);
      expect(reply.headers).not.toHaveProperty('access-control-allow-origin');
      expect(reply.headers).toMatchObject({ ...HEADERS, connection: 'close' });
    }
    expect(opened).toEqual([]);
    expect({ log: existsSync(layout(home).log) ? log() : '', said: said.length }).toEqual(before);
    // The browser's own headers pass, and none of the above used the link up.
    const headers = { origin: own, 'sec-fetch-site': 'same-origin' };
    const signin = { method: 'POST', headers: { ...headers, authorization: `Link ${token}` } };
    expect((await ask('/signin', signin)).status).toBe(200);
  });

  test('takes a link once, also from two at once, and keeps no secret anywhere', async () => {
    const token = tokenOf(link());
    expect(token).toMatch(/^[\w-]{43}$/);
    expect((await signIn('wrong')).status).toBe(401);
    const both = await Promise.all([signIn(token), signIn(token)]);
    expect(both.map(({ status }) => status).sort()).toEqual([200, 401]);
    // No sign-in while the link cannot be removed.
    const stuck = tokenOf(link());
    vi.mocked(unlinkSync).mockImplementationOnce(() => {
      throw new Error('cannot be removed');
    });
    expect((await signIn(stuck)).status).toBe(401);
    expect((await signIn(stuck)).status).toBe(200);
    const { key } = JSON.parse(both.find(({ status }) => status === 200)!.body);
    expect(key).toMatch(/^[\w-]{43}$/);
    const unused = tokenOf(link());
    const names = readdirSync(home, { recursive: true, withFileTypes: true });
    const kept = names
      .filter((one) => one.isFile())
      .map((one) => readFileSync(join(one.parentPath, one.name), 'utf8'));
    for (const secret of [token, unused, key]) {
      expect([...kept, ...said].join('\n')).not.toContain(secret);
    }
  });

  test('ends an earlier link with a new one, and a link after 5 minutes', async () => {
    const first = tokenOf(link());
    const second = tokenOf(link());
    expect((await signIn(first)).status).toBe(401);
    clock.advance(5 * 60_000);
    expect((await signIn(second)).status).toBe(401);
    const third = tokenOf(link());
    clock.advance(5 * 60_000 - 1);
    expect((await signIn(third)).status).toBe(200);
    // A clock that was set back does not prolong a link.
    const fourth = tokenOf(link());
    clock.setWallClock('2026-03-01T00:00:00Z');
    expect(claim(layout(home).pageLink, fourth, clock)).toBe(false);
  });

  test('ends a key after 7 days by either clock, and keeps 8', async () => {
    const early = await newKey();
    clock.advance(7 * DAY - 1);
    expect((await view(early)).status).toBe(200);
    clock.setWallClock('2026-03-02T10:00:00-08:00');
    clock.advance(1);
    expect((await view(early)).status).toBe(401);

    const late = await newKey();
    clock.setWallClock('2027-01-01T00:00:00Z');
    expect((await view(late)).status).toBe(401);

    const keys: string[] = [];
    for (let i = 0; i < 9; i++) keys.push(await newKey());
    expect((await view(keys[0]!)).status).toBe(401);
    expect((await view(keys[1]!)).status).toBe(200);
  });

  test('takes no more than 64 connections at once', async () => {
    const open = () =>
      new Promise<Socket>((resolve) => {
        const socket = connect(port, '127.0.0.1', () => resolve(socket));
        socket.on('error', () => {});
        closers.push(() => socket.destroy());
      });
    for (let i = 0; i < 64; i++) await open();
    await expect(ask('/')).rejects.toThrow();
  });

  test('closes with the gate, also with a connection that hangs', async () => {
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {});
    await new Promise((resolve) => socket.on('connect', resolve));
    socket.write('GET / HTTP/1.1\r\n');
    const closed = new Promise((resolve) => socket.on('close', resolve));
    const before = performance.now();
    await gate!.close();
    await closed;
    expect(performance.now() - before).toBeLessThan(1000);
    await expect(ask('/')).rejects.toThrow('ECONNREFUSED');
  });
});

describe('the switch', () => {
  test('without the setting there is no page, and a link from before is removed', async () => {
    writeFileSync(layout(home).pageLink, 'from before');
    expect(() => link()).toThrow('The web page is off');
    await start();
    expect(said.filter((line) => line.includes('web page'))).toEqual(['The web page is off.']);
    expect(existsSync(layout(home).pageLink)).toBe(false);
    await expect(ask('/')).rejects.toThrow('ECONNREFUSED');
  });

  test.each([
    ['its port is taken', 'EADDRINUSE'],
    ['a file of it is missing', 'ENOENT'],
  ])('a page that cannot start as %s leaves the gate and "stop" as they are', async (why, code) => {
    switchOn();
    if (code === 'ENOENT') rmSync(join(home, 'web', 'app.js'));
    else {
      const taken = createServer();
      await new Promise<void>((resolve) => taken.listen(port, '127.0.0.1', resolve));
      closers.push(() => new Promise((resolve) => taken.close(resolve)));
    }
    await start();
    expect(said.filter((line) => line.includes('web page'))).toEqual([
      `The web page could not start (${code}). The gate goes on without it.`,
    ]);
    const answer = await new Promise((resolve) => {
      const socket = connect(layout(home).stopSocket, () => socket.write('stop'));
      let text = '';
      socket.on('data', (data) => (text += data));
      socket.on('close', () => resolve(text));
    });
    expect(answer).toBe(STOPPED);
    await gate!.close();
  });

  test('a view or server that fails later ends nothing more, and is told once', async () => {
    let failures = 0;
    const listen = vi.spyOn(Server.prototype, 'listen');
    const web = await serveWeb({
      port,
      page: {
        view: () => {
          throw new Error('broken');
        },
      },
      claim: () => true,
      files: new Map(),
      clock,
      failed: () => failures++,
    });
    closers.push(web.close);
    const server = listen.mock.contexts[0] as Server;
    listen.mockRestore();
    // What makes hanging connections leave. Read off the server, so that nothing is waited for.
    expect(server).toMatchObject({
      headersTimeout: 5000,
      requestTimeout: 5000,
      keepAliveTimeout: 5000,
      connectionsCheckingInterval: 1000,
    });
    server.emit('error', new Error('broken later'));
    server.emit('error', new Error('and again'));
    expect(failures).toBe(1);
    const { key } = JSON.parse((await signIn('any')).body);
    await expect(view(key)).rejects.toThrow();
    await expect(view(key)).rejects.toThrow();
    expect(failures).toBe(1);
    expect((await signIn('any')).status).toBe(200);
  });
});
