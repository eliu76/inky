// When a reminder is next due, and the words for it. An occurrence is named by the date its
// schedule gives it, which is not always the date on which the clocks let it come.

import { addDays, atTime, localDate, toLocal, weekdayOf, type Weekday } from '../../../time.ts';
import type { Schedule } from './types.ts';

type Occurrence = { at: number; date: string };

export const WEEK = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
/** "HH:MM". */
export const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** More than the longest time between two occurrences of a repeat. */
const REACH_DAYS = 62;
/** As many as the summary keeps: a clock set back up to a month brings no daily one again. */
const USED_KEPT = 31;
const NAMES = new Map<Weekday, string>([
  ['mon', 'Monday'],
  ['tue', 'Tuesday'],
  ['wed', 'Wednesday'],
  ['thu', 'Thursday'],
  ['fri', 'Friday'],
  ['sat', 'Saturday'],
  ['sun', 'Sunday'],
]);

type Once = Extract<Schedule, { every: 'once' }>;

/** The one time of a single reminder. */
const onceIn = ({ date, time, shiftMs = 0 }: Once, zone: string): number =>
  atTime(date, time, zone).getTime() + shiftMs;

function falls(schedule: Exclude<Schedule, Once>, date: string): boolean {
  if (schedule.every === 'day') return true;
  if (schedule.every === 'week') return schedule.days.includes(weekdayOf(date));
  const day = Number(date.slice(8));
  // A month without that day has it on its last one.
  return day === schedule.day || (day < schedule.day && addDays(date, 1).endsWith('-01'));
}

/** The first occurrence that `wanted` takes, looking from the date of `ms` in one direction. */
function find(
  schedule: Schedule,
  ms: number,
  zone: string,
  step: 1 | -1,
  wanted: (at: number) => boolean,
): Occurrence | undefined {
  if (schedule.every === 'once') {
    const at = onceIn(schedule, zone);
    return wanted(at) ? { at, date: schedule.date } : undefined;
  }
  const today = localDate(new Date(ms), zone);
  // From one day behind: a time the clocks skip can come on the next date.
  for (let days = -1; days <= REACH_DAYS; days++) {
    const date = addDays(today, step * days);
    if (!falls(schedule, date)) continue;
    const at = atTime(date, schedule.time, zone).getTime();
    if (wanted(at)) return { at, date };
  }
  return undefined;
}

/** The latest occurrence at or before `ms`. */
export const latestUpTo = (schedule: Schedule, ms: number, zone: string) =>
  find(schedule, ms, zone, -1, (at) => at <= ms);

/** The first occurrence after `ms`. */
export const nextAfter = (schedule: Schedule, ms: number, zone: string) =>
  find(schedule, ms, zone, 1, (at) => at > ms);

export const clockTime = (at: number, zone: string): string => {
  const { hour, minute } = toLocal(new Date(at), zone);
  return [hour, minute].map((part) => String(part).padStart(2, '0')).join(':');
};

/** A single reminder at the first whole minute from `ms` on. */
export function onceAt(ms: number, zone: string): Schedule {
  const at = Math.ceil(ms / 60_000) * 60_000;
  const date = localDate(new Date(at), zone);
  const time = clockTime(at, zone);
  // Zero except for the second of a clock time that occurs twice.
  const shiftMs = at - atTime(date, time, zone).getTime();
  return { every: 'once', date, time, ...(shiftMs ? { shiftMs } : {}) };
}

/**
 * Whether this date is over: used, or before a used one that is at most tomorrow. One further ahead,
 * left by a clock that was wrong, counts for itself alone.
 */
export function isUsed(used: string[] = [], date: string, ms: number, zone: string): boolean {
  const tomorrow = addDays(localDate(new Date(ms), zone), 1);
  return used.some((one) => one === date || (date < one && one <= tomorrow));
}

export const withUsed = (used: string[] = [], date: string): string[] =>
  [...used.filter((one) => one !== date), date].slice(-USED_KEPT);

/**
 * When it comes next after `ms`, leaving out the dates that are used. A single one has one time,
 * which can have passed while it waits to be sent.
 */
export function comingAt(schedule: Schedule, ms: number, zone: string, used?: string[]): number {
  if (schedule.every === 'once') return onceIn(schedule, zone);
  let next = nextAfter(schedule, ms, zone)!;
  while (isUsed(used, next.date, ms, zone)) next = nextAfter(schedule, next.at, zone)!;
  return next.at;
}

/** From 21:00 to 07:00. */
export const isNight = (time: string): boolean => time >= '21:00' || time < '07:00';

export function repeatInWords(schedule: Schedule): string {
  if (schedule.every === 'once') return 'once';
  if (schedule.every === 'day') return 'every day';
  if (schedule.every === 'month') return `every month on day ${schedule.day}`;
  const days = [...NAMES].filter(([day]) => schedule.days.includes(day)).map(([, name]) => name);
  const last = days.pop();
  return `every ${days.length > 0 ? `${days.join(', ')} and ${last}` : last}`;
}

/** "Sunday 2027-01-03, 10:00". */
export function whenInWords(at: number, zone: string): string {
  const date = localDate(new Date(at), zone);
  return `${NAMES.get(weekdayOf(date))} ${date}, ${clockTime(at, zone)}`;
}
