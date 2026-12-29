// The Google Calendar connection (T14, R12.2), against a loopback imitation. Nothing here shows
// what Google itself does.

import http, { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import https from 'node:https';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeClock } from '../fakes/clock.ts';
import { asReply, FAKE_CREDENTIALS, FakeGoogleApi, reply } from '../fakes/google-api.ts';
import {
  GOOGLE_BASE_URL,
  GOOGLE_TOKEN_URL,
  GoogleCalendar,
  MAX_REPLY_BYTES,
  MAX_REPLY_MARKS,
  PAGE_SIZE,
  type GoogleOptions,
} from '../src/calendar/google.ts';
import type { CalEvent } from '../src/calendar/types.ts';
import { CalendarGuard, StoppedError } from '../src/gate/calendar-guard.ts';
import { interval, isBusy, isSolo } from '../src/gate/blocks/calendar/event.ts';

const ZONE = 'America/Los_Angeles';
const START = '2026-03-03T10:00:00-08:00';
const END = '2026-03-03T10:30:00-08:00';
const week = { timeMin: '2026-03-02T00:00:00-08:00', timeMax: '2026-03-09T00:00:00-08:00' };
const times = { start: { dateTime: START }, end: { dateTime: END } };
const newEvent = {
  id: 'abc123',
  summary: 'Planning',
  description: '',
  location: '',
  transparency: 'opaque',
  ...times,
} as const;
const change = { start: START, end: END, timeZone: ZONE };
const options = { ifMatch: '"1"', sendUpdates: 'none' } as const;
/** A reply that is right for `abc123`. */
const right = { kind: 'calendar#event', id: 'abc123', etag: '"2"', ...times };

let calendar: FakeCalendar;
let api: FakeGoogleApi;
let clock: FakeClock;
/** The names `beforeRequest` was called with. */
let allowed: string[];
/** Every error a test saw, to be searched for secrets at its end. */
let seen: unknown[];

beforeEach(async () => {
  calendar = new FakeCalendar();
  api = await FakeGoogleApi.start(calendar);
  clock = new FakeClock();
  allowed = [];
  seen = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method);
  }
});

afterEach(async () => {
  const secrets = [...Object.values(FAKE_CREDENTIALS), 'made-up-access-token'];
  const shown = seen.map((error) => inspect(error, { showHidden: true, depth: 9 })).join('\n');
  const urls = [...api.requests, ...api.refreshes].map((request) => request.url).join('\n');
  for (const secret of secrets) {
    expect(shown).not.toContain(secret);
    expect(urls).not.toContain(secret);
  }
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    expect(console[method]).not.toHaveBeenCalled();
  }
  vi.restoreAllMocks();
  await api.close();
});

const connect = (extra: Partial<GoogleOptions> = {}) =>
  new GoogleCalendar({
    calendarId: 'primary',
    credentials: FAKE_CREDENTIALS,
    beforeRequest: (kind) => void allowed.push(kind ?? 'request'),
    clock,
    baseUrl: api.baseUrl,
    tokenUrl: api.tokenUrl,
    ...extra,
  });

/** The kind of the error, which must be a `CalendarError` with nothing but its kind. */
async function failure(call: Promise<unknown>): Promise<string> {
  const error = await call.then(
    () => expect.fail('it succeeded'),
    (thrown: unknown) => thrown as Error & { kind: string },
  );
  seen.push(error);
  expect(error).toMatchObject({ name: 'CalendarError', message: error.kind });
  expect(error.cause).toBeUndefined();
  return error.kind;
}

type Call = (connection: GoogleCalendar) => Promise<unknown>;
const READS: [string, Call][] = [
  ['list', (c) => c.listEvents(week)],
  ['get', (c) => c.getEvent('abc123')],
];
const WRITES: [string, Call][] = [
  ['insert', (c) => c.insertEvent(newEvent, { sendUpdates: 'none' })],
  ['patch', (c) => c.patchEventTime('abc123', change, options)],
  ['delete', (c) => c.deleteEvent('abc123', options)],
];

/** A connection whose token is already there, so that the next request is the method's own. */
async function ready(extra: Partial<GoogleOptions> = {}): Promise<GoogleCalendar> {
  const connection = connect(extra);
  await connection.listEvents(week);
  api.requests.length = 0;
  allowed.length = 0;
  return connection;
}

async function closedPort(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}/`;
}

/** A request that goes nowhere: `behave` says what becomes of it once it is sent. */
function madeUpRequest(behave: (request: EventEmitter) => void): http.ClientRequest {
  const request = new EventEmitter();
  return Object.assign(request, {
    end: () => void queueMicrotask(() => behave(request)),
  }) as unknown as http.ClientRequest;
}

describe('where it may send (criterion 1, 5)', () => {
  test.each([
    'https://calendar.example.com/v3/',
    'http://127.0.0.1:8080/',
    'http://127.8.9.10/',
    'http://[::1]:8080/',
  ])('%s is accepted', (url) => {
    expect(() => connect({ baseUrl: url, tokenUrl: url })).not.toThrow();
  });

  test.each([
    'http://calendar.example.com/',
    'http://192.0.2.1/',
    'http://localhost/',
    'http://127.0.0.1.example.com/',
    'http://0.0.0.0/',
    'ftp://127.0.0.1/',
    'file:///tmp/x',
    'https://user:hunter2@example.com/',
    'https://example.com/?key=hunter2',
    'https://example.com/#hunter2',
    'not a url hunter2',
  ])('%s is refused, as either address, and not repeated', (url) => {
    for (const extra of [{ baseUrl: url }, { tokenUrl: url }]) {
      let message = '';
      expect(() => {
        try {
          connect(extra);
        } catch (error) {
          message = (error as Error).message;
          throw error;
        }
      }).toThrow('https');
      expect(message).not.toContain('hunter2');
    }
  });

  test('uses Google over checked https if no address is given, with a time limit', async () => {
    const limit = vi.spyOn(AbortSignal, 'timeout');
    const sent = vi.spyOn(https, 'request').mockImplementation(((url: URL) =>
      madeUpRequest((request) => {
        const body = url.href.endsWith('/token')
          ? { access_token: 'x', expires_in: 3600 }
          : { kind: 'calendar#events', items: [] };
        const response = Readable.from([Buffer.from(JSON.stringify(body))]);
        request.emit('response', Object.assign(response, { statusCode: 200 }));
      })) as never);
    await connect({ baseUrl: undefined, tokenUrl: undefined }).listEvents(week);
    const calls = sent.mock.calls as unknown as [URL, https.RequestOptions][];
    expect(calls[0][0].href).toBe(GOOGLE_TOKEN_URL);
    expect(calls[1][0].href).toMatch(`${GOOGLE_BASE_URL}calendars/primary/events?`);
    expect(limit.mock.calls).toEqual([[20_000], [20_000]]);
    expect(calls.map(([, sentWith]) => sentWith.signal)).toEqual(
      limit.mock.results.map((result) => result.value),
    );
    for (const [, sentWith] of calls) {
      expect(sentWith).toMatchObject({ rejectUnauthorized: true, agent: false });
    }
  });

  test('a missing credential or a calendar ID that is no path part is refused', () => {
    for (const name of Object.keys(FAKE_CREDENTIALS)) {
      const credentials = { ...FAKE_CREDENTIALS, [name]: '' };
      expect(() => connect({ credentials })).toThrow('a Google credential is missing');
    }
    for (const calendarId of ['', '.', '..']) {
      expect(() => connect({ calendarId })).toThrow('not a calendar ID');
    }
  });

  test('printing the connection shows no credential', async () => {
    const connection = await ready();
    const shown = inspect(connection, { showHidden: true, depth: 9 }) + JSON.stringify(connection);
    for (const secret of [...Object.values(FAKE_CREDENTIALS), 'made-up-access-token']) {
      expect(shown).not.toContain(secret);
    }
  });
});

describe('what it sends', () => {
  test('the calendar of `calendarId` is the one in every URL', async () => {
    const calendarId = 'team/a b?#@example.com';
    const other = new FakeCalendar({ calendarId });
    const server = await FakeGoogleApi.start(other);
    const connection = connect({ calendarId, baseUrl: server.baseUrl, tokenUrl: server.tokenUrl });
    expect(connection.calendarId).toBe(calendarId);
    const created = await connection.insertEvent(newEvent, { sendUpdates: 'none' });
    await connection.getEvent('abc123');
    await connection.listEvents(week);
    const tied = { ifMatch: created.etag, sendUpdates: 'none' } as const;
    const moved = await connection.patchEventTime('abc123', change, tied);
    await connection.deleteEvent('abc123', { ...tied, ifMatch: moved.etag });
    const prefix = `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
    expect(server.requests).toHaveLength(5);
    for (const { url } of server.requests) expect(url.startsWith(prefix)).toBe(true);
    await server.close();
  });

  test('asks for single events, without deleted ones, a page at a time', async () => {
    const connection = await ready();
    await connection.listEvents({ ...week, pageToken: 'page-0' });
    const url = new URL(api.requests[0].url, api.baseUrl);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ...week,
      pageToken: 'page-0',
      singleEvents: 'true',
      showDeleted: 'false',
      maxResults: '250',
    });
  });

  test('a change carries If-Match and sendUpdates', async () => {
    const connection = await ready();
    api.next((response) => reply(response, 200, right));
    await connection.patchEventTime('abc123', change, { ifMatch: '"7"', sendUpdates: 'all' });
    api.next((response) => reply(response, 204));
    await connection.deleteEvent('abc123', { ifMatch: '"8"', sendUpdates: 'none' });
    expect(api.requests.map((r) => [r.method, r.headers['if-match'], r.url])).toEqual([
      ['PATCH', '"7"', '/calendar/v3/calendars/primary/events/abc123?sendUpdates=all'],
      ['DELETE', '"8"', '/calendar/v3/calendars/primary/events/abc123?sendUpdates=none'],
    ]);
  });

  test.each(['', '*', '"1", "2"', '"1","2"', '"1"\r\nx: y', undefined])(
    'a change with If-Match %j is not sent, nor is anything else',
    async (ifMatch) => {
      const connection = connect();
      const bad = { ifMatch: ifMatch as string, sendUpdates: 'none' } as const;
      expect(await failure(connection.patchEventTime('abc123', change, bad))).toBe('conflict');
      expect(await failure(connection.deleteEvent('abc123', bad))).toBe('conflict');
      expect([...api.requests, ...api.refreshes, ...allowed]).toEqual([]);
    },
  );

  test.each(['', '.', '..'])('the event ID %j never steps to another address', async (id) => {
    const connection = connect();
    expect(await connection.getEvent(id)).toBeNull();
    expect(await failure(connection.patchEventTime(id, change, options))).toBe('not_found');
    expect(await failure(connection.deleteEvent(id, options))).toBe('not_found');
    expect([...api.requests, ...api.refreshes]).toEqual([]);
  });

  test('an event ID with path characters stays one part of the path', async () => {
    const connection = await ready();
    await connection.getEvent('../../x?y');
    expect(api.requests[0].url).toBe('/calendar/v3/calendars/primary/events/..%2F..%2Fx%3Fy');
  });
});

describe('beforeRequest (R5.4)', () => {
  test('is named for a refresh only, and called with no await before the request', async () => {
    const order: string[] = [];
    const real = http.request;
    vi.spyOn(http, 'request').mockImplementation(((url: URL, init: http.RequestOptions) => {
      order.push('send');
      return real(url, init);
    }) as never);
    const connection = connect({
      beforeRequest: (kind) => {
        order.push(kind ?? 'request');
        queueMicrotask(() => order.push('something ran in between'));
      },
    });
    await connection.getEvent('abc123');
    await connection.getEvent('abc123');
    expect(order.filter((_, i) => order[i - 1] !== 'send')).toEqual([
      'token_refresh',
      'send',
      'request',
      'send',
      'request',
      'send',
    ]);
  });

  test.each(['token_refresh', 'request'])('if it throws at "%s", that is not sent', async (at) => {
    const connection = connect({
      beforeRequest: (kind) => {
        if ((kind ?? 'request') === at) throw new StoppedError();
      },
    });
    await expect(connection.deleteEvent('abc123', options)).rejects.toThrow(StoppedError);
    expect(api.refreshes).toHaveLength(at === 'request' ? 1 : 0);
    expect(api.requests).toEqual([]);
  });

  test('works with the guard: a "stop" during the refresh keeps the write back', async () => {
    const state = { generation: 0, stopped: false };
    const guard = new CalendarGuard(state as never);
    const connection = connect({ beforeRequest: guard.beforeRequest });
    api.nextToken((response) => {
      state.stopped = true;
      reply(response, 200, { access_token: 'made-up-access-token-x', expires_in: 3600 });
    });
    const operation = guard.operation();
    await expect(operation.run(() => connection.deleteEvent('abc123', options))).rejects.toThrow(
      StoppedError,
    );
    expect(api.requests).toEqual([]);
    expect(guard.requests).toBe(0);

    state.stopped = false;
    // Past the made-up token's end, which the imitation would not accept.
    clock.advance(3600_000);
    await guard.operation().run(() => connection.listEvents(week));
    expect(guard.requests).toBe(1);
  });
});

describe('the access token', () => {
  test('is kept until shortly before it ends', async () => {
    const connection = await ready();
    clock.advance(3539_000);
    await connection.listEvents(week);
    expect(api.refreshes).toHaveLength(1);
    clock.advance(1_000);
    await connection.listEvents(week);
    expect(api.refreshes).toHaveLength(2);
    expect(allowed).toEqual(['request', 'token_refresh', 'request']);
  });

  test.each([...WRITES, ...READS])(
    'a 401 to %s with a stored token is not expired access, and is not sent again',
    async (_, call) => {
      const connection = await ready();
      api.next((response) => reply(response, 401));
      expect(await failure(call(connection))).toBe('try_again');
      expect(api.requests).toHaveLength(1);
      expect(api.refreshes).toHaveLength(1);
      expect(allowed).toEqual(['request']);
      await connection.listEvents(week);
      expect(api.refreshes).toHaveLength(2);
      expect(api.requests[1].headers.authorization).toBe('Bearer made-up-access-token-2');
    },
  );

  test('access that was withdrawn is said to have expired once the refresh is refused', async () => {
    const connection = await ready();
    calendar.seed({ id: 'abc123', ...times });
    calendar.authExpired = true;
    expect(await failure(connection.deleteEvent('abc123', options))).toBe('try_again');
    expect(await failure(connection.deleteEvent('abc123', options))).toBe('auth_expired');
    expect(api.requests).toHaveLength(1);
    expect(calendar.events()).toMatchObject([{ status: 'confirmed' }]);
  });

  test('lives from when it was asked for, not from when it came', async () => {
    const connection = connect();
    api.nextToken((response) => {
      clock.advance(100_000);
      reply(response, 200, { access_token: 'made-up-access-token-x', expires_in: 3600 });
    });
    api.next((response) => reply(response, 200, { kind: 'calendar#events', items: [] }));
    await connection.listEvents(week);
    clock.advance(3440_000);
    await connection.listEvents(week);
    expect(api.refreshes).toHaveLength(2);
  });

  test('without a life of its own is used once', async () => {
    const connection = connect();
    api.nextToken((response) => reply(response, 200, { access_token: 'made-up-access-token-x' }));
    api.next((response) => reply(response, 200, { kind: 'calendar#events', items: [] }));
    await connection.listEvents(week);
    await connection.listEvents(week);
    expect(api.refreshes).toHaveLength(2);
  });

  const answers: [string, (response: ServerResponse) => void, string][] = [
    ['400', (r) => reply(r, 400, { error: 'invalid_grant' }), 'auth_expired'],
    ['401', (r) => reply(r, 401, { error: 'invalid_client' }), 'auth_expired'],
    ['403', (r) => reply(r, 403), 'auth_expired'],
    ['429', (r) => reply(r, 429), 'try_again'],
    ['500', (r) => reply(r, 500), 'unreachable'],
    ['a redirect', (r) => void r.writeHead(307, { location: '/elsewhere' }).end(), 'unreachable'],
    ['not JSON', (r) => void r.end('<html>'), 'unreachable'],
    ['no token', (r) => reply(r, 200, {}), 'unreachable'],
    ['a token with a line break', (r) => reply(r, 200, { access_token: 'a\nb' }), 'unreachable'],
    [
      'huge',
      (r) => reply(r, 200, { access_token: 'a', padding: ' '.repeat(100_000) }),
      'unreachable',
    ],
    ['a reset', (r) => void r.socket!.destroy(), 'unreachable'],
    ['nothing in time', () => {}, 'unreachable'],
  ];

  // No write has been sent, so none is in doubt.
  test.each(answers)('if the refresh is answered with %s, nothing is sent', async (_, a, kind) => {
    for (const [, call] of [...READS, ...WRITES]) {
      api.nextToken(a);
      expect(await failure(call(connect({ timeoutMs: 100 })))).toBe(kind);
    }
    expect(api.requests).toEqual([]);
    expect(api.refreshes).toHaveLength(5);
  });
});

// [name, what the service does, the kind for a write]. A read changes nothing whatever happens, so
// it is never `unknown_result`.
const status = (code: number, body?: unknown) => (r: ServerResponse) => reply(r, code, body);
const rate = (reason: string) => ({ error: { errors: [{ reason }] } });
const ERRORS: [string, (response: ServerResponse) => void, string][] = [
  ['400', status(400), 'turned_down'],
  ['401', status(401), 'try_again'],
  ['403 without a reason', status(403), 'turned_down'],
  ['403, no rights', status(403, rate('forbidden')), 'turned_down'],
  ['403, rate limit', status(403, rate('rateLimitExceeded')), 'try_again'],
  ['403, user rate limit', status(403, rate('userRateLimitExceeded')), 'try_again'],
  ['404', status(404), 'not_found'],
  ['410', status(410), 'not_found'],
  ['412', status(412), 'conflict'],
  ['429', status(429), 'try_again'],
  ['405', status(405), 'unknown_result'],
  ['408', status(408), 'unknown_result'],
  ['500', status(500), 'unknown_result'],
  ['502', status(502), 'unknown_result'],
  ['503', status(503), 'unknown_result'],
  ['a redirect', (r) => void r.writeHead(307, { location: '/token' }).end(), 'unknown_result'],
];
const BROKEN: [string, (response: ServerResponse) => void][] = [
  ['a reset before the reply', (r) => void r.socket!.destroy()],
  [
    'a reset in the middle of the reply',
    (r) => {
      r.writeHead(200, { 'content-length': '1000' });
      r.write('{"id":', () => r.socket!.resetAndDestroy());
    },
  ],
  [
    'a cut off reply',
    (r) => {
      r.writeHead(200, { 'content-length': '1000' });
      r.write('{"id":', () => r.socket!.end());
    },
  ],
  ['a reply that is not JSON', (r) => void r.end('<html>made-up-secret-reply</html>')],
  ['half an object', (r) => void r.end('{"id":"abc123"')],
  // Right in every way but its length.
  ['a huge reply', (r) => void r.end(JSON.stringify(right) + ' '.repeat(MAX_REPLY_BYTES))],
  ['nothing in time', () => {}],
  ['half a reply in time', (r) => void r.writeHead(200).write('{')],
];

describe('errors (criterion 4)', () => {
  test.each(ERRORS)('a write answered with %s', async (_, answer, kind) => {
    const connection = await ready({ timeoutMs: 2000 });
    for (const [name, call] of WRITES) {
      api.requests.length = 0;
      api.next(answer);
      expect(await failure(call(connection))).toBe(kind);
      expect(api.requests, name).toHaveLength(1);
    }
  });

  test.each(ERRORS)('a read answered with %s', async (name, answer, kind) => {
    const connection = await ready({ timeoutMs: 2000 });
    for (const [method, call] of READS) {
      api.requests.length = 0;
      api.next(answer);
      // An event that is not there is no error.
      if (method === 'get' && kind === 'not_found') {
        expect(await call(connection), name).toBeNull();
      } else {
        const expected = kind === 'unknown_result' ? 'unreachable' : kind;
        expect(await failure(call(connection))).toBe(expected);
      }
      expect(api.requests).toHaveLength(1);
    }
  });

  test('409 is a duplicate for a new event and a conflict for a change', async () => {
    const connection = await ready();
    const kinds = [];
    for (const [, call] of WRITES) {
      api.next(status(409));
      kinds.push(await failure(call(connection)));
    }
    expect(kinds).toEqual(['duplicate', 'conflict', 'conflict']);
  });

  test.each(BROKEN)(
    '%s: a write is unknown, a read failed, one request each',
    async (broken, answer) => {
      const connection = await ready({ timeoutMs: 500 });
      for (const [kind, calls] of [
        ['unknown_result', WRITES],
        // A reply that was refused for its size is not one that never came.
        [broken === 'a huge reply' ? 'too_large' : 'unreachable', READS],
      ] as const) {
        for (const [name, call] of calls) {
          api.requests.length = 0;
          api.next(answer);
          expect(await failure(call(connection)), name).toBe(kind);
          expect(api.requests, name).toHaveLength(1);
        }
      }
    },
  );

  test('a refused connection sent nothing', async () => {
    const connection = connect({ baseUrl: await closedPort() });
    for (const [, call] of [...WRITES, ...READS]) {
      expect(await failure(call(connection))).toBe('unreachable');
    }
    const noToken = connect({ tokenUrl: await closedPort() });
    expect(await failure(WRITES[0][1](noToken))).toBe('unreachable');
  });

  // Made up, as Node reports them: a test must not look up a name or reach another computer.
  test.each([
    ['DNS failure', false, 'unreachable'],
    ['no route', false, 'unreachable'],
    ['a reset while reading', true, 'unknown_result'],
  ])('%s', async (_, connected, kind) => {
    const connection = await ready();
    const sent = vi.spyOn(http, 'request').mockImplementation((() =>
      madeUpRequest((request) => {
        const socket = new EventEmitter();
        request.emit('socket', socket);
        if (connected) socket.emit('connect');
        request.emit('error', new Error(`failed ${FAKE_CREDENTIALS.clientSecret}`));
      })) as never);
    for (const [, call] of WRITES) expect(await failure(call(connection))).toBe(kind);
    for (const [, call] of READS) expect(await failure(call(connection))).toBe('unreachable');
    expect(sent).toHaveBeenCalledTimes(5);
  });

  test.each([
    ['never finished', (_: Socket) => {}],
    ['answered with something else', (socket: Socket) => void socket.end('HTTP/1.1 200 OK\r\n')],
  ])('a TLS handshake that is %s sent nothing', async (_, answer) => {
    const sockets: Socket[] = [];
    const server = createTcpServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => {});
      answer(socket);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const other = connect({ baseUrl: `https://127.0.0.1:${port}/`, timeoutMs: 200 });
    expect(await failure(other.deleteEvent('abc123', options))).toBe('unreachable');
    expect(sockets).toHaveLength(1);
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });

  test.each<[number, string]>([
    [403, 'turned_down'],
    [412, 'conflict'],
  ])('a %i of which the text cannot be read keeps its status', async (code, kind) => {
    const connection = await ready({ timeoutMs: 2000 });
    for (const [, call] of WRITES) {
      api.next((r) => {
        r.writeHead(code, { 'content-length': '1000' });
        r.write('{"error":', () => r.socket!.end());
      });
      expect(await failure(call(connection))).toBe(kind);
    }
  });

  test('the reason of a 403 is not read from a reply that is too long', async () => {
    const connection = await ready();
    const long = (length: number) => ({
      ...rate('rateLimitExceeded'),
      padding: ' '.repeat(length),
    });
    api.next(status(403, long(60_000)));
    expect(await failure(connection.deleteEvent('abc123', options))).toBe('try_again');
    api.next(status(403, long(70_000)));
    expect(await failure(connection.deleteEvent('abc123', options))).toBe('turned_down');
  });

  test.each<[string, object]>([
    ['another event', { ...right, id: 'other' }],
    ['no ID', { ...right, id: undefined }],
    ['an empty object', {}],
    ['another start', { ...right, start: { dateTime: END } }],
    ['another end', { ...right, end: { dateTime: START } }],
    ['no times', { ...right, start: undefined, end: undefined }],
    ['a cancelled event', { ...right, status: 'cancelled' }],
  ])('success with %s is unknown', async (_, body) => {
    const connection = await ready();
    for (const [, call] of WRITES.slice(0, 2)) {
      api.next(status(200, body));
      expect(await failure(call(connection))).toBe('unknown_result');
    }
  });

  test('a deletion answered with something is unknown', async () => {
    const connection = await ready();
    api.next(status(200, right));
    expect(await failure(connection.deleteEvent('abc123', options))).toBe('unknown_result');
  });

  test('the same times written for another zone are the same', async () => {
    const connection = await ready();
    const start = { dateTime: '2026-03-03T18:00:00Z' };
    const end = { dateTime: '2026-03-03T13:30:00-05:00' };
    api.next(status(200, { ...right, start, end }));
    await expect(connection.patchEventTime('abc123', change, options)).resolves.toBeDefined();
  });

  test('a read of one event answered with another is an error', async () => {
    const connection = await ready();
    api.next(status(200, { ...right, id: 'other' }));
    expect(await failure(connection.getEvent('abc123'))).toBe('unreachable');
  });
});

describe('one request on the wire, whatever the answer (T14c, R5.4)', () => {
  const answers: [string, (response: ServerResponse) => void][] = [
    ['421', status(421)],
    ['401 with a challenge', (r) => void r.writeHead(401, { 'www-authenticate': 'Basic' }).end()],
    ['407', (r) => void r.writeHead(407, { 'proxy-authenticate': 'Basic' }).end()],
    ['307', (r) => void r.writeHead(307, { location: '/calendar/v3/elsewhere' }).end()],
    ['308', (r) => void r.writeHead(308, { location: '/calendar/v3/elsewhere' }).end()],
    ['503 with Retry-After', (r) => void r.writeHead(503, { 'retry-after': '0' }).end()],
    [
      'a change of protocol',
      (r) => void r.writeHead(101, { connection: 'upgrade', upgrade: 'h2c' }).end(),
    ],
    ['a closed connection', (r) => void r.socket!.destroy()],
  ];

  describe.each(answers)('%s', (_, answer) => {
    test.each([...WRITES, ...READS])('to %s, with "stop" right after', async (_, call) => {
      let stopped = false;
      const connection = await ready({
        timeoutMs: 2000,
        beforeRequest: (kind) => {
          if (stopped) throw new StoppedError();
          allowed.push(kind ?? 'request');
        },
      });
      api.next((response) => {
        stopped = true;
        answer(response);
      });
      await failure(call(connection));
      expect(api.requests).toHaveLength(1);
      expect(allowed).toEqual(['request']);
    });

    test('to the refresh of a token', async () => {
      api.nextToken(answer);
      await failure(connect({ timeoutMs: 2000 }).deleteEvent('abc123', options));
      expect(api.refreshes).toHaveLength(1);
      expect(api.requests).toEqual([]);
      expect(allowed).toEqual(['token_refresh']);
    });
  });

  test('each request has a connection of its own, which is not kept', async () => {
    const used = new Set<unknown>();
    const connection = await ready();
    for (let i = 0; i < 3; i++) {
      api.next((response) => {
        used.add(response.socket);
        reply(response, 200, { kind: 'calendar#events', items: [] });
      });
      await connection.listEvents(week);
    }
    expect(used.size).toBe(3);
    for (const { headers } of api.requests) expect(headers.connection).toBe('close');
  });
});

describe('replies are checked (criterion 6)', () => {
  const stored = {
    ...right,
    organizer: { self: true },
    status: 'confirmed',
  };

  async function listed(body: object): Promise<CalEvent> {
    const connection = await ready();
    api.next(status(200, { kind: 'calendar#events', items: [body] }));
    return (await connection.listEvents(week)).events[0];
  }

  test.each<[string, object]>([
    ['attendees: null', { attendees: null }],
    ['attendees: {}', { attendees: {} }],
    ['a guest that is null', { attendees: [null] }],
    ['self: "true"', { attendees: [{ email: 'sam@example.com', self: 'true' }] }],
    ['an unknown answer', { attendees: [{ self: true, responseStatus: 'no' }] }],
    ['attendeesOmitted: "true"', { attendeesOmitted: 'true' }],
    ['attendeesOmitted: null', { attendeesOmitted: null }],
    ['organizer.self: "false"', { organizer: { self: 'false' } }],
    ['transparency: "free"', { transparency: 'free' }],
    ['status: "gone"', { status: 'gone' }],
    ['eventType: null', { eventType: null }],
    ['start: null', { start: null }],
    ['a start that is a number', { start: { dateTime: 5 } }],
    ['recurrence: "daily"', { recurrence: 'daily' }],
    ['visibility: 1', { visibility: 1 }],
    ['summary: {}', { summary: {} }],
    ['additionalGuests: "1"', { attendees: [{ self: true, additionalGuests: '1' }] }],
    ['etag: 1', { etag: 1 }],
  ])('%s fails the reply', async (_, odd) => {
    const connection = await ready();
    const body = { ...stored, ...odd };
    api.next(status(200, { kind: 'calendar#events', items: [body] }));
    expect(await failure(connection.listEvents(week))).toBe('unreachable');
    api.next(status(200, body));
    expect(await failure(connection.getEvent('abc123'))).toBe('unreachable');
    api.next(status(200, body));
    expect(await failure(connection.patchEventTime('abc123', change, options))).toBe(
      'unknown_result',
    );
  });

  test.each<[string, object]>([
    ['no items', { kind: 'calendar#events' }],
    ['no kind', { items: [] }],
    ['items: null', { kind: 'calendar#events', items: null }],
    ['a page token that is a number', { kind: 'calendar#events', items: [], nextPageToken: 2 }],
    ['an empty page token', { kind: 'calendar#events', items: [], nextPageToken: '' }],
  ])('a list with %s is not an empty calendar', async (_, body) => {
    const connection = await ready();
    api.next(status(200, body));
    expect(await failure(connection.listEvents(week))).toBe('unreachable');
  });

  test('a whole event is solo and busy', async () => {
    const found = await listed(stored);
    expect([isSolo(found), isBusy(found)]).toEqual([true, true]);
  });

  test.each<[string, object]>([
    ['no organizer', { organizer: undefined }],
    ['an organizer without self', { organizer: { email: 'owner@example.com' } }],
    ['omitted guests', { attendeesOmitted: true }],
    ['a guest without an address', { attendees: [{}] }],
    ['a guest who brings others', { attendees: [{ self: true, additionalGuests: 1 }] }],
  ])('with %s it is not solo', async (_, odd) => {
    expect(isSolo(await listed({ ...stored, ...odd }))).toBe(false);
  });

  test('a guest who brings nobody leaves it solo, on a read and on a write', async () => {
    const attendees = [{ email: 'owner@example.com', self: true, additionalGuests: 0 }];
    const found = await listed({ ...stored, attendees });
    expect(isSolo(found)).toBe(true);
    expect(found).not.toHaveProperty('attendeesOmitted');
    expect(found.attendees![0]).not.toHaveProperty('additionalGuests');

    const others = [{ self: true, additionalGuests: 2 }];
    const connection = await ready();
    api.next(status(200, { ...stored, attendees: others }));
    expect(isSolo((await connection.getEvent('abc123'))!)).toBe(false);
    api.next(status(200, { ...stored, attendees: others }));
    expect(isSolo(await connection.patchEventTime('abc123', change, options))).toBe(false);
  });

  test.each<[string, object]>([
    ['no start', { start: undefined }],
    ['no end', { end: undefined }],
    ['an unreadable time', { end: { dateTime: 'soon' } }],
    ['an unspecified end at the start', { end: { dateTime: START }, endTimeUnspecified: true }],
  ])('with %s it is busy', async (_, odd) => {
    const found = await listed({ ...stored, ...odd });
    expect(isBusy(found)).toBe(true);
    expect(interval(found, ZONE)).toMatchObject({ unreadable: true });
  });

  test('a deleted event of which only the ID is left is cancelled, and not solo', async () => {
    const connection = await ready();
    api.next(status(200, { id: 'abc123', status: 'cancelled' }));
    const found = (await connection.getEvent('abc123'))!;
    expect(found.status).toBe('cancelled');
    expect(isSolo(found)).toBe(false);
  });

  test('keeps a visibility it does not know, and drops fields it does not use', async () => {
    const found = await listed({ ...stored, visibility: 'secret', hangoutLink: 'x' });
    expect(found.visibility).toBe('secret');
    expect(found).not.toHaveProperty('hangoutLink');
    expect(found).not.toHaveProperty('kind');
  });
});

describe('many large replies at once', () => {
  test('are worked through one for each turn of the event loop', async () => {
    const connection = await ready();
    const items = Array.from({ length: 250 }, (_, i) =>
      asReply(calendar.seed({ id: `event${i}`, ...times })),
    );
    const held: ServerResponse[] = [];
    const count = 20;
    for (let i = 0; i < count; i++) {
      api.next((response) => {
        if (held.push(response) === count) {
          for (const one of held) reply(one, 200, { kind: 'calendar#events', items });
        }
      });
    }
    let turn = 0;
    let done = false;
    const tick = () => {
      turn++;
      if (!done) setImmediate(tick);
    };
    setImmediate(tick);
    const turns = await Promise.all(
      Array.from({ length: count }, async () => {
        const { events } = await connection.listEvents(week);
        expect(events).toHaveLength(250);
        return turn;
      }),
    );
    done = true;
    expect(new Set(turns).size).toBe(count);
  });
});

describe('how much a reply may hold', () => {
  const listed = (body: string) => async () => {
    const connection = await ready();
    api.next((response) => void response.end(body));
    return connection.listEvents(week);
  };
  const page = (items: unknown[], more = {}) =>
    JSON.stringify({ kind: 'calendar#events', items, ...more });
  const events = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `e${i}` }));

  test('a page holds as many events as were asked for, and not one more', async () => {
    expect(PAGE_SIZE).toBe(250);
    expect((await listed(page(events(PAGE_SIZE)))()).events).toHaveLength(PAGE_SIZE);
    expect(api.requests.at(-1)!.url).toContain(`maxResults=${PAGE_SIZE}`);
    expect(await failure(listed(page(events(PAGE_SIZE + 1)))())).toBe('unreachable');
  });

  test.each<[string, string]>([
    ['numbers', `[${'0,'.repeat(MAX_REPLY_MARKS)}0]`],
    ['nested lists', '['.repeat(MAX_REPLY_MARKS) + ']'.repeat(MAX_REPLY_MARKS)],
    ['objects', `[${'{},'.repeat(MAX_REPLY_MARKS / 2)}{}]`],
    // A quote after an even number of backslashes ends its string.
    ['values after a backslash', `["\\\\",${'0,'.repeat(MAX_REPLY_MARKS)}0]`],
  ])('too many %s are refused, also in a field that is not used', async (_, value) => {
    const body = `{"kind":"calendar#events","items":[],"x":${value}}`;
    expect(await failure(listed(body)())).toBe('too_large');
  });

  test('a full page with 200 guests in every event is read', async () => {
    const attendees = Array.from({ length: 200 }, (_, k) => ({
      email: `first.last${k}@example.com`,
      displayName: 'First Last',
      responseStatus: 'accepted',
    }));
    const full = events(PAGE_SIZE).map((one) => ({ ...one, attendees }));
    expect((await listed(page(full))()).events).toHaveLength(PAGE_SIZE);
  });

  test('a token for the next page that is too long for an address is not taken', async () => {
    const next = (length: number) => listed(page([], { nextPageToken: 'n'.repeat(length) }))();
    expect((await next(8192)).nextPageToken).toHaveLength(8192);
    expect(await failure(next(8193))).toBe('unreachable');
  });

  test('what a text says is not counted', async () => {
    const description = '",[{\\'.repeat(MAX_REPLY_MARKS);
    const found = await listed(page([{ id: 'e', description }]))();
    expect(found.events[0]!.description).toBe(description);
  });

  test('a reply to a write with too many values confirms nothing', async () => {
    const connection = await ready();
    const x = Array<number>(MAX_REPLY_MARKS + 1).fill(0);
    api.next(status(200, { ...right, x }));
    expect(await failure(connection.insertEvent(newEvent, { sendUpdates: 'none' }))).toBe(
      'unknown_result',
    );
  });
});

describe('a closed connection sends nothing', () => {
  test('not a request whose token is already there', async () => {
    const connection = await ready();
    connection.close();
    for (const [, call] of READS) expect(await failure(call(connection))).toBe('unreachable');
    for (const [, call] of WRITES) expect(await failure(call(connection))).toBe('unreachable');
    expect(allowed).toEqual([]);
    expect(api.requests).toEqual([]);
  });

  test('not a refresh of the token', async () => {
    const connection = connect();
    connection.close();
    for (const [, call] of [...READS, ...WRITES]) {
      expect(await failure(call(connection))).toBe('unreachable');
    }
    expect(allowed).toEqual([]);
    expect([...api.refreshes, ...api.requests]).toEqual([]);
  });
});
