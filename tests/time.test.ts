import { describe, expect, test } from 'vitest';
import {
  addDays,
  formatRfc3339,
  fromLocal,
  isDate,
  localDate,
  nextWeek,
  parseRfc3339,
  startOfDay,
  toLocal,
  weekdayOf,
  workingWindows,
  type WorkHours,
} from '../src/time.ts';

const zone = 'America/Los_Angeles';
const hours: WorkHours = {
  days: ['mon', 'tue', 'wed', 'thu', 'fri'],
  start: '09:00',
  end: '17:00',
};
const at = (iso: string) => new Date(iso);
const local = (month: number, day: number, hour: number, minute = 0) => ({
  year: 2026,
  month,
  day,
  hour,
  minute,
  second: 0,
});
const windows = (from: string, to: string) =>
  workingWindows(from, to, zone, hours).map((w) => [w.start.toISOString(), w.end.toISOString()]);

describe('zone math', () => {
  test('converts both ways', () => {
    expect(toLocal(at('2027-01-01T07:30:00Z'), zone)).toEqual({
      year: 2026,
      month: 12,
      day: 31,
      hour: 23,
      minute: 30,
      second: 0,
    });
    expect(localDate(at('2027-01-01T08:00:00Z'), zone)).toBe('2027-01-01');
    expect(fromLocal(local(1, 15, 9), zone)).toEqual(at('2026-01-15T17:00:00Z'));
    expect(formatRfc3339(at('2026-07-01T16:00:00Z'), zone)).toBe('2026-07-01T09:00:00-07:00');
    expect(formatRfc3339(at('2026-07-01T16:00:00Z'), 'Asia/Kolkata')).toBe(
      '2026-07-01T21:30:00+05:30',
    );
    expect(formatRfc3339(at('2026-07-01T16:00:00Z'), 'UTC')).toBe('2026-07-01T16:00:00+00:00');
  });

  test('spring forward: a skipped time moves later, and the day has 23 hours', () => {
    expect(fromLocal(local(3, 8, 1, 59), zone)).toEqual(at('2026-03-08T09:59:00Z'));
    expect(fromLocal(local(3, 8, 2, 30), zone)).toEqual(at('2026-03-08T10:30:00Z'));
    expect(fromLocal(local(3, 8, 3), zone)).toEqual(at('2026-03-08T10:00:00Z'));
    const length =
      startOfDay('2026-03-09', zone).getTime() - startOfDay('2026-03-08', zone).getTime();
    expect(length).toBe(23 * 3_600_000);
  });

  test('fall back: a repeated time is the first one, and the day has 25 hours', () => {
    expect(fromLocal(local(11, 1, 1, 30), zone)).toEqual(at('2026-11-01T08:30:00Z'));
    expect(formatRfc3339(at('2026-11-01T09:30:00Z'), zone)).toBe('2026-11-01T01:30:00-08:00');
    const length =
      startOfDay('2026-11-02', zone).getTime() - startOfDay('2026-11-01', zone).getTime();
    expect(length).toBe(25 * 3_600_000);
  });
});

describe('dates and RFC 3339', () => {
  test('rejects dates that do not exist', () => {
    expect(isDate('2028-02-29')).toBe(true);
    for (const bad of ['2026-02-29', '2026-02-30', '2026-13-01', '2026-1-01', 'tomorrow', '']) {
      expect(isDate(bad), bad).toBe(false);
    }
  });

  test('parses only RFC 3339 with an offset', () => {
    expect(parseRfc3339('2026-03-02T09:00:00-08:00')).toEqual(at('2026-03-02T17:00:00Z'));
    expect(parseRfc3339('2026-03-02T17:00:00.5Z')).toEqual(at('2026-03-02T17:00:00.500Z'));
    for (const bad of [
      '2026-02-30T09:00:00Z',
      '2026-03-02T09:00:00',
      '2026-03-02 09:00:00Z',
      '2026-03-02T24:00:00Z',
      '2026-03-02T09:00:00+0800',
      '2026-03-02',
    ]) {
      expect(parseRfc3339(bad), bad).toBeNull();
    }
  });

  test('adds days across a year end and names weekdays', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
    expect(weekdayOf('2027-01-01')).toBe('fri');
  });
});

describe('next week', () => {
  test.each([
    ['a Monday', '2026-03-02T12:00:00-08:00', '2026-03-09', '2026-03-15'],
    ['a Sunday', '2026-03-08T12:00:00-07:00', '2026-03-09', '2026-03-15'],
    ['late Sunday, already Monday in UTC', '2026-03-15T23:30:00-07:00', '2026-03-16', '2026-03-22'],
    ['the last Sunday of a year', '2026-12-27T12:00:00-08:00', '2026-12-28', '2027-01-03'],
    ['the last Thursday of a year', '2026-12-31T12:00:00-08:00', '2027-01-04', '2027-01-10'],
  ])('from %s', (_name, now, from, to) => {
    expect(nextWeek(at(now), zone)).toEqual({ from, to });
  });
});

describe('working hours', () => {
  test('skips the weekend across spring forward', () => {
    expect(windows('2026-03-06', '2026-03-09')).toEqual([
      ['2026-03-06T17:00:00.000Z', '2026-03-07T01:00:00.000Z'],
      ['2026-03-09T16:00:00.000Z', '2026-03-10T00:00:00.000Z'],
    ]);
  });

  test('follows the clock across fall back', () => {
    expect(windows('2026-10-30', '2026-11-02')).toEqual([
      ['2026-10-30T16:00:00.000Z', '2026-10-31T00:00:00.000Z'],
      ['2026-11-02T17:00:00.000Z', '2026-11-03T01:00:00.000Z'],
    ]);
  });

  test('crosses a year end', () => {
    expect(windows('2026-12-31', '2027-01-04').map(([start]) => start)).toEqual([
      '2026-12-31T17:00:00.000Z',
      '2027-01-01T17:00:00.000Z',
      '2027-01-04T17:00:00.000Z',
    ]);
  });
});
