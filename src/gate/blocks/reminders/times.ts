// When a reminder is next due, and the words for it. An occurrence is named by the date its
// schedule gives it, which is not always the date on which the clocks let it come.

import { addDays, atTime, localDate, toLocal, weekdayOf, type Weekday } from '../../../time.ts';
import type { Schedule } from './types.ts';

type Occurrence = { at: number; date: string };

/** More than the longest time between two occurrences of a repeat. */
const REACH_DAYS = 62;
const NAMES = new Map<Weekday, string>([
  ['mon', 'Monday'],
  ['tue', 'Tuesday'],
  ['wed', 'Wednesday'],
  ['thu', 'Thursday'],
  ['fri', 'Friday'],
  ['sat', 'Saturday'],
  ['sun', 'Sunday'],
]);

function falls(schedule: Exclude<Schedule, { every: 'once' }>, date: string): boolean {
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
  const occurrence = (date: string) => ({
    at: atTime(date, schedule.time, zone).getTime(),
    date,
  });
  if (schedule.every === 'once') {
    const { at, date } = occurrence(schedule.date);
    const meant = at + (schedule.shiftMs ?? 0);
    return wanted(meant) ? { at: meant, date } : undefined;
  }
  const today = localDate(new Date(ms), zone);
  // From one day behind: a time the clocks skip can come on the next date.
  for (let days = -1; days <= REACH_DAYS; days++) {
    const date = addDays(today, step * days);
    if (!falls(schedule, date)) continue;
    const found = occurrence(date);
    if (wanted(found.at)) return found;
  }
  return undefined;
}

/** The latest occurrence at or before `ms`. */
export const latestUpTo = (schedule: Schedule, ms: number, zone: string) =>
  find(schedule, ms, zone, -1, (at) => at <= ms);

/** The first occurrence after `ms`. */
export const nextAfter = (schedule: Schedule, ms: number, zone: string) =>
  find(schedule, ms, zone, 1, (at) => at > ms);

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
  const instant = new Date(at);
  const date = localDate(instant, zone);
  const { hour, minute } = toLocal(instant, zone);
  const time = [hour, minute].map((part) => String(part).padStart(2, '0')).join(':');
  return `${NAMES.get(weekdayOf(date))} ${date}, ${time}`;
}
