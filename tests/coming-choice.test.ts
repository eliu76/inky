// Which events are due for a reminder (R62, R63.1 to R63.3).

import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import type { Attendee, CalEvent } from '../src/calendar/types.ts';
import { due, qualifying } from '../src/gate/blocks/calendar/coming.ts';

const ZONE = 'America/Los_Angeles';
const at = (time: string, date = '2026-12-28', offset = '-08:00') => `${date}T${time}:00${offset}`;

const event = (fields: Partial<CalEvent> = {}): CalEvent => ({
  id: 'one',
  etag: '1',
  status: 'confirmed',
  eventType: 'default',
  summary: 'Budget review',
  description: 'not for the message',
  location: 'Room 2',
  transparency: 'opaque',
  start: { dateTime: at('10:00') },
  end: { dateTime: at('11:00') },
  organizer: { self: true },
  ...fields,
});

const me = (responseStatus?: Attendee['responseStatus']): Attendee => ({
  email: 'user@example.com',
  self: true,
  responseStatus,
});
const sam: Attendee = { email: 'sam@example.com', responseStatus: 'accepted' };
const theirs = { email: 'sam@example.com' };

const listed = (fields: Partial<CalEvent>) => qualifying([event(fields)], ZONE).length === 1;

describe('which events can have a reminder', () => {
  test('keeps the hashed identifier, the start, the title and the place only', () => {
    expect(qualifying([event()], ZONE)).toEqual([
      {
        event: createHash('sha256').update('one').digest('hex'),
        start: Date.parse(at('10:00')),
        title: 'Budget review',
        place: 'Room 2',
      },
    ]);
  });

  test.each<[string, Partial<CalEvent>]>([
    ['marked free', { transparency: 'transparent' }],
    ['one occurrence of a repeating one', { recurringEventId: 'all' }],
    ['accepted', { organizer: theirs, attendees: [sam, me('accepted')] }],
    ['answered "maybe"', { organizer: theirs, attendees: [sam, me('tentative')] }],
    ['own, with guests who have not answered', { attendees: [{ email: 'sam@example.com' }] }],
    ['a start without an offset', { start: { dateTime: '2026-12-28T10:00:00', timeZone: ZONE } }],
  ])('counts: %s', (_, fields) => {
    expect(listed(fields)).toBe(true);
  });

  test.each<[string, Partial<CalEvent>]>([
    ['cancelled', { status: 'cancelled' }],
    ['all day', { start: { date: '2026-12-28' }, end: { date: '2026-12-29' } }],
    ['a place of work', { eventType: 'workingLocation' }],
    ['no start', { start: {} }],
    ['an unreadable start', { start: { dateTime: 'soon' } }],
    ['own but declined', { attendees: [me('declined')] }],
    ['unanswered', { organizer: theirs, attendees: [sam, me('needsAction')] }],
    ['no answer named', { organizer: theirs, attendees: [me()] }],
    ['the user not among the guests', { organizer: theirs, attendees: [sam] }],
    ['the user not among the guests shown', { organizer: theirs, attendeesOmitted: true }],
    ["someone else's without a guest", { organizer: theirs }],
    ['no organizer and no guest', { organizer: undefined }],
  ])('does not count: %s', (_, fields) => {
    expect(listed(fields)).toBe(false);
  });
});

describe('when it is due', () => {
  const coming = (...starts: string[]) =>
    qualifying(
      starts.map((dateTime, i) => event({ id: String(i), start: { dateTime } })),
      ZONE,
    );
  const isDue = (start: string, now: string, minutes = 30, since: string | number = 0) =>
    due(
      coming(start),
      new Date(now),
      minutes,
      ZONE,
      typeof since === 'string' ? Date.parse(since) : since,
    ).length === 1;

  test('from the start less the minutes until the start', () => {
    const start = at('10:00');
    const reminder = Date.parse(at('09:30'));
    expect(isDue(start, new Date(reminder - 1).toISOString())).toBe(false);
    expect(isDue(start, at('09:30'))).toBe(true);
    expect(isDue(start, new Date(Date.parse(start) - 1).toISOString())).toBe(true);
    expect(isDue(start, start)).toBe(false);
    expect(isDue(start, at('10:01'))).toBe(false);
  });

  test('never at night, and held until 07:00 for a later start', () => {
    expect(isDue(at('07:10'), at('06:40'))).toBe(false);
    expect(isDue(at('07:10'), at('06:59'))).toBe(false);
    expect(isDue(at('07:10'), at('07:00'))).toBe(true);
    expect(isDue(at('06:50'), at('06:30'))).toBe(false);
    expect(isDue(at('07:00'), at('07:00'))).toBe(false);
    expect(isDue(at('21:10'), at('20:59'), 30)).toBe(true);
    expect(isDue(at('21:10'), at('21:00'), 30)).toBe(false);
    // Due from 21:00 on: not sent earlier instead.
    expect(isDue(at('21:40'), at('20:59'), 30)).toBe(false);
    expect(isDue(at('21:40'), at('21:10'), 30)).toBe(false);
  });

  test('the night is that of the settings, not of the offset written', () => {
    // 07:30 in Berlin is 22:30 the evening before in Los Angeles.
    const start = at('07:30', '2026-12-29', '+01:00');
    expect(isDue(start, at('07:10', '2026-12-29', '+01:00'))).toBe(false);
  });

  // The clocks change at 02:00, at night, so what a change can move is where the night ends.
  test.each([
    ['spring forward', '2027-03-14', '-07:00'],
    ['fall back', '2027-11-07', '-08:00'],
  ])('07:00 and 21:00 are those of the day the clocks change: %s', (_, date, offset) => {
    const time = (clock: string) => at(clock, date, offset);
    expect(isDue(time('07:20'), time('06:59'))).toBe(false);
    expect(isDue(time('07:20'), time('07:00'))).toBe(true);
    expect(isDue(time('21:20'), time('20:59'))).toBe(true);
    expect(isDue(time('21:20'), time('21:00'))).toBe(false);
  });

  test('a time at or before the latest "start" is dropped', () => {
    const start = at('10:00');
    expect(isDue(start, at('09:45'), 30, at('09:29'))).toBe(true);
    expect(isDue(start, at('09:45'), 30, at('09:30'))).toBe(false);
    expect(isDue(start, at('09:45'), 30, at('09:40'))).toBe(false);
    // Also one that was held over the night.
    expect(isDue(at('07:10'), at('07:00'), 30, at('06:45'))).toBe(false);
  });

  test('nothing is due without the time of a "start"', () => {
    expect(due(coming(at('10:00')), new Date(at('09:45')), 30, ZONE, undefined)).toEqual([]);
  });

  test('all that are due, by start', () => {
    const all = coming(at('10:20'), at('10:00'), at('12:00'));
    const found = due(all, new Date(at('09:55')), 30, ZONE, 0);
    expect(found.map((one) => one.start)).toEqual(
      [at('10:00'), at('10:20')].map((t) => Date.parse(t)),
    );
  });
});
