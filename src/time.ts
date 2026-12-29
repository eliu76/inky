// Time zone math with Intl only. Nothing here reads the current time.

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export type WorkHours = { days: Weekday[]; start: string; end: string };
export type LocalTime = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const WEEKDAYS: Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
export const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, format);
  }
  return format;
}

const pad = (value: number, length = 2) => String(value).padStart(length, '0');

const asUtcMs = (t: LocalTime) => Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);

/** The wall-clock reading in `timeZone` at `instant`. */
export function toLocal(instant: Date, timeZone: string): LocalTime {
  const parts: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(instant)) {
    parts[part.type] = Number(part.value);
  }
  const { year, month, day, hour, minute, second } = parts;
  return { year, month, day, hour, minute, second };
}

function offsetMs(utcMs: number, timeZone: string): number {
  const whole = Math.floor(utcMs / 1000) * 1000;
  return asUtcMs(toLocal(new Date(whole), timeZone)) - whole;
}

/**
 * The instant of a wall-clock time in `timeZone`. A time skipped by spring forward moves later
 * by the size of the gap; a time repeated by fall back means the first occurrence.
 */
export function fromLocal(local: LocalTime, timeZone: string): Date {
  const naive = asUtcMs(local);
  const before = offsetMs(naive - DAY_MS, timeZone);
  const after = offsetMs(naive + DAY_MS, timeZone);
  const matches = [before, after]
    .map((offset) => ({ offset, utc: naive - offset }))
    .filter(({ offset, utc }) => offsetMs(utc, timeZone) === offset)
    .map(({ utc }) => utc);
  return new Date(matches.length > 0 ? Math.min(...matches) : naive - before);
}

/** RFC 3339 with the offset in force in `timeZone`, to the second. */
export function formatRfc3339(instant: Date, timeZone: string): string {
  const t = toLocal(instant, timeZone);
  const minutes = Math.round(offsetMs(instant.getTime(), timeZone) / 60_000);
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return (
    `${pad(t.year, 4)}-${pad(t.month)}-${pad(t.day)}T` +
    `${pad(t.hour)}:${pad(t.minute)}:${pad(t.second)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** From 21:00 to 07:00, of a time written "HH:MM". */
export const isNight = (time: string): boolean => time >= '21:00' || time < '07:00';

/** True for a real calendar date written as YYYY-MM-DD. */
export function isDate(value: string): boolean {
  const ms = Date.parse(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(ms) && toDate(ms) === value;
}

const RFC3339 =
  /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

/** Parses RFC 3339 with an offset. Returns null for anything else, including 30 February. */
export function parseRfc3339(value: string): Date | null {
  const match = RFC3339.exec(value);
  return match && isDate(match[1]) ? new Date(value) : null;
}

const toDate = (utcMs: number) => new Date(utcMs).toISOString().slice(0, 10);
const dateMs = (date: string) => Date.parse(`${date}T00:00:00Z`);

export function addDays(date: string, days: number): string {
  return toDate(dateMs(date) + days * DAY_MS);
}

export function weekdayOf(date: string): Weekday {
  return WEEKDAYS[new Date(dateMs(date)).getUTCDay()];
}

/** The date in `timeZone` at `instant`. */
export function localDate(instant: Date, timeZone: string): string {
  const t = toLocal(instant, timeZone);
  return `${pad(t.year, 4)}-${pad(t.month)}-${pad(t.day)}`;
}

/** The instant of "HH:MM" on `date` in `timeZone`. */
export function atTime(date: string, time: string, timeZone: string): Date {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  return fromLocal({ year, month, day, hour, minute, second: 0 }, timeZone);
}

/** Midnight at the start of `date` in `timeZone`. */
export function startOfDay(date: string, timeZone: string): Date {
  return atTime(date, '00:00', timeZone);
}

/** Monday to Sunday after the week containing `now`, as dates in `timeZone`. */
export function nextWeek(now: Date, timeZone: string): { from: string; to: string } {
  const today = localDate(now, timeZone);
  const sinceMonday = (WEEKDAYS.indexOf(weekdayOf(today)) + 6) % 7;
  const from = addDays(today, 7 - sinceMonday);
  return { from, to: addDays(from, 6) };
}

/** The working period of each working day from `from` to `to`, both included. */
export function workingWindows(
  from: string,
  to: string,
  timeZone: string,
  hours: WorkHours,
): { start: Date; end: Date }[] {
  const windows: { start: Date; end: Date }[] = [];
  // Counted, not compared as text: the day after 9999-12-31 would sort before it.
  const days = (dateMs(to) - dateMs(from)) / DAY_MS;
  for (let day = 0; day <= days; day++) {
    const date = day === 0 ? from : addDays(from, day);
    if (!hours.days.includes(weekdayOf(date))) continue;
    windows.push({
      start: atTime(date, hours.start, timeZone),
      end: atTime(date, hours.end, timeZone),
    });
  }
  return windows;
}
