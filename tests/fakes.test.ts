import { execFile, execFileSync, execSync, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { beforeEach, describe, expect, test } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import type { NewEvent } from '../src/calendar/types.ts';
import type { ChatMessage } from '../src/types.ts';
import { takeViolations } from './setup/no-network.ts';

const run = promisify(execFile);

const newEvent = (overrides: Partial<NewEvent> = {}): NewEvent => ({
  id: 'abc123',
  summary: 'Planning',
  description: '',
  location: '',
  transparency: 'opaque',
  start: { dateTime: '2026-03-03T10:00:00-08:00' },
  end: { dateTime: '2026-03-03T10:30:00-08:00' },
  ...overrides,
});
const withSam = () => newEvent({ attendees: [{ email: 'sam@example.com' }] });
const week = { timeMin: '2026-03-02T00:00:00-08:00', timeMax: '2026-03-09T00:00:00-08:00' };
const later = {
  start: '2026-03-04T11:00:00-08:00',
  end: '2026-03-04T11:30:00-08:00',
  timeZone: 'America/Los_Angeles',
};
const kind = (value: string) => expect.objectContaining({ name: 'CalendarError', kind: value });

describe('fake calendar (R9.1)', () => {
  let calendar: FakeCalendar;
  beforeEach(() => {
    calendar = new FakeCalendar();
  });

  test('is made for one calendar', () => {
    expect(calendar.calendarId).toBe('primary');
    expect(new FakeCalendar({ calendarId: 'other' }).calendarId).toBe('other');
  });

  test('creates, lists, reads, moves and cancels, recording each request and invite', async () => {
    const created = await calendar.insertEvent(withSam(), { sendUpdates: 'all' });
    expect(created.organizer).toEqual({ email: 'owner@example.com', self: true });
    expect((await calendar.listEvents(week)).events).toEqual([created]);
    expect(await calendar.getEvent('abc123')).toEqual(created);

    const moved = await calendar.patchEventTime('abc123', later, {
      ifMatch: created.etag,
      sendUpdates: 'all',
    });
    expect(moved.start.dateTime).toBe(later.start);
    expect(moved.etag).not.toBe(created.etag);

    await calendar.deleteEvent('abc123', { ifMatch: moved.etag, sendUpdates: 'all' });
    expect((await calendar.listEvents(week)).events).toEqual([]);
    expect((await calendar.getEvent('abc123'))?.status).toBe('cancelled');

    expect(calendar.requests.map((r) => [r.method, r.applied])).toEqual([
      ['insertEvent', true],
      ['listEvents', false],
      ['getEvent', false],
      ['patchEventTime', true],
      ['deleteEvent', true],
      ['listEvents', false],
      ['getEvent', false],
    ]);
    expect(calendar.requests[0].args).toEqual([withSam(), { sendUpdates: 'all' }]);
    expect(calendar.invites).toEqual(
      ['invite', 'update', 'cancellation'].map((k) => ({
        kind: k,
        eventId: 'abc123',
        to: ['sam@example.com'],
      })),
    );
  });

  test('keeps the visibility of a new event, and takes no unknown one', async () => {
    const created = await calendar.insertEvent(newEvent({ visibility: 'private' }), {
      sendUpdates: 'none',
    });
    expect(created.visibility).toBe('private');
    const odd = newEvent({ id: 'def456', visibility: 'secret' as 'private' });
    await expect(calendar.insertEvent(odd, { sendUpdates: 'none' })).rejects.toThrow('visibility');
    expect(calendar.events()).toHaveLength(1);
  });

  test('records no invite without guests or with sendUpdates none', async () => {
    await calendar.insertEvent(newEvent(), { sendUpdates: 'all' });
    await calendar.insertEvent({ ...withSam(), id: 'def456' }, { sendUpdates: 'none' });
    expect(calendar.invites).toEqual([]);
  });

  test('rejects a stale ifMatch as conflict and changes nothing', async () => {
    const created = await calendar.insertEvent(withSam(), { sendUpdates: 'none' });
    const edited = calendar.externalEdit('abc123', { summary: 'Changed by someone else' });
    expect(edited.etag).not.toBe(created.etag);
    const stale = { ifMatch: created.etag, sendUpdates: 'all' } as const;
    await expect(calendar.patchEventTime('abc123', later, stale)).rejects.toEqual(kind('conflict'));
    await expect(calendar.deleteEvent('abc123', stale)).rejects.toEqual(kind('conflict'));
    expect(calendar.events()).toEqual([edited]);
    expect(calendar.invites).toEqual([]);
  });

  test('rejects a duplicate ID, even of a deleted event', async () => {
    const created = await calendar.insertEvent(newEvent(), { sendUpdates: 'none' });
    const again = () => calendar.insertEvent(newEvent(), { sendUpdates: 'none' });
    await expect(again()).rejects.toEqual(kind('duplicate'));
    await calendar.deleteEvent('abc123', { ifMatch: created.etag, sendUpdates: 'none' });
    await expect(again()).rejects.toEqual(kind('duplicate'));
  });

  test('reports unknown and deleted events', async () => {
    expect(await calendar.getEvent('nothing')).toBeNull();
    await expect(
      calendar.deleteEvent('nothing', { ifMatch: '"1"', sendUpdates: 'none' }),
    ).rejects.toEqual(kind('not_found'));
  });

  test('refuses what the real service would call a bad request', async () => {
    const insert = (event: NewEvent) => calendar.insertEvent(event, { sendUpdates: 'none' });
    await expect(insert(newEvent({ id: 'has-hyphen' }))).rejects.toThrow('invalid event id');
    await expect(insert(newEvent({ start: { dateTime: '2026-03-03T10:00:00' } }))).rejects.toThrow(
      'with offset',
    );
    await expect(
      insert(newEvent({ end: { dateTime: '2026-03-03T10:00:00-08:00' } })),
    ).rejects.toThrow('end must be after start');
    await expect(calendar.listEvents({ ...week, pageToken: 'x' })).rejects.toThrow('page token');
    expect(calendar.events()).toEqual([]);
  });

  test('pages results, in the order added and not by time', async () => {
    calendar.pageSize = 2;
    for (const [id, hour] of [
      ['c', '12'],
      ['a', '09'],
      ['b', '10'],
    ]) {
      calendar.seed({
        id,
        start: { dateTime: `2026-03-03T${hour}:00:00-08:00` },
        end: { dateTime: `2026-03-03T${hour}:30:00-08:00` },
      });
    }
    const first = await calendar.listEvents(week);
    const second = await calendar.listEvents({ ...week, pageToken: first.nextPageToken });
    expect(first.events.map((e) => e.id)).toEqual(['c', 'a']);
    expect(second.events.map((e) => e.id)).toEqual(['b']);
    expect(second.nextPageToken).toBeUndefined();
  });

  test('lists events that overlap the range, including all-day ones', async () => {
    calendar.seed({ id: 'allday', start: { date: '2026-03-08' }, end: { date: '2026-03-09' } });
    calendar.seed({
      id: 'ends-at-start',
      start: { dateTime: '2026-03-01T23:00:00-08:00' },
      end: { dateTime: week.timeMin },
    });
    expect((await calendar.listEvents(week)).events.map((e) => e.id)).toEqual(['allday']);
  });

  test('returns copies, so changing a result changes nothing stored', async () => {
    const created = await calendar.insertEvent(withSam(), { sendUpdates: 'none' });
    created.summary = 'tampered';
    created.attendees?.push({ email: 'eve@example.net' });
    const stored = await calendar.getEvent('abc123');
    expect(stored?.summary).toBe('Planning');
    expect(stored?.attendees).toHaveLength(1);
  });

  test('a move or cancel with sendUpdates none tells no guest', async () => {
    const created = await calendar.insertEvent(withSam(), { sendUpdates: 'none' });
    const quiet = { sendUpdates: 'none' } as const;
    const moved = await calendar.patchEventTime('abc123', later, {
      ...quiet,
      ifMatch: created.etag,
    });
    await calendar.deleteEvent('abc123', { ...quiet, ifMatch: moved.etag });
    expect(calendar.invites).toEqual([]);
  });

  test('leaves the user out of the invites', async () => {
    const attendees = [{ email: 'owner@example.com' }, { email: 'sam@example.com' }];
    await calendar.insertEvent(newEvent({ attendees }), { sendUpdates: 'all' });
    expect(calendar.invites.map((i) => i.to)).toEqual([['sam@example.com']]);
  });

  test('a delete changes the etag, and a deleted event is not found again', async () => {
    const { etag } = await calendar.insertEvent(newEvent(), { sendUpdates: 'none' });
    await calendar.deleteEvent('abc123', { ifMatch: etag, sendUpdates: 'none' });
    const deleted = await calendar.getEvent('abc123');
    expect(deleted?.etag).not.toBe(etag);
    const options = { ifMatch: deleted!.etag, sendUpdates: 'none' } as const;
    await expect(calendar.deleteEvent('abc123', options)).rejects.toEqual(kind('not_found'));
    await expect(calendar.patchEventTime('abc123', later, options)).rejects.toEqual(
      kind('not_found'),
    );
  });

  test('does not list events that start at or after timeMax', async () => {
    const end = { dateTime: '2026-03-09T01:00:00-08:00' };
    calendar.seed({ id: 'at-end', start: { dateTime: week.timeMax }, end });
    calendar.seed({ id: 'after', start: { dateTime: '2026-03-09T00:30:00-08:00' }, end });
    expect((await calendar.listEvents(week)).events).toEqual([]);
  });

  test('keeps its own copies of requests and events', async () => {
    const event = withSam();
    const query = { ...week };
    await calendar.insertEvent(event, { sendUpdates: 'none' });
    await calendar.listEvents(query);
    event.summary = 'tampered';
    event.attendees![0].email = 'eve@example.net';
    query.timeMin = 'tampered';
    calendar.events()[0].summary = 'tampered';

    expect(calendar.requests[0].args[0]).toEqual(withSam());
    expect(calendar.requests[1].args[0]).toEqual(week);
    expect(calendar.events()[0].summary).toBe('Planning');
    expect(calendar.events()[0].attendees?.[0].email).toBe('sam@example.com');
  });

  test('sends each request without waiting after beforeRequest', async () => {
    const pending = calendar.insertEvent(newEvent(), { sendUpdates: 'none' });
    // Not awaited yet: a "stop" could not have come in between.
    expect(calendar.requests).toMatchObject([{ method: 'insertEvent', applied: true }]);
    expect(calendar.events()).toHaveLength(1);
    await pending;
  });

  test('writes times in its own time zone', async () => {
    const start = { dateTime: '2026-03-03T18:00:00Z' };
    const end = { dateTime: '2026-03-03T19:30:00+01:00' };
    const created = await calendar.insertEvent(newEvent({ start, end }), { sendUpdates: 'none' });
    expect([created.start.dateTime, created.end.dateTime]).toEqual([
      '2026-03-03T10:00:00-08:00',
      '2026-03-03T10:30:00-08:00',
    ]);
    const moved = await calendar.patchEventTime(
      'abc123',
      { start: '2026-03-04T19:00:00Z', end: '2026-03-04T20:00:00Z', timeZone: 'Europe/Paris' },
      { ifMatch: created.etag, sendUpdates: 'none' },
    );
    expect([moved.start.dateTime, moved.end.dateTime]).toEqual([
      '2026-03-04T11:00:00-08:00',
      '2026-03-04T12:00:00-08:00',
    ]);
  });

  test.each([
    ['a time zone', 'time zone', { start: { ...newEvent().start, timeZone: 'Mars/Olympus' } }],
    ['an empty time zone', 'time zone', { end: { ...newEvent().end, timeZone: '' } }],
    ['no "@"', 'guest address', { attendees: [{ email: 'sam' }] }],
    ['two addresses', 'guest address', { attendees: [{ email: 'a@example.com,b@example.com' }] }],
    ['a line break', 'guest address', { attendees: [{ email: 'sam@example.com\n' }] }],
    ['date and dateTime', 'cannot mix', { start: { ...newEvent().start, date: '2026-03-03' } }],
    ['a date start only', 'cannot mix', { start: { date: '2026-03-03' } }],
    ['a date end only', 'cannot mix', { end: { date: '2026-03-04' } }],
  ])('rejects an event with %s as a test error', async (_name, message, change) => {
    calendar.lostReply();
    const insert = calendar.insertEvent(newEvent(change), { sendUpdates: 'all' });
    await expect(insert).rejects.toThrow(message);
    await expect(insert).rejects.not.toHaveProperty('kind');
    expect(calendar.events()).toEqual([]);
    expect(calendar.invites).toEqual([]);
  });

  test('rejects a move to an invalid time zone, and any other sendUpdates', async () => {
    const created = await calendar.insertEvent(withSam(), { sendUpdates: 'none' });
    const good = { ifMatch: created.etag, sendUpdates: 'all' } as const;
    const bad = { ifMatch: created.etag, sendUpdates: 'externalOnly' as 'all' };
    for (const [message, attempt] of [
      ['time zone', () => calendar.patchEventTime('abc123', { ...later, timeZone: 'x' }, good)],
      ['sendUpdates', () => calendar.insertEvent(newEvent({ id: 'def456' }), bad)],
      ['sendUpdates', () => calendar.patchEventTime('abc123', later, bad)],
      ['sendUpdates', () => calendar.deleteEvent('abc123', bad)],
    ] as const) {
      await expect(attempt()).rejects.toThrow(message);
    }
    expect(calendar.events()).toEqual([created]);
    expect(calendar.invites).toEqual([]);
  });

  test('calls beforeRequest synchronously, once per request, and sends nothing if it throws', async () => {
    let calls = 0;
    calendar.beforeRequest = () => void calls++;
    const pending = [
      calendar.listEvents(week),
      calendar.getEvent('x'),
      calendar.insertEvent(newEvent(), { sendUpdates: 'none' }),
    ];
    expect(calls).toBe(3);
    await Promise.all(pending);

    calendar.beforeRequest = () => {
      throw new Error('stopped');
    };
    await expect(
      calendar.insertEvent(newEvent({ id: 'def456' }), { sendUpdates: 'none' }),
    ).rejects.toThrow('stopped');
    expect(calendar.requests).toHaveLength(3);
    expect(calendar.events()).toHaveLength(1);
  });
});

describe('fake calendar faults (R9.2)', () => {
  let calendar: FakeCalendar;
  beforeEach(() => {
    calendar = new FakeCalendar();
  });

  test.each([
    ['offline', 'unreachable'],
    ['authExpired', 'auth_expired'],
  ] as const)('%s fails every request and changes nothing', async (flag, expected) => {
    calendar[flag] = true;
    await expect(calendar.listEvents(week)).rejects.toEqual(kind(expected));
    await expect(calendar.insertEvent(withSam(), { sendUpdates: 'all' })).rejects.toEqual(
      kind(expected),
    );
    expect(calendar.events()).toEqual([]);
    expect(calendar.invites).toEqual([]);
    expect(calendar.requests).toHaveLength(2);
  });

  test('lostReply applies the next write once, then reports unknown_result', async () => {
    calendar.lostReply();
    await calendar.listEvents(week);
    await expect(calendar.insertEvent(withSam(), { sendUpdates: 'all' })).rejects.toEqual(
      kind('unknown_result'),
    );
    expect(calendar.events()).toHaveLength(1);
    expect(calendar.invites).toHaveLength(1);
    await calendar.insertEvent(newEvent({ id: 'def456' }), { sendUpdates: 'none' });
  });

  test('lostReply can name one kind of write', async () => {
    calendar.lostReply('deleteEvent');
    const created = await calendar.insertEvent(newEvent(), { sendUpdates: 'none' });
    await expect(
      calendar.deleteEvent('abc123', { ifMatch: created.etag, sendUpdates: 'none' }),
    ).rejects.toEqual(kind('unknown_result'));
    expect(calendar.events()[0].status).toBe('cancelled');
  });

  test('holdReply applies the change but keeps the reply until released', async () => {
    const hold = calendar.holdReply('insertEvent');
    await calendar.listEvents(week);
    let settled = false;
    const reply = calendar.insertEvent(newEvent(), { sendUpdates: 'none' }).then((event) => {
      settled = true;
      return event;
    });
    await hold.received;
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    expect(calendar.events()).toHaveLength(1);
    hold.release();
    expect((await reply).id).toBe('abc123');
  });

  test('externalEdit changes an event without recording a request', () => {
    const seeded = calendar.seed({ id: 'x', start: newEvent().start, end: newEvent().end });
    const edited = calendar.externalEdit('x', { status: 'cancelled' });
    expect(edited.status).toBe('cancelled');
    expect(edited.etag).not.toBe(seeded.etag);
    expect(calendar.requests).toEqual([]);
  });
});

describe('fake chat (R9.3)', () => {
  test('sends as the user, another account, forwarded, edited and group', async () => {
    const clock = new FakeClock();
    const chat = new FakeChat({ clock });
    const got: ChatMessage[] = [];
    chat.onMessage(async (message) => void got.push(message));

    await chat.asUser('a');
    await chat.asOtherAccount('b');
    await chat.forwarded('c');
    await chat.edited('d');
    await chat.group('e');

    const user = {
      senderId: '1000001',
      chatId: '1000001',
      isPrivate: true,
      forwarded: false,
      edited: false,
      sentAt: clock.now().getTime(),
    };
    expect(got).toEqual([
      { ...user, text: 'a' },
      { ...user, text: 'b', senderId: '2000002', chatId: '2000002' },
      { ...user, text: 'c', forwarded: true },
      { ...user, text: 'd', edited: true },
      { ...user, text: 'e', chatId: '-3000003', isPrivate: false },
    ]);
  });

  test('records what is sent, can fail to send, and needs a listener', async () => {
    const chat = new FakeChat({ clock: new FakeClock() });
    await chat.send('question');
    chat.offline = true;
    await expect(chat.send('lost')).rejects.toThrow('offline');
    expect(chat.sent).toEqual(['question']);
    await expect(chat.asUser('stop')).rejects.toThrow('no message handler');
  });
});

describe('controlled clock (R9.5)', () => {
  test('moves only when told, and the wall clock can be turned back', () => {
    const clock = new FakeClock('2026-03-02T10:00:00Z');
    clock.advance(15 * 60_000);
    expect(clock.now().toISOString()).toBe('2026-03-02T10:15:00.000Z');
    expect(clock.monotonicMs()).toBe(900_000);
    clock.setWallClock('2026-03-02T09:00:00Z');
    expect(clock.now().toISOString()).toBe('2026-03-02T09:00:00.000Z');
    expect(clock.monotonicMs()).toBe(900_000);
    expect(() => clock.advance(-1)).toThrow('backwards');
  });
});

// 192.0.2.0/24 and .example are reserved, so nothing real is contacted even if the guard fails.
const settle = (start: (done: () => void) => void) =>
  new Promise<void>((resolve) => {
    try {
      start(resolve);
    } catch {
      resolve();
    }
  });

/** A `lookup` of the caller's own, which answers with an outside address. */
const outside = ((host: string, options: unknown, callback: (...args: unknown[]) => void) => {
  // A UDP socket also looks up the address it binds to. That one is left alone.
  const ip = host === '0.0.0.0' ? host : '192.0.2.1';
  const all = typeof options === 'object' && options !== null && 'all' in options && options.all;
  process.nextTick(() =>
    all ? callback(null, [{ address: ip, family: 4 }]) : callback(null, ip, 4),
  );
}) as net.LookupFunction & NonNullable<dgram.SocketOptions['lookup']>;

const sendWith = (create: (options: dgram.SocketOptions) => dgram.Socket) =>
  settle((done) => {
    const socket = create({ type: 'udp4', lookup: outside });
    socket.send('x', 53, '127.0.0.1', () => {
      socket.close();
      done();
    });
  });

describe('network block (R9.4)', () => {
  test.each([
    ['fetch by address', 'tcp 192.0.2.1', () => fetch('http://192.0.2.1/').catch(() => {})],
    [
      'fetch by name',
      'tcp blocked.example',
      () => fetch('https://blocked.example/').catch(() => {}),
    ],
    [
      'http',
      'tcp 192.0.2.1',
      () => settle((done) => http.get('http://192.0.2.1/').on('error', done)),
    ],
    [
      'https',
      'tcp blocked.example',
      () => settle((done) => https.get('https://blocked.example/').on('error', done)),
    ],
    [
      'net with port first',
      'tcp 192.0.2.1',
      () => settle((done) => net.connect(80, '192.0.2.1').on('error', done)),
    ],
    [
      'udp send',
      'udp 192.0.2.1',
      () => {
        const socket = dgram.createSocket('udp4');
        try {
          socket.send('x', 53, '192.0.2.1');
        } catch {
          // Swallowed, as code under test might.
        }
        socket.close();
      },
    ],
    [
      'udp connect',
      'udp 192.0.2.1',
      () => {
        const socket = dgram.createSocket('udp4');
        try {
          socket.connect(53, '192.0.2.1');
        } catch {
          // Swallowed.
        }
        socket.close();
      },
    ],
    [
      'dns lookup',
      'dns blocked.example',
      () => dns.promises.lookup('blocked.example').catch(() => {}),
    ],
    [
      'dns resolveTlsa',
      'dns blocked.example',
      () => dns.promises.resolveTlsa('blocked.example').catch(() => {}),
    ],
    [
      'net with its own lookup',
      'tcp 192.0.2.1',
      () =>
        settle((done) =>
          net.connect({ port: 80, host: 'localhost', lookup: outside }).on('error', done),
        ),
    ],
    [
      'http with its own lookup, one address at a time',
      'tcp 192.0.2.1',
      () =>
        settle((done) => {
          const options = { host: 'localhost', lookup: outside, autoSelectFamily: false };
          http.get(options).on('error', done);
        }),
    ],
    ['udp send with its own lookup', 'udp 192.0.2.1', () => sendWith(dgram.createSocket)],
    [
      'udp send with its own lookup, on a socket made with new',
      'udp 192.0.2.1',
      () =>
        sendWith((options) => {
          const Socket = dgram.Socket as unknown as new (o: dgram.SocketOptions) => dgram.Socket;
          return new Socket(options);
        }),
    ],
    [
      'udp connect with its own lookup',
      'udp 192.0.2.1',
      () =>
        settle((done) => {
          const socket = dgram.createSocket({ type: 'udp4', lookup: outside });
          socket.on('error', () => {
            socket.close();
            done();
          });
          socket.connect(53, 'localhost');
        }),
    ],
    [
      'dns resolve',
      'dns blocked.example',
      () => dns.promises.resolve4('blocked.example').catch(() => {}),
    ],
  ])('blocks and records %s', async (_name, expected, attempt) => {
    await attempt();
    expect(takeViolations()).toEqual([expected]);
  });

  test('reports the block to the caller', async () => {
    await expect(fetch('http://192.0.2.1/')).rejects.toMatchObject({
      cause: { message: 'network blocked in tests: tcp 192.0.2.1' },
    });
    takeViolations();
  });

  test.each(['127.0.0.1', 'localhost'])('allows loopback %s', async (host) => {
    const server = http.createServer((_request, response) => response.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    const { port } = server.address() as net.AddressInfo;
    expect(await (await fetch(`http://${host}:${port}/`)).text()).toBe('ok');
    server.closeAllConnections();
    server.close();
    expect(takeViolations()).toEqual([]);
  });

  test('lets IPv6 loopback through', async () => {
    // Only the guard is checked: not every machine has an IPv6 loopback to listen on.
    await settle((done) => {
      const socket = net.connect(9, '::1');
      socket.on('error', done).on('connect', () => {
        socket.destroy();
        done();
      });
    });
    expect(takeViolations()).toEqual([]);
  });

  test('allows loopback UDP', async () => {
    const receiver = dgram.createSocket('udp4');
    const sender = dgram.createSocket('udp4');
    await new Promise<void>((resolve) => receiver.bind(0, '127.0.0.1', resolve));
    const got = new Promise<string>((resolve) =>
      receiver.once('message', (message) => resolve(message.toString())),
    );
    sender.send('hello', receiver.address().port, '127.0.0.1');
    expect(await got).toBe('hello');
    sender.close();
    receiver.close();
  });

  test('allows Unix sockets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'inky-sock-'));
    const path = join(dir, 's.sock');
    const server = net.createServer((socket) => socket.end('ok'));
    await new Promise<void>((resolve) => server.listen(path, resolve));
    for (const socket of [net.connect(path), net.connect({ path })]) {
      const data = await new Promise((resolve, reject) => {
        socket.once('data', (chunk) => resolve(chunk.toString())).once('error', reject);
      });
      expect(data).toBe('ok');
    }
    server.close();
    await rm(dir, { recursive: true });
  });

  const swallow = "fetch('http://192.0.2.1/').catch(() => {})";

  test('covers Node processes that a test starts', async () => {
    await run(process.execPath, ['-e', swallow]);
    expect(takeViolations()).toEqual(['tcp 192.0.2.1']);
  });

  test.each([
    ['an empty environment', {}],
    ['an environment without NODE_OPTIONS', { PATH: process.env.PATH }],
    ['NODE_OPTIONS of its own', { NODE_OPTIONS: '--no-warnings' }],
  ])('covers Node processes given %s', async (_name, env) => {
    const args = ['-e', swallow];
    await run(process.execPath, args, { env });
    execFileSync(process.execPath, args, { env });
    spawnSync(process.execPath, args, { env });
    execSync(`"${process.execPath}" -e "${swallow}"`, { env });
    expect(takeViolations()).toEqual(Array(4).fill('tcp 192.0.2.1'));
  });

  test('covers a server started by the MCP stdio client', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['-e', swallow],
    });
    const closed = new Promise<void>((resolve) => (transport.onclose = resolve));
    await transport.start();
    await closed;
    expect(takeViolations()).toEqual(['tcp 192.0.2.1']);
  });

  test('covers processes started by a process with its own environment', async () => {
    const inner = `require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(swallow)}], { env: {} })`;
    await run(process.execPath, ['-e', inner], { env: {} });
    expect(takeViolations()).toEqual(['tcp 192.0.2.1']);
  });

  test('covers worker threads with an empty environment', async () => {
    const url = new URL(`data:text/javascript,${encodeURIComponent(swallow)}`);
    const worker = new Worker(url, { env: {} });
    await new Promise((resolve) => worker.once('exit', resolve));
    expect(takeViolations()).toEqual(['tcp 192.0.2.1']);
  });

  test('covers worker threads', async () => {
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(swallow)}`));
    await new Promise((resolve) => worker.once('exit', resolve));
    expect(takeViolations()).toEqual(['tcp 192.0.2.1']);
  });

  test('leaves no proxy settings that could carry a request out', () => {
    expect(Object.keys(process.env).filter((name) => /(https?|all)_proxy$/i.test(name))).toEqual(
      [],
    );
  });

  test('fails a test whose code swallowed the error', async () => {
    // A second Vitest run with the same setup file, whose tests are meant to fail.
    const dir = await mkdtemp(join(tmpdir(), 'inky-guard-'));
    try {
      const setup = fileURLToPath(new URL('./setup/no-network.ts', import.meta.url));
      const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
      await writeFile(
        join(dir, 'vitest.config.mjs'),
        `export default { test: { globals: true, include: ['*.test.js'], setupFiles: [${JSON.stringify(setup)}] } };`,
      );
      await writeFile(
        join(dir, 'swallowed.test.js'),
        `
        import dgram from 'node:dgram';
        import http from 'node:http';
        import https from 'node:https';

        const get = (client, url) => new Promise((done) => client.get(url).on('error', done));
        test('fetch', () => fetch('http://192.0.2.1/').catch(() => {}));
        test('http', () => get(http, 'http://192.0.2.1/'));
        test('https', () => get(https, 'https://192.0.2.1/'));
        test('udp', () => {
          const socket = dgram.createSocket('udp4');
          try { socket.send('x', 53, '192.0.2.1'); } catch {}
          socket.close();
        });
        test('clean', () => {});
        `,
      );
      // After the last test, only the guard's afterAll is left to notice.
      await writeFile(
        join(dir, 'late.test.js'),
        `
        afterAll(() => fetch('http://192.0.2.1/').catch(() => {}));
        test('clean', () => {});
        `,
      );
      const report = join(dir, 'report.json');
      const args = [vitest, 'run', '--root', dir, '--reporter=json', `--outputFile=${report}`];

      await expect(run(process.execPath, args)).rejects.toMatchObject({ code: 1 });
      const files = JSON.parse(await readFile(report, 'utf8')).testResults;
      const file = (name: string) => files.find((f: { name: string }) => f.name.endsWith(name));
      expect(file('late.test.js').status).toBe('failed');
      expect(file('late.test.js').message).toContain('network attempt blocked in tests');
      const results = file('swallowed.test.js').assertionResults;
      expect(results.map((r: { title: string; status: string }) => [r.title, r.status])).toEqual([
        ['fetch', 'failed'],
        ['http', 'failed'],
        ['https', 'failed'],
        ['udp', 'failed'],
        ['clean', 'passed'],
      ]);
      for (const result of results.slice(0, 4)) {
        expect(result.failureMessages.join()).toContain('network attempt blocked in tests');
      }
    } finally {
      await rm(dir, { recursive: true });
    }
    expect(takeViolations()).toEqual([]);
  });
});
