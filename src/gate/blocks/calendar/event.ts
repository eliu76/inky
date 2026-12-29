// What the fields of an event mean: when it is, whether it takes time, whom it involves. Nothing here
// asks the calendar for it. The fields are outside text, so none is trusted to be there or to be what
// it should be.

import { createHash, randomBytes } from 'node:crypto';
import type { CalEvent, EventTime } from '../../../calendar/types.ts';
import {
  addDays,
  formatRfc3339,
  fromLocal,
  isDate,
  parseRfc3339,
  startOfDay,
} from '../../../time.ts';
import { over } from './bounds.ts';

/** Of a time or a zone. No real one is near it. */
const MAX_TIME = 64;
const ID_LETTERS = '0123456789abcdefghijklmnopqrstuv';

// Midnight takes several zone calculations, and many all-day events share a few days.
const midnights = new Map<string, number>();
const MAX_MIDNIGHTS = 10_000;

function midnight(date: string, timeZone: string): number {
  const key = `${timeZone} ${date}`;
  let ms = midnights.get(key);
  if (ms === undefined) {
    ms = startOfDay(date, timeZone).getTime();
    if (midnights.size >= MAX_MIDNIGHTS) midnights.clear();
    midnights.set(key, ms);
  }
  return ms;
}

/** Milliseconds, or nothing if the time cannot be read. An all-day date is in the user's zone. */
export function instant(time: EventTime | undefined, timeZone: string): number | undefined {
  try {
    const { dateTime, date } = time ?? {};
    if (over(dateTime, MAX_TIME) || over(date, MAX_TIME) || over(time?.timeZone, MAX_TIME)) {
      return undefined;
    }
    if (dateTime === undefined) {
      return date !== undefined && isDate(date) ? midnight(date, timeZone) : undefined;
    }
    const exact = parseRfc3339(dateTime);
    if (exact) return exact.getTime();
    // Without an offset, the event's own zone says which instant is meant.
    const local = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)$/.exec(dateTime);
    if (!local || !time?.timeZone || !isDate(dateTime.slice(0, 10))) return undefined;
    const [year, month, day, hour, minute, second] = local.slice(1).map(Number);
    if (hour > 23 || minute > 59 || second > 59) return undefined;
    return fromLocal({ year, month, day, hour, minute, second }, time.timeZone).getTime();
  } catch {
    return undefined;
  }
}

export const isAllDay = (event: CalEvent) =>
  event.start?.dateTime === undefined && event.start?.date !== undefined;

/** An invitation the user declined. */
export function isDeclined(event: CalEvent): boolean {
  // Listed twice and not declined each time counts as not declined.
  const mine = event.attendees?.filter((guest) => guest.self === true) ?? [];
  return mine.length > 0 && mine.every((guest) => guest.responseStatus === 'declined');
}

/** Free events, cancelled ones and declined invitations do not block; all else does (R7.5). */
export function isBusy(event: CalEvent): boolean {
  return event.status !== 'cancelled' && event.transparency !== 'transparent' && !isDeclined(event);
}

/** Only the user's own event with nobody else in it. Anything missing means with others. */
export function isSolo(event: CalEvent): boolean {
  return (
    event.organizer?.self === true &&
    event.attendeesOmitted !== true &&
    (event.attendees ?? []).every((guest) => guest.self === true)
  );
}

export type Interval = { from: number; to: number; unreadable: boolean };

/** The time an event takes. Where that is in doubt, the larger reading. */
export function interval(event: CalEvent, timeZone: string): Interval {
  const from = instant(event.start, timeZone);
  let to = instant(event.end, timeZone);
  if (from === undefined || to === undefined) {
    return { from: from ?? -Infinity, to: to ?? Infinity, unreadable: true };
  }
  // An all-day event always takes its day. A timed one of no length takes no time.
  if (isAllDay(event) && to <= from) {
    to = midnight(addDays(event.start.date!, 1), timeZone);
  }
  return { from: Math.min(from, to), to: Math.max(from, to), unreadable: false };
}

/** A field that should hold text, or nothing. */
export const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** RFC 3339 in the user's zone, or nothing if the year there cannot be written so. */
export function writtenTime(ms: number, timeZone: string): string | undefined {
  const text = formatRfc3339(new Date(ms), timeZone);
  return parseRfc3339(text) ? text : undefined;
}

/** For sorting times. Not a subtraction: a time that cannot be read counts as infinite. */
export const earlierFirst = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0);

/** What must not change between the question and the action (R3.4). Guests' answers may. */
export function fingerprint(event: CalEvent, timeZone: string): string {
  const parts = [
    event.summary,
    event.description,
    event.location,
    instant(event.start, timeZone),
    instant(event.end, timeZone),
    (event.attendees ?? []).map((guest) => String(guest.email).toLowerCase()).sort(),
    event.attendeesOmitted === true,
    event.status,
    (event.organizer?.email ?? '').toLowerCase(),
    event.organizer?.self === true,
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export const newEventId = () => [...randomBytes(26)].map((byte) => ID_LETTERS[byte % 32]).join('');
