// The Google Calendar connection (T14, R12.2), against a loopback imitation. Nothing here shows
// what Google itself does.

import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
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
  type GoogleOptions,
} from '../src/calendar/google.ts';
import type { CalEvent } from '../src/calendar/types.ts';
import { CalendarGuard, StoppedError } from '../src/gate/calendar-guard.ts';
import { interval, isBusy, isSolo } from '../src/gate/read.ts';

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

  test('uses Google if no address is given, with a time limit on every request', async () => {
    const limit = vi.spyOn(AbortSignal, 'timeout');
    const sent = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const body = String(url).endsWith('/token')
        ? { access_token: 'x', expires_in: 3600 }
        : { kind: 'calendar#events', items: [] };
      return Response.json(body);
    });
    await connect({ baseUrl: undefined, tokenUrl: undefined }).listEvents(week);
    expect(String(sent.mock.calls[0][0])).toBe(GOOGLE_TOKEN_URL);
    expect(String(sent.mock.calls[1][0])).toMatch(`${GOOGLE_BASE_URL}calendars/primary/events?`);
    expect(limit.mock.calls).toEqual([[20_000], [20_000]]);
    expect(sent.mock.calls.map(([, init]) => init?.signal)).toEqual(
      limit.mock.results.map((result) => result.value),
    );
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
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      order.push('fetch');
      return real(url, init);
    });
    const connection = connect({
      beforeRequest: (kind) => {
        order.push(kind ?? 'request');
        queueMicrotask(() => order.push('something ran in between'));
      },
    });
    await connection.getEvent('abc123');
    await connection.getEvent('abc123');
    expect(order.filter((_, i) => order[i - 1] !== 'fetch')).toEqual([
      'token_refresh',
      'fetch',
      'request',
      'fetch',
      'request',
      'fetch',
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

  test('is asked for again after a 401, and the refused request is not sent again', async () => {
    const connection = await ready();
    api.next((response) => reply(response, 401));
    expect(await failure(connection.deleteEvent('abc123', options))).toBe('auth_expired');
    expect(api.requests).toHaveLength(1);
    await connection.listEvents(week);
    expect(api.refreshes).toHaveLength(2);
  });

  const answers: [string, (response: ServerResponse) => void, string][] = [
    ['400', (r) => reply(r, 400, { error: 'invalid_grant' }), 'auth_expired'],
    ['401', (r) => reply(r, 401, { error: 'invalid_client' }), 'auth_expired'],
    ['403', (r) => reply(r, 403), 'auth_expired'],
    ['429', (r) => reply(r, 429), 'unreachable'],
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
  ['400', status(400), 'unreachable'],
  ['401', status(401), 'auth_expired'],
  ['403 without a reason', status(403), 'auth_expired'],
  ['403, no rights', status(403, rate('forbidden')), 'auth_expired'],
  ['403, rate limit', status(403, rate('rateLimitExceeded')), 'unreachable'],
  ['403, user rate limit', status(403, rate('userRateLimitExceeded')), 'unreachable'],
  ['404', status(404), 'not_found'],
  ['410', status(410), 'not_found'],
  ['412', status(412), 'conflict'],
  ['429', status(429), 'unreachable'],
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
    async (_, answer) => {
      const connection = await ready({ timeoutMs: 500 });
      for (const [kind, calls] of [
        ['unknown_result', WRITES],
        ['unreachable', READS],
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

  // Made up, as `fetch` reports them: a test must not look up a name or reach another computer.
  test.each([
    ['DNS failure', { code: 'ENOTFOUND', syscall: 'getaddrinfo' }, 'unreachable'],
    ['DNS not answering', { code: 'EAI_AGAIN', syscall: 'getaddrinfo' }, 'unreachable'],
    ['no route', { code: 'ENETUNREACH', syscall: 'connect' }, 'unreachable'],
    ['a time out while connecting', { code: 'UND_ERR_CONNECT_TIMEOUT' }, 'unreachable'],
    [
      'no address that connects',
      new AggregateError([{ syscall: 'connect' }, { syscall: 'connect' }]),
      'unreachable',
    ],
    [
      'an address that got further',
      new AggregateError([{ syscall: 'connect' }, { syscall: 'read' }]),
      'unknown_result',
    ],
    ['a reset while reading', { code: 'ECONNRESET', syscall: 'read' }, 'unknown_result'],
    ['an error without a cause', undefined, 'unknown_result'],
  ])('%s', async (_, cause, kind) => {
    const connection = await ready();
    const sent = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new TypeError(`fetch failed ${FAKE_CREDENTIALS.clientSecret}`, { cause }));
    for (const [, call] of WRITES) expect(await failure(call(connection))).toBe(kind);
    for (const [, call] of READS) expect(await failure(call(connection))).toBe('unreachable');
    expect(sent).toHaveBeenCalledTimes(5);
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
  ])('with %s it is not solo', async (_, odd) => {
    expect(isSolo(await listed({ ...stored, ...odd }))).toBe(false);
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
