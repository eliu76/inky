// What every calendar connection does (R12.2): the same tests for the fake calendar, and for both
// Google connections talking to loopback imitations backed by the fake calendar.

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeClock } from '../fakes/clock.ts';
import { FAKE_CREDENTIALS, FakeGoogleApi } from '../fakes/google-api.ts';
import { asToolEvent, FakeGoogleMcp } from '../fakes/google-mcp.ts';
import { GoogleCalendarMcp } from '../src/calendar/google-mcp.ts';
import { GoogleCalendar } from '../src/calendar/google.ts';
import type { CalEvent, CalendarConnection, NewEvent } from '../src/calendar/types.ts';

type Subject = {
  connection: CalendarConnection;
  /** Holds the events, and records what reached the calendar. */
  calendar: FakeCalendar;
  /** How often `beforeRequest()` was called, token refreshes apart. */
  allowed(): number;
  stop(): void;
  /** Requests that reach the calendar once access has expired: none if the token is refused. */
  reachesWhenExpired: 0 | 1;
  close(): Promise<void>;
};

/** Where the Google tools differ: no versions, and Google names a new event. */
type Traits = {
  /** A version that is out of date, or an ID that is taken, is refused. */
  versions: boolean;
  /** The ID a new event gets, if `newEvent()` is it. */
  newId: string;
  /** A stored event as the connection gives it. */
  asSeen(event: CalEvent): CalEvent;
};

const AS_STORED: Traits = { versions: true, newId: 'abc123', asSeen: (event) => event };

const SETUPS: [string, () => Promise<Subject>, Traits][] = [
  [
    'the fake calendar',
    async () => {
      let allowed = 0;
      let stopped = false;
      const calendar = new FakeCalendar({
        pageSize: 2,
        beforeRequest: () => {
          if (stopped) throw new Error('stopped');
          allowed++;
        },
      });
      return {
        connection: calendar,
        calendar,
        allowed: () => allowed,
        stop: () => (stopped = true),
        reachesWhenExpired: 1,
        close: async () => {},
      };
    },
    AS_STORED,
  ],
  [
    'the Google connection',
    async () => {
      let allowed = 0;
      let stopped = false;
      const calendar = new FakeCalendar({ pageSize: 2 });
      const api = await FakeGoogleApi.start(calendar);
      const connection = new GoogleCalendar({
        calendarId: calendar.calendarId,
        credentials: FAKE_CREDENTIALS,
        beforeRequest: (kind) => {
          if (stopped) throw new Error('stopped');
          if (kind !== 'token_refresh') allowed++;
        },
        clock: new FakeClock(),
        baseUrl: api.baseUrl,
        tokenUrl: api.tokenUrl,
      });
      return {
        connection,
        calendar,
        allowed: () => allowed,
        stop: () => (stopped = true),
        reachesWhenExpired: 0,
        close: () => api.close(),
      };
    },
    AS_STORED,
  ],
  [
    "the connection to Google's tools",
    async () => {
      let allowed = 0;
      let stopped = false;
      const calendar = new FakeCalendar({ pageSize: 2 });
      const fake = await FakeGoogleMcp.start(calendar);
      const connection = new GoogleCalendarMcp({
        calendarId: calendar.calendarId,
        credentials: FAKE_CREDENTIALS,
        beforeRequest: (kind) => {
          if (stopped) throw new Error('stopped');
          if (kind !== 'token_refresh') allowed++;
        },
        clock: new FakeClock(),
        timeZone: calendar.timeZone,
        url: fake.url,
        tokenUrl: fake.tokenUrl,
      });
      return {
        connection,
        calendar,
        allowed: () => allowed,
        stop: () => (stopped = true),
        reachesWhenExpired: 0,
        close: () => fake.close(),
      };
    },
    {
      versions: false,
      newId: 'mcp00001',
      asSeen: (event) => ({
        ...event,
        etag: (asToolEvent(event) as { updated: string }).updated,
      }),
    },
  ],
];

const ZONE = 'America/Los_Angeles';
const at = (time: string, day = '03') => `2026-03-${day}T${time}:00-08:00`;
const week = { timeMin: at('00:00', '02'), timeMax: at('00:00', '09') };
const newEvent = (extra: Partial<NewEvent> = {}): NewEvent => ({
  id: 'abc123',
  summary: 'Planning',
  description: '',
  location: '',
  transparency: 'opaque',
  start: { dateTime: at('10:00'), timeZone: ZONE },
  end: { dateTime: at('10:30'), timeZone: ZONE },
  ...extra,
});
const later = { start: at('11:00', '04'), end: at('11:30', '04'), timeZone: ZONE };
const kind = (value: string) => expect.objectContaining({ name: 'CalendarError', kind: value });

describe.each(SETUPS)('the calendar contract: %s', (_, setup, traits) => {
  let subject: Subject;
  let connection: CalendarConnection;
  let calendar: FakeCalendar;

  beforeEach(async () => {
    subject = await setup();
    ({ connection, calendar } = subject);
  });
  afterEach(() => subject.close());

  /** Each call is one request at the calendar, allowed once. */
  async function one<T>(call: () => Promise<T>): Promise<T> {
    const [sent, allowed] = [calendar.requests.length, subject.allowed()];
    try {
      return await call();
    } finally {
      expect(calendar.requests.length - sent).toBe(1);
      expect(subject.allowed() - allowed).toBe(1);
    }
  }

  test('is made for one calendar', () => {
    expect(connection.calendarId).toBe('primary');
  });

  test('creates, lists, reads, moves and cancels', async () => {
    const guests = { attendees: [{ email: 'sam@example.com' }], visibility: 'private' as const };
    const created = await one(() =>
      connection.insertEvent(newEvent(guests), { sendUpdates: 'all' }),
    );
    const stored = () => traits.asSeen(calendar.events()[0]!);
    expect(created).toEqual(stored());
    expect(created).toMatchObject({
      id: traits.newId,
      visibility: 'private',
      organizer: { self: true },
      attendees: [{ email: 'sam@example.com', responseStatus: 'needsAction' }],
    });
    expect((await one(() => connection.listEvents(week))).events).toEqual([created]);
    expect(await one(() => connection.getEvent(created.id))).toEqual(created);

    const options = { ifMatch: created.etag, sendUpdates: 'all' as const };
    const moved = await one(() => connection.patchEventTime(created.id, later, options));
    expect(moved).toEqual(stored());
    expect(moved.start).toEqual({ dateTime: later.start, timeZone: ZONE });
    expect(moved.etag).not.toBe(created.etag);

    await one(() =>
      connection.deleteEvent(created.id, { ifMatch: moved.etag, sendUpdates: 'all' }),
    );
    expect((await one(() => connection.listEvents(week))).events).toEqual([]);
    expect((await one(() => connection.getEvent(created.id)))?.status).toBe('cancelled');
    expect(calendar.invites.map((invite) => invite.kind)).toEqual([
      'invite',
      'update',
      'cancellation',
    ]);
  });

  test('sends no message to guests with sendUpdates "none"', async () => {
    const guests = { attendees: [{ email: 'sam@example.com' }] };
    await connection.insertEvent(newEvent(guests), { sendUpdates: 'none' });
    expect(calendar.invites).toEqual([]);
  });

  test('gives events in pages', async () => {
    for (const id of ['aaaaa', 'bbbbb', 'ccccc']) calendar.seed({ ...newEvent(), id });
    const first = await one(() => connection.listEvents(week));
    expect(first.events.map((event) => event.id)).toEqual(['aaaaa', 'bbbbb']);
    const second = await one(() =>
      connection.listEvents({ ...week, pageToken: first.nextPageToken }),
    );
    expect(second.events.map((event) => event.id)).toEqual(['ccccc']);
    expect(second.nextPageToken).toBeUndefined();
  });

  if (traits.versions) {
    test('knows no event that was never there', async () => {
      expect(await one(() => connection.getEvent('nothing'))).toBeNull();
      const options = { ifMatch: '"1"', sendUpdates: 'none' as const };
      await expect(one(() => connection.patchEventTime('nothing', later, options))).rejects.toEqual(
        kind('not_found'),
      );
    });

    test('refuses a second event with one ID, also after the first was deleted', async () => {
      const created = await connection.insertEvent(newEvent(), { sendUpdates: 'none' });
      await connection.deleteEvent('abc123', { ifMatch: created.etag, sendUpdates: 'none' });
      await expect(
        one(() => connection.insertEvent(newEvent(), { sendUpdates: 'none' })),
      ).rejects.toEqual(kind('duplicate'));
    });

    test('changes nothing with an outdated version', async () => {
      const created = await connection.insertEvent(newEvent(), { sendUpdates: 'none' });
      calendar.externalEdit('abc123', { summary: 'Changed' });
      const options = { ifMatch: created.etag, sendUpdates: 'none' as const };
      await expect(one(() => connection.patchEventTime('abc123', later, options))).rejects.toEqual(
        kind('conflict'),
      );
      await expect(one(() => connection.deleteEvent('abc123', options))).rejects.toEqual(
        kind('conflict'),
      );
      expect(calendar.events()[0]).toMatchObject({ summary: 'Changed', status: 'confirmed' });
    });
  } else {
    test('does not say that an event is not there, since no error is known to mean that', async () => {
      await expect(one(() => connection.getEvent('nothing'))).rejects.toEqual(kind('unreachable'));
      const options = { ifMatch: '"1"', sendUpdates: 'none' as const };
      await expect(one(() => connection.patchEventTime('nothing', later, options))).rejects.toEqual(
        kind('unknown_result'),
      );
    });
  }

  test('says that access has expired, and changes nothing', async () => {
    calendar.authExpired = true;
    const times = subject.reachesWhenExpired;
    for (const call of [
      () => connection.listEvents(week),
      () => connection.insertEvent(newEvent(), { sendUpdates: 'none' }),
    ]) {
      const [sent, allowed] = [calendar.requests.length, subject.allowed()];
      await expect(call()).rejects.toEqual(kind('auth_expired'));
      expect(calendar.requests.length - sent).toBe(times);
      expect(subject.allowed() - allowed).toBe(times);
    }
    expect(calendar.events()).toEqual([]);
  });

  test('says that the result of a write is unknown when its reply is lost', async () => {
    calendar.lostReply();
    await expect(
      one(() => connection.insertEvent(newEvent(), { sendUpdates: 'none' })),
    ).rejects.toEqual(kind('unknown_result'));
    expect(calendar.events()).toHaveLength(1);
  });

  test('sends nothing when beforeRequest throws', async () => {
    const created = await connection.insertEvent(newEvent(), { sendUpdates: 'none' });
    subject.stop();
    const options = { ifMatch: created.etag, sendUpdates: 'none' as const };
    for (const call of [
      () => connection.listEvents(week),
      () => connection.getEvent(created.id),
      () => connection.insertEvent(newEvent({ id: 'def456' }), { sendUpdates: 'none' }),
      () => connection.patchEventTime(created.id, later, options),
      () => connection.deleteEvent(created.id, options),
    ]) {
      await expect(call()).rejects.toThrow('stopped');
    }
    expect(calendar.requests).toHaveLength(1);
  });
});
