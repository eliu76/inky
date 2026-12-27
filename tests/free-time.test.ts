import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeClock } from '../fakes/clock.ts';
import type { CalEvent } from '../src/calendar/types.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { Gate } from '../src/gate/gate.ts';
import { ActionLog } from '../src/gate/log.ts';
import { StopState } from '../src/gate/stop.ts';

const example = readFileSync(
  new URL('../config.example/settings.example.yaml', import.meta.url),
  'utf8',
).replace('provider: none', 'provider: google');
const shipped = readFileSync(new URL('../policy.yaml', import.meta.url), 'utf8');
const NOTE = "Guests' availability was not checked.";
const NONE = `No free time was found. ${NOTE}`;
const UNREADABLE = 'An event with unreadable times was counted as busy.';

let folder: string;
let settingsPath: string;
let clock: FakeClock;
let calendar: FakeCalendar;
let gate: Gate;

/** `now` is a Monday morning unless a test says otherwise. */
function boot(now = '2026-03-02T10:00:00-08:00', timeZone?: string): void {
  clock = new FakeClock(now);
  const stopPath = join(folder, 'stop.json');
  writeFileSync(stopPath, '{"stopped":false,"since":"2026-03-02T18:00:00.000Z"}\n');
  const guard = new CalendarGuard(new StopState(stopPath, clock));
  calendar = new FakeCalendar({ beforeRequest: guard.beforeRequest, timeZone });
  gate = new Gate({
    clock,
    guard,
    calendar,
    undoPath: join(folder, 'undo.json'),
    log: new ActionLog(join(folder, 'actions.jsonl'), clock),
    config: { policyPath: join(folder, 'policy.yaml'), settingsPath },
    execute: () => Promise.reject(new Error('a read runs no approved action')),
  });
}

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-free-')));
  settingsPath = join(folder, 'settings.yaml');
  writeFileSync(join(folder, 'policy.yaml'), shipped);
  writeFileSync(settingsPath, example);
  writeFileSync(join(folder, 'id'), '11111111-1111-4111-8111-111111111111\n');
  boot();
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

type Found = { slots: { start: string; end: string }[]; from: string; to: string; note?: string };

async function find(range: object, durationMinutes = 30): Promise<Found> {
  const response = await gate.handle(
    'find_free_time',
    { durationMinutes, range },
    { conversation: 'c' },
  );
  if (response.status !== 'ok') throw new Error(JSON.stringify(response));
  return { ...(response.result as Found), note: response.note };
}

const onDates = (from: string, to = from) => ({ type: 'dates', from, to });
/** As "MM-DD HH:MM-HH:MM", to keep the tables readable. */
const short = ({ slots }: Found) =>
  slots.map((s) => `${s.start.slice(5, 10)} ${s.start.slice(11, 16)}-${s.end.slice(11, 16)}`);
const MONDAY = onDates('2026-03-09');
const monday = async (minutes?: number) => short(await find(MONDAY, minutes));

let count = 0;
/** Times are "HH:MM" on Monday 9 March, or whole RFC 3339 values. */
function event(start: string, end: string, extra: Partial<CalEvent> = {}) {
  const at = (value: string) => (value.length === 5 ? `2026-03-09T${value}:00-07:00` : value);
  calendar.seed({
    id: `event${count++}`,
    start: { dateTime: at(start) },
    end: { dateTime: at(end) },
    ...extra,
  });
}
const allDay = (start: string, end: string, extra: Partial<CalEvent> = {}) =>
  calendar.seed({ id: `day${count++}`, start: { date: start }, end: { date: end }, ...extra });

describe('slots (R7.1)', () => {
  test('a whole working day, with its note', async () => {
    const found = await find(MONDAY);
    expect(found.slots).toEqual([
      { start: '2026-03-09T09:00:00-07:00', end: '2026-03-09T17:00:00-07:00' },
    ]);
    expect(found.note).toBe(NOTE);
  });

  test.each<[string, [string, string][], string[]]>([
    ['between events', [['10:00', '11:00']], ['09:00-10:00', '11:00-17:00']],
    [
      'overlapping and contained events',
      [
        ['11:00', '12:00'],
        ['10:00', '11:30'],
        ['10:30', '10:45'],
      ],
      ['09:00-10:00', '12:00-17:00'],
    ],
    [
      'touching events',
      [
        ['10:00', '11:00'],
        ['11:00', '12:00'],
      ],
      ['09:00-10:00', '12:00-17:00'],
    ],
    ['an event of no length', [['12:00', '12:00']], ['09:00-17:00']],
    [
      'events outside working hours',
      [
        ['07:00', '09:00'],
        ['17:00', '19:00'],
      ],
      ['09:00-17:00'],
    ],
    [
      'events that start before or end after them',
      [
        ['07:00', '09:30'],
        ['16:30', '19:00'],
      ],
      ['09:30-16:30'],
    ],
    [
      'gaps too short',
      [
        ['09:29', '12:00'],
        ['12:29', '16:31'],
      ],
      [],
    ],
    [
      'gaps just long enough',
      [
        ['09:30', '12:00'],
        ['12:30', '16:30'],
      ],
      ['09:00-09:30', '12:00-12:30', '16:30-17:00'],
    ],
    [
      'another time zone',
      [['2026-03-09T18:00:00Z', '2026-03-09T19:00:00+00:00']],
      ['09:00-11:00', '12:00-17:00'],
    ],
    ['an event over several days', [['2026-03-06T12:00:00-08:00', '10:00']], ['10:00-17:00']],
    ['an inverted event', [['11:00', '10:00']], ['09:00-10:00', '11:00-17:00']],
  ])('%s', async (_, busy, free) => {
    for (const [start, end] of busy) {
      event(start, end);
    }
    expect(await monday()).toEqual(free.map((slot) => `03-09 ${slot}`));
  });

  test('has at least the asked length', async () => {
    event('10:00', '16:00');
    expect(await monday(60)).toEqual(['03-09 09:00-10:00', '03-09 16:00-17:00']);
    expect(await monday(61)).toEqual([]);
  });

  test('never crosses midnight', async () => {
    writeFileSync(
      settingsPath,
      example.replace("start: '09:00', end: '17:00'", "start: '00:00', end: '23:59'"),
    );
    expect(short(await find(onDates('2026-03-09', '2026-03-10')))).toEqual([
      '03-09 00:00-23:59',
      '03-10 00:00-23:59',
    ]);
  });
});

describe('what blocks (R7.5)', () => {
  const me = (responseStatus: 'declined' | 'tentative' | 'needsAction') => ({
    organizer: { email: 'lee@example.com' },
    attendees: [{ email: 'owner@example.com', self: true, responseStatus }],
  });

  test.each<[string, Partial<CalEvent>]>([
    ['a free event', { transparency: 'transparent' }],
    ['a declined invitation', me('declined')],
    ['a cancelled event', { status: 'cancelled' }],
  ])('%s does not', async (_, extra) => {
    event('10:00', '11:00', extra);
    expect(await monday()).toEqual(['03-09 09:00-17:00']);
  });

  test.each<[string, Partial<CalEvent>]>([
    ['a tentative event', { status: 'tentative' }],
    ['a tentative answer', me('tentative')],
    ['an unanswered invitation', me('needsAction')],
    [
      'a guest who declined',
      { attendees: [{ email: 'lee@example.com', responseStatus: 'declined' }] },
    ],
    ['an instance of a recurring event', { recurringEventId: 'series' }],
  ])('%s does', async (_, extra) => {
    event('10:00', '11:00', extra);
    expect(await monday()).toEqual(['03-09 09:00-10:00', '03-09 11:00-17:00']);
  });

  test('a busy all-day event blocks its dates, and only those', async () => {
    allDay('2026-03-10', '2026-03-12');
    expect(short(await find(onDates('2026-03-09', '2026-03-12')))).toEqual([
      '03-09 09:00-17:00',
      '03-12 09:00-17:00',
    ]);
  });

  test('a free all-day event does not', async () => {
    allDay('2026-03-09', '2026-03-10', { transparency: 'transparent' });
    expect(await monday()).toEqual(['03-09 09:00-17:00']);
  });

  test.each(['Pacific/Kiritimati', 'Pacific/Pago_Pago'])(
    "an all-day event is that day in the user's zone, not in the calendar's (%s)",
    async (zone) => {
      boot(undefined, zone);
      allDay('2026-03-10', '2026-03-11');
      expect(short(await find(onDates('2026-03-09', '2026-03-11')))).toEqual([
        '03-09 09:00-17:00',
        '03-11 09:00-17:00',
      ]);
      // By itself too: ahead in the calendar's zone, it ends before working hours begin there.
      expect(await find(onDates('2026-03-10'))).toMatchObject({ slots: [], note: NONE });
    },
  );
});

describe('events without readable times count as busy', () => {
  /** The fake selects events by time, so these are handed over directly. */
  function give(start: object, end: object): void {
    const stored = calendar.seed({
      id: 'odd',
      start: { date: '2026-03-09' },
      end: { date: '2026-03-10' },
    });
    calendar.listEvents = async () => ({ events: [{ ...stored, start, end }] });
  }
  const days = () => find(onDates('2026-03-09', '2026-03-10'));
  const good = { dateTime: '2026-03-09T12:00:00-07:00' };

  test.each<[string, object, object, string[]]>([
    ['neither', {}, {}, []],
    ['a bad start', { dateTime: 'soon' }, good, ['03-09 12:00-17:00', '03-10 09:00-17:00']],
    ['a bad end', good, { date: '2026-02-30' }, ['03-09 09:00-12:00']],
    ['no offset and no zone', { dateTime: '2026-03-09T12:00:00' }, {}, []],
    [
      'an unknown zone',
      good,
      { dateTime: '2026-03-09T13:00:00', timeZone: 'No/Where' },
      ['03-09 09:00-12:00'],
    ],
  ])('%s', async (_, start, end, free) => {
    give(start, end);
    const found = await days();
    expect(short(found)).toEqual(free);
    expect(found.note).toContain(UNREADABLE);
  });

  test('a time with a zone and no offset is read in that zone', async () => {
    const zone = 'America/New_York';
    give(
      { dateTime: '2026-03-09T13:00:00', timeZone: zone },
      { dateTime: '2026-03-09T14:00:00', timeZone: zone },
    );
    const found = await find(MONDAY);
    expect(short(found)).toEqual(['03-09 09:00-10:00', '03-09 11:00-17:00']);
    expect(found.note).toBe(NOTE);
  });

  test('an all-day event that ends where it starts still takes its day', async () => {
    give({ date: '2026-03-09' }, { date: '2026-03-09' });
    expect(short(await days())).toEqual(['03-10 09:00-17:00']);
  });
});

describe('working hours and the past (R7.2)', () => {
  test('weekends are left out', async () => {
    expect(short(await find(onDates('2026-03-13', '2026-03-16')))).toEqual([
      '03-13 09:00-17:00',
      '03-16 09:00-17:00',
    ]);
  });

  test('come from settings', async () => {
    writeFileSync(
      settingsPath,
      example.replace(
        "days: [mon, tue, wed, thu, fri], start: '09:00', end: '17:00'",
        "days: [sat], start: '10:30', end: '12:00'",
      ),
    );
    expect(short(await find(onDates('2026-03-09', '2026-03-15')))).toEqual(['03-14 10:30-12:00']);
  });

  test.each([
    ['2026-03-09T11:20:00-07:00', ['03-09 11:20-17:00']],
    ['2026-03-09T11:20:00.001-07:00', ['03-09 11:21-17:00']],
    ['2026-03-09T16:31:00-07:00', []],
    ['2026-03-10T08:00:00-07:00', []],
  ])('nothing before now, %s', async (now, free) => {
    boot(now);
    expect(await monday()).toEqual(free);
  });

  test('a range wholly past has nothing, and reads nothing', async () => {
    const found = await find(onDates('2026-02-02', '2026-02-06'));
    expect(found).toMatchObject({ slots: [], note: NONE });
    expect(calendar.requests).toEqual([]);
  });

  test('a range partly past starts now', async () => {
    expect(short(await find(onDates('2026-02-27', '2026-03-02')))).toEqual(['03-02 10:00-17:00']);
  });

  test('the last dates there are do not stall the gate', async () => {
    expect((await find(onDates('9999-12-01', '9999-12-31'))).slots).toHaveLength(5);
  });
});

describe('next week (R7.3)', () => {
  const next = { type: 'next_week' };

  test.each([
    ['a Monday', '2026-03-02T10:00:00-08:00', '2026-03-09', '2026-03-15'],
    ['a year end', '2026-12-27T12:00:00-08:00', '2026-12-28', '2027-01-03'],
    ['the new year', '2026-12-31T23:59:00-08:00', '2027-01-04', '2027-01-10'],
  ])('from %s', async (_, now, from, to) => {
    boot(now);
    expect(await find(next)).toMatchObject({ from, to });
  });

  test('across a year end, with the right days', async () => {
    boot('2026-12-23T10:00:00-08:00');
    const found = await find(next);
    expect(found.slots.map((s) => s.start)).toEqual(
      ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01'].map(
        (date) => `${date}T09:00:00-08:00`,
      ),
    );
  });

  test.each([
    ['spring', '2026-03-02T10:00:00-08:00', '2026-03-09T09:00:00-07:00'],
    ['autumn', '2026-10-26T10:00:00-07:00', '2026-11-02T09:00:00-08:00'],
  ])('after the %s daylight-saving change', async (_, now, first) => {
    boot(now);
    expect((await find(next)).slots[0].start).toBe(first);
  });

  test.each([
    ['of 23 hours', '2026-03-08', '-08:00', '-07:00', 23],
    ['of 25 hours', '2026-11-01', '-07:00', '-08:00', 25],
  ])('a day %s has that much time', async (_, date, before, after, hours) => {
    boot(`2026-01-05T10:00:00-08:00`);
    writeFileSync(
      settingsPath,
      example.replace(
        "days: [mon, tue, wed, thu, fri], start: '09:00', end: '17:00'",
        "days: [sun], start: '00:00', end: '23:59'",
      ),
    );
    const found = await find(onDates(date));
    expect(found.slots).toEqual([
      { start: `${date}T00:00:00${before}`, end: `${date}T23:59:00${after}` },
    ]);
    const [{ start, end }] = found.slots;
    expect((Date.parse(end) - Date.parse(start)) / 60_000).toBe(hours * 60 - 1);
  });

  test('a time that occurs twice is two times', async () => {
    boot('2026-10-26T10:00:00-07:00');
    writeFileSync(
      settingsPath,
      example.replace(
        "days: [mon, tue, wed, thu, fri], start: '09:00', end: '17:00'",
        "days: [sun], start: '00:00', end: '03:00'",
      ),
    );
    event('2026-11-01T01:00:00-07:00', '2026-11-01T01:30:00-07:00');
    expect((await find(onDates('2026-11-01'))).slots).toEqual([
      { start: '2026-11-01T00:00:00-07:00', end: '2026-11-01T01:00:00-07:00' },
      { start: '2026-11-01T01:30:00-07:00', end: '2026-11-01T03:00:00-08:00' },
    ]);
  });
});

describe('at most 5, earliest first (R7.4)', () => {
  test('over one day', async () => {
    for (const hour of [15, 14, 13, 12, 11, 10]) event(`${hour}:00`, `${hour}:15`);
    expect(await monday()).toEqual(
      ['09:00-10:00', '10:15-11:00', '11:15-12:00', '12:15-13:00', '13:15-14:00'].map(
        (slot) => `03-09 ${slot}`,
      ),
    );
  });

  test('over several days', async () => {
    const found = await find(onDates('2026-03-09', '2026-03-20'));
    expect(short(found).map((slot) => slot.slice(0, 5))).toEqual([
      '03-09',
      '03-10',
      '03-11',
      '03-12',
      '03-13',
    ]);
    expect(found.note).toBe(NOTE);
  });

  test('none, and it says so', async () => {
    allDay('2026-03-09', '2026-03-10');
    expect(await find(MONDAY)).toMatchObject({ slots: [], note: NONE });
  });
});

describe('a full calendar (R7.13)', () => {
  test('7 days with 200 events take under 2 seconds', async () => {
    calendar.pageSize = 50;
    for (let n = 0; n < 200; n++) {
      const day = String(9 + (n % 5)).padStart(2, '0');
      const minute = 9 * 60 + Math.floor(n / 5) * 11;
      const at = (m: number) =>
        `2026-03-${day}T${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00-07:00`;
      event(at(minute), at(minute + 8));
    }
    const started = performance.now();
    // The longest gap left is the 43 minutes at the end of each day.
    const found = await find(onDates('2026-03-09', '2026-03-15'), 45);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(calendar.requests).toHaveLength(4);
    expect(calendar.events()).toHaveLength(200);
    expect(found.slots).toHaveLength(0);
  });
});

describe('gaps found in the T7 review', () => {
  test("next week is the user's, not that of UTC", async () => {
    // Sunday evening for the user, already Monday in UTC.
    boot('2026-03-08T20:00:00-07:00');
    expect(await find({ type: 'next_week' })).toMatchObject({ from: '2026-03-09' });
  });

  test("today is the user's, not that of UTC", async () => {
    boot('2026-03-02T20:00:00-08:00');
    writeFileSync(settingsPath, example.replace("end: '17:00'", "end: '23:00'"));
    expect(short(await find(onDates('2026-03-02')))).toEqual(['03-02 20:00-23:00']);
  });

  test('an all-day event that the calendar places after the range still blocks', async () => {
    // The calendar's Monday begins after the user's Monday working hours have ended.
    boot(undefined, 'Pacific/Pago_Pago');
    writeFileSync(settingsPath, example.replace('America/Los_Angeles', 'Pacific/Kiritimati'));
    allDay('2026-03-09', '2026-03-10');
    expect((await find(MONDAY)).slots).toEqual([]);
  });

  test('a cancelled event that the calendar lists does not block', async () => {
    event('10:00', '11:00', { status: 'cancelled' });
    // The fake leaves cancelled events out, so they are handed over directly.
    calendar.listEvents = async () => ({ events: calendar.events() });
    expect(await monday()).toEqual(['03-09 09:00-17:00']);
  });
});

test('thousands of all-day events on a few days cost few zone calculations', async () => {
  for (let n = 0; n < 4000; n++) allDay('2026-03-09', '2026-03-10');
  // The fake's own filtering would be counted too, so it hands over everything at once.
  const events = calendar.events();
  vi.spyOn(calendar, 'listEvents').mockResolvedValue({ events });
  const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
  const found = await find(onDates('2026-03-09', '2026-03-10'), 480);
  const calculations = spy.mock.calls.length;
  vi.restoreAllMocks();
  expect(short(found)).toEqual(['03-10 09:00-17:00']);
  expect(calculations).toBeLessThan(200);
});
