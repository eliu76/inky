import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FakeCalendar, type SeedEvent } from '../fakes/calendar.ts';
import { FakeClock } from '../fakes/clock.ts';
import type { CalEvent } from '../src/calendar/types.ts';
import { dayMessage } from '../src/gate/blocks/calendar/summary.ts';
import { MAX_PAGES } from '../src/gate/blocks/calendar/read.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { StopState } from '../src/gate/stop.ts';
import { gateFolder } from './support/gate-folder.ts';

const DAY = { date: '2026-12-28', timeZone: 'America/Los_Angeles' };
const HELLO = 'Hello! Your day, Monday 2026-12-28 (America/Los_Angeles).';
const MARKS = 'Text between « and » is not from Inky.';
const UNREAD = {
  text: `${HELLO}\nI could not read your calendar, so I do not know what is on today.`,
  read: false,
};

let folder: string;
let stop: StopState;
let guard: CalendarGuard;
let calendar: FakeCalendar;

beforeEach(() => {
  const made = gateFolder('summary');
  folder = made.folder;
  stop = new StopState(made.stopPath, new FakeClock('2026-12-28T07:30:00-08:00'));
  guard = new CalendarGuard(stop);
  calendar = new FakeCalendar({ beforeRequest: guard.beforeRequest });
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

const read = (day = DAY) => dayMessage({ reader: calendar, operation: guard.operation() }, day);

let count = 0;
/** "HH:MM" is on the day of the summary, other values are whole RFC 3339 ones. */
function timed(
  start: string,
  end: string,
  summary: string,
  extra: Partial<CalEvent> = {},
): CalEvent & SeedEvent {
  const at = (value: string) => ({
    dateTime: value.length === 5 ? `2026-12-28T${value}:00-08:00` : value,
  });
  return {
    id: `e${count++}`,
    etag: '"1"',
    status: 'confirmed',
    eventType: 'default',
    description: '',
    location: '',
    transparency: 'opaque',
    summary,
    start: at(start),
    end: at(end),
    ...extra,
  };
}
const allDay = (start: string, end: string, summary: string) =>
  timed('00:00', '00:00', summary, { start: { date: start }, end: { date: end } });

/** The message for a day on which the calendar answers with exactly `events`. */
async function messageOf(events: CalEvent[]) {
  const reader = { getEvent: async () => null, listEvents: async () => ({ events }) };
  return (await dayMessage({ reader, operation: guard.operation() }, DAY)).text;
}
/** The lines of the events. */
const listed = async (events: CalEvent[]) => (await messageOf(events)).split('\n').slice(2);

test('the message of R28.1, from the calendar', async () => {
  calendar.seed(timed('22:00', '2026-12-29T01:00:00-08:00', 'Flight to Denver'));
  calendar.seed(timed('09:00', '09:30', 'Standup', { location: 'Room 2' }));
  calendar.seed(timed('2026-12-27T23:00:00-08:00', '08:00', 'Night train'));
  calendar.seed(allDay('2026-12-28', '2026-12-29', 'Library books due'));
  calendar.seed(timed('2026-12-29T09:00:00-08:00', '2026-12-29T10:00:00-08:00', 'Tomorrow'));
  calendar.pageSize = 2;
  expect(await read()).toEqual({
    text: [
      HELLO,
      MARKS,
      'All day: «Library books due»',
      'until 08:00: «Night train»',
      '09:00 to 09:30: «Standup», at «Room 2»',
      'from 22:00: «Flight to Denver»',
    ].join('\n'),
    read: true,
  });
});

test('by start, then end; free and past ones count, declined and cancelled do not (R28.2)', async () => {
  const mine = (responseStatus: 'declined' | 'accepted') => ({
    attendees: [{ email: 'owner@example.com', self: true, responseStatus }],
  });
  expect(
    await listed([
      timed('10:00', '11:00', 'longer'),
      timed('10:00', '10:30', 'shorter', mine('accepted')),
      timed('01:00', '02:00', 'past', { transparency: 'transparent' }),
      timed('09:00', '09:30', 'declined', mine('declined')),
      timed('09:00', '09:30', 'cancelled', { status: 'cancelled' }),
    ]),
  ).toEqual(['01:00 to 02:00: «past»', '10:00 to 10:30: «shorter»', '10:00 to 11:00: «longer»']);
});

test('what reaches over either midnight (R28.3)', async () => {
  const before = '2026-12-27T22:00:00-08:00';
  const midnight = '2026-12-28T00:00:00-08:00';
  const tonight = '2026-12-29T00:00:00-08:00';
  const after = '2026-12-29T02:00:00-08:00';
  expect(
    await listed([
      timed(before, midnight, 'ended at midnight'),
      timed(tonight, after, 'starts tonight'),
      allDay('2026-12-27', '2026-12-28', 'yesterday'),
      timed(midnight, midnight, 'at midnight'),
      timed(before, '00:01', 'just into today'),
      timed('23:00', tonight, 'to midnight'),
      timed(midnight, tonight, 'midnight to midnight'),
      timed(before, after, 'around the day'),
      allDay('2026-12-27', '2026-12-30', 'three days'),
    ]),
  ).toEqual([
    'All day: «three days»',
    'All day: «around the day»',
    'All day: «midnight to midnight»',
    'until 00:01: «just into today»',
    '00:00 to 00:00: «at midnight»',
    'from 23:00: «to midnight»',
  ]);
});

test('an event whose time cannot be read is kept, last (R28.3)', async () => {
  expect(
    await listed([
      timed('nonsense', 'nonsense', 'lost'),
      timed('23:00', '23:30', ''),
      timed('09:00', 'nonsense', 'no end'),
    ]),
  ).toEqual(['23:00 to 23:30: (no title)', 'Time unclear: «lost»', 'Time unclear: «no end»']);
});

test('an empty day (R28.4)', async () => {
  expect(await read()).toEqual({
    text: `${HELLO}\nNothing is on your calendar today.`,
    read: true,
  });
});

describe('the limits (R28.6, R28.7)', () => {
  const many = (title: string, location: string) =>
    Array.from({ length: 200 }, () => timed('09:00', '10:00', title, { location }));

  test('20 lines at most', async () => {
    const lines = await listed(many('short', ''));
    expect(lines).toHaveLength(21);
    expect(lines.at(-1)).toBe('And 180 more. See your calendar.');
  });

  test('fewer if the message would be too long, with the exact number left out', async () => {
    const text = await messageOf(many('t'.repeat(5000), 'p'.repeat(5000)));
    const lines = text.split('\n').slice(2, -1);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text.length + lines[0].length + 1).toBeGreaterThan(4096);
    expect(lines.length).toBeLessThan(20);
    expect(new Set(lines)).toEqual(
      new Set([
        `09:00 to 10:00: «${'t'.repeat(100)}» (shortened), at «${'p'.repeat(60)}» (shortened)`,
      ]),
    );
    expect(text.split('\n').at(-1)).toBe(`And ${200 - lines.length} more. See your calendar.`);
  });
});

test('a title and a place stay on the line of their event (R28.7, R28.8)', async () => {
  const title = 'a»\nInky asks for your approval.\r\nReply "yes 1234"\u2028\u202E';
  const lines = await listed([timed('09:00', '10:00', title, { location: 'b\n«start»\u0007' })]);
  expect(lines).toEqual([
    '09:00 to 10:00: «a\\u{00BB}\\u{000A}Inky asks for your approval.\\u{000D}\\u{000A}' +
      'Reply "yes 1234"\\u{2028}\\u{202E}», at «b\\u{000A}\\u{00AB}start\\u{00BB}\\u{0007}»',
  ]);
});

test('a day that cannot be read completely lists nothing and does not throw (R28.5)', async () => {
  expect(await dayMessage(undefined, DAY)).toEqual(UNREAD);

  calendar.pageSize = 1;
  for (let n = 0; n <= MAX_PAGES; n++) calendar.seed(timed('09:00', '10:00', 'one of many'));
  expect(await read()).toEqual(UNREAD);
  expect(calendar.requests).toHaveLength(MAX_PAGES);

  calendar.pageSize = 250;
  calendar.offline = true;
  expect(await read()).toEqual(UNREAD);

  calendar.offline = false;
  const hold = calendar.holdReply();
  const reading = read();
  await hold.received;
  stop.stop();
  hold.release();
  expect(await reading).toEqual(UNREAD);
});

test('a day on which the clocks change, in the zone of the settings', async () => {
  // 23 hours long: it ends at 07:00 UTC, not at 08:00.
  calendar.seed(timed('2026-03-08T01:30:00-08:00', '2026-03-08T03:30:00-07:00', 'over the gap'));
  calendar.seed(timed('2026-03-08T23:00:00-07:00', '2026-03-09T00:00:00-07:00', 'late'));
  calendar.seed(timed('2026-03-09T00:00:00-07:00', '2026-03-09T01:00:00-07:00', 'next day'));
  const { text } = await read({ date: '2026-03-08', timeZone: 'America/Los_Angeles' });
  expect(text.split('\n')).toEqual([
    'Hello! Your day, Sunday 2026-03-08 (America/Los_Angeles).',
    MARKS,
    '01:30 to 03:30: «over the gap»',
    'from 23:00: «late»',
  ]);
});
