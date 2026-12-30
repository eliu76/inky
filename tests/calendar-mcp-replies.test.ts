// What the calendar connection to Google's tools makes of their replies. All of them are made up.

import { describe, expect, test } from 'vitest';
import { answerWith, toolError, toolOutput } from '../fakes/google-mcp.ts';
import type { GoogleCalendarMcp } from '../src/calendar/google-mcp.ts';
import { interval, isBusy, isSolo } from '../src/gate/blocks/calendar/event.ts';
import {
  answer,
  connect,
  END,
  env,
  failure,
  move,
  newEvent,
  none,
  read,
  right,
  setUp,
  START,
  week,
  ZONE,
} from './support/calendar-mcp.ts';

setUp();

describe('a reply about an event', () => {
  test('is read into the fields the gate knows', async () => {
    const found = await read({ recurringEventId: 'series', recurrence: ['RRULE:FREQ=DAILY'] });
    expect(found).toEqual({
      id: 'abc123',
      etag: right.updated,
      status: 'confirmed',
      eventType: 'default',
      summary: '',
      description: '',
      location: '',
      transparency: 'opaque',
      organizer: { self: true },
      start: { dateTime: START },
      end: { dateTime: END },
      recurringEventId: 'series',
      recurrence: ['RRULE:FREQ=DAILY'],
    });
    expect(isSolo(found)).toBe(true);
  });

  test.each([
    ['OUT_OF_OFFICE', 'outOfOffice'],
    ['FROM_GMAIL', 'fromGmail'],
    ['SOMETHING_NEW', 'SOMETHING_NEW'],
    ['constructor', 'constructor'],
  ])('of type %s is %s', async (eventType, expected) => {
    expect((await read({ eventType })).eventType).toBe(expected);
  });

  test('without a time of change has no version', async () => {
    expect((await read({ updated: undefined })).etag).toBe('');
  });

  test.each<[string, object]>([
    ['no organizer', { organizer: undefined }],
    ['an organizer not said to be the user', { organizer: { email: 'owner@example.com' } }],
    ['a guest without an address', { attendees: [{}] }],
    ['a guest who brings others', { attendees: [{ self: true, additionalGuests: 1 }] }],
    ['guests left out', { attendeesOmitted: true }],
  ])('with %s is not solo', async (_, output) => {
    expect(isSolo(await read(output))).toBe(false);
  });

  test('is free only if Google says so and nothing says otherwise', async () => {
    expect(isBusy(await read({ availability: 'AVAILABILITY_FREE' }))).toBe(false);
    const both = { availability: 'AVAILABILITY_FREE', transparency: 'transparent' };
    expect(isBusy(await read(both))).toBe(false);
  });

  test.each<[string, object]>([
    ['nothing about it', { availability: undefined }],
    ['only the old field', { availability: undefined, transparency: 'transparent' }],
    ['the two at odds', { availability: 'AVAILABILITY_FREE', transparency: 'opaque' }],
    ['the unspecified value', { availability: 'AVAILABILITY_UNSPECIFIED' }],
    ['an unknown value', { availability: 'FREE' }],
  ])('with %s is busy', async (_, output) => {
    expect(isBusy(await read(output))).toBe(true);
  });

  test('with a start without offset takes all time before its end', async () => {
    const start = { dateTime: '2026-03-03T10:00:00', timeZone: ZONE };
    expect(interval(await read({ start }), ZONE).from).toBe(-Infinity);
  });

  test.each<[string, object]>([
    ['no start', { start: undefined }],
    ['no end', { end: undefined }],
    ['an end before its start', { end: { dateTime: '2026-03-03T09:00:00-08:00' } }],
    ['a time without offset', { start: { dateTime: '2026-03-03T10:00:00', timeZone: ZONE } }],
  ])('with %s takes a time that cannot be read', async (_, output) => {
    expect(interval(await read(output), ZONE).unreadable).toBe(true);
  });

  test('with an end that is its start takes no time', async () => {
    const found = interval(await read({ end: { dateTime: START } }), ZONE);
    expect(found).toMatchObject({ unreadable: false, to: found.from });
  });

  test.each<[string, unknown]>([
    ['another event', { ...right, id: 'other' }],
    ['no ID', { ...right, id: undefined }],
    ['an unknown status', { ...right, status: 'made-up' }],
    ['a null field', { ...right, organizer: null }],
    ['a guest that is no object', { ...right, attendees: ['made-up'] }],
    ['an unknown answer of a guest', { ...right, attendees: [{ responseStatus: 'made-up' }] }],
  ])('with %s is no answer', async (_, output) => {
    answer(output);
    expect(await failure(connect().getEvent('abc123'))).toBe('unreachable');
  });

  test.each([undefined, 'NOT_FOUND', 'UserDeniedAction'])(
    'that fails with %s is never "no such event"',
    async (reason) => {
      env.fake.next(answerWith(toolError(reason)));
      const expected = reason === 'UserDeniedAction' ? 'turned_down' : 'unreachable';
      expect(await failure(connect().getEvent('abc123'))).toBe(expected);
    },
  );
});

describe('a reply to a list', () => {
  test.each<[string, object]>([
    ['nothing', {}],
    ['no events and an empty zone', { events: [], timeZone: '' }],
    ['other fields only', { items: [], kind: 'calendar#events' }],
    ['more events than were asked for', { timeZone: ZONE, events: Array(251).fill(right) }],
    ['one bad event', { timeZone: ZONE, events: [right, {}] }],
    ['events that are no list', { timeZone: ZONE, events: {} }],
    ['an empty page token', { timeZone: ZONE, nextPageToken: '' }],
    ['a huge page token', { timeZone: ZONE, nextPageToken: 'x'.repeat(8193) }],
  ])('of %s is not an empty calendar', async (_, output) => {
    answer(output);
    expect(await failure(connect().listEvents(week))).toBe('unreachable');
  });

  test('gives its events', async () => {
    answer({ events: [right] });
    expect((await connect().listEvents(week)).events).toMatchObject([{ id: 'abc123' }]);
  });
});

describe('a reply to a write', () => {
  const writes = {
    create: (c: GoogleCalendarMcp) => c.insertEvent(newEvent, none),
    move: (c: GoogleCalendarMcp) => c.patchEventTime('abc123', move, none),
  };

  test.each<[string, object]>([
    ['no ID', { ...right, id: undefined }],
    ['an empty ID', { ...right, id: '' }],
    ['a cancelled event', { ...right, status: 'cancelled' }],
    ['another start', { ...right, start: { dateTime: '2026-03-03T10:15:00-08:00' } }],
    ['another end', { ...right, end: { dateTime: '2026-03-03T11:00:00-08:00' } }],
    ['no times', { id: 'abc123' }],
    ['times without offset', { ...right, start: { dateTime: '2026-03-03T10:00:00' } }],
    ['a null field', { ...right, summary: null }],
  ])('of %s leaves the result unknown', async (_, output) => {
    for (const write of Object.values(writes)) {
      answer(output);
      expect(await failure(write(connect()))).toBe('unknown_result');
    }
    expect(env.fake.requests).toHaveLength(2);
  });

  test('takes the same instants written another way, and the ID Google gives', async () => {
    const utc = { start: { dateTime: '2026-03-03T18:00:00Z' }, end: { dateTime: END } };
    answer({ ...right, ...utc, id: 'given' });
    expect(await writes.create(connect())).toMatchObject({ id: 'given' });
  });

  test.each([{}, { status: 'cancelled' }])('to a cancel may say %o', async (status) => {
    answer({ id: 'abc123', ...status });
    await connect().deleteEvent('abc123', none);
  });

  test('to a move that names another event leaves the result unknown', async () => {
    answer({ ...right, id: 'other' });
    expect(await failure(writes.move(connect()))).toBe('unknown_result');
  });

  test.each<[string, object]>([
    ['nothing', {}],
    ['another event', { id: 'other' }],
    ['an event that is still there', { id: 'abc123', status: 'confirmed' }],
    ['a tentative event', { id: 'abc123', status: 'tentative' }],
    ['a null status', { id: 'abc123', status: null }],
  ])('to a cancel that holds %s leaves the result unknown', async (_, output) => {
    answer(output);
    expect(await failure(connect().deleteEvent('abc123', none))).toBe('unknown_result');
  });
});
