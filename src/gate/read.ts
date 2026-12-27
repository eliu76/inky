// Reading the calendar and finding free time (R7.1-R7.5). Nothing here decides whether it may:
// the gate does that first. Every request goes through the guard operation it is given (R5.4).

import type { CalEvent, EventTime } from '../calendar/types.ts';
import type { EventView } from '../types.ts';
import {
  addDays,
  formatRfc3339,
  fromLocal,
  isDate,
  localDate,
  nextWeek,
  parseRfc3339,
  startOfDay,
  workingWindows,
} from '../time.ts';
import type { Operation } from './calendar-guard.ts';
import { schemas, type OperationRequest } from './requests.ts';
import type { Settings } from './settings.ts';
import type { ReadOnlyCalendar } from './write.ts';

/** More pages than this is refused: part of a calendar must never pass for all of it. */
export const MAX_PAGES = 20;
export const MAX_SLOTS = 5;

const NOT_CHECKED = "Guests' availability was not checked.";
const NONE_FOUND = 'No free time was found.';
const UNREADABLE = 'An event with unreadable times was counted as busy.';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** The last instant that RFC 3339 can write. */
const LAST_MS = Date.UTC(9999, 11, 31, 23, 59, 59);

/** Of `list_events`. Writing times in a zone is slow, so others get a turn between this many. */
export const VIEWS_PER_TURN = 100;

export class TooManyEvents extends Error {}

export type ReadRequest = Extract<OperationRequest, { name: 'list_events' | 'find_free_time' }>;
export type Reading = { result: Record<string, unknown>; note?: string };
type Source = { calendar: ReadOnlyCalendar; operation: Operation };

/** All events that overlap the range. Throws rather than return only some of them. */
export async function readAll(
  { calendar, operation }: Source,
  timeMin: string,
  timeMax: string,
): Promise<CalEvent[]> {
  const events: CalEvent[] = [];
  let pageToken: string | undefined;
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const query = { timeMin, timeMax, ...(pageToken ? { pageToken } : {}) };
    const page = await operation.run(() => calendar.listEvents(query));
    // A "stop" that arrived meanwhile: what was read is not used.
    operation.assertLive();
    events.push(...page.events);
    pageToken = page.nextPageToken;
    if (pageToken) continue;
    // What the caller does with the events takes long if there are many.
    await ownTurn();
    operation.assertLive();
    return events;
  }
  throw new TooManyEvents();
}

let turns: Promise<void> = Promise.resolve();

/**
 * A turn of the event loop that is this caller's alone, also among requests at the same moment.
 * Replies of the calendar can arrive many at once; what is done with each waits for its turn, so
 * that "stop" is read in between.
 */
export function ownTurn(): Promise<void> {
  turns = turns.then(() => new Promise((resolve) => setImmediate(resolve)));
  return turns;
}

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

/** Free events, cancelled ones and declined invitations do not block; all else does (R7.5). */
export function isBusy(event: CalEvent): boolean {
  // Listed twice and not declined each time counts as not declined.
  const mine = event.attendees?.filter((guest) => guest.self === true) ?? [];
  const declined = mine.length > 0 && mine.every((guest) => guest.responseStatus === 'declined');
  return event.status !== 'cancelled' && event.transparency !== 'transparent' && !declined;
}

/** Only the user's own event with nobody else in it. Anything missing means with others. */
export function isSolo(event: CalEvent): boolean {
  return (
    event.organizer?.self === true &&
    event.attendeesOmitted !== true &&
    (event.attendees ?? []).every((guest) => guest.self === true)
  );
}

type Interval = { from: number; to: number; unreadable: boolean };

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

// Calendar text is outside text. Only a plain identifier or address goes outside `untrusted`.
const isAddress = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.includes('@') &&
  schemas.create_event.shape.guests.element.safeParse(value).success;
const text = (value: unknown) => (typeof value === 'string' ? value : '');

function view(event: CalEvent, timeZone: string): EventView {
  const allDay = isAllDay(event);
  const written = (time: EventTime | undefined) => {
    // Only a real date: the field could hold any text beside a valid time.
    if (allDay) return time?.date !== undefined && isDate(time.date) ? time.date : '';
    const ms = instant(time, timeZone);
    return ms === undefined ? '' : formatRfc3339(new Date(ms), timeZone);
  };
  const guests = (event.attendees ?? []).filter((guest) => guest.self !== true);
  return {
    eventId: schemas.cancel_event.shape.eventId.safeParse(event.id).success ? event.id : '',
    start: written(event.start),
    end: written(event.end),
    allDay,
    busy: isBusy(event),
    solo: isSolo(event),
    recurring: Boolean(event.recurringEventId || event.recurrence?.length),
    guestAddresses: guests.map((guest) => guest.email).filter(isAddress),
    untrusted: {
      title: text(event.summary),
      description: text(event.description),
      location: text(event.location),
      // An "address" that is not one is kept, as the outside text it is.
      guestNames: guests
        .flatMap((guest) => [guest.displayName, isAddress(guest.email) ? '' : guest.email])
        .map(text)
        .filter((name) => name !== ''),
    },
  };
}

async function listEvents(
  source: Source,
  { from, to }: { from: string; to: string },
  timeZone: string,
): Promise<Reading> {
  const found = (await readAll(source, from, to))
    .filter((event) => event.status !== 'cancelled')
    .map((event) => ({ at: instant(event.start, timeZone) ?? -Infinity, event }))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const events: EventView[] = [];
  for (let next = 0; next < found.length; next += VIEWS_PER_TURN) {
    await ownTurn();
    // A "stop" during the turn that was given away ends the read.
    source.operation.assertLive();
    for (const { event } of found.slice(next, next + VIEWS_PER_TURN)) {
      events.push(view(event, timeZone));
    }
  }
  return { result: { timeZone, events } };
}

/** The first free intervals of at least `length`, inside the windows. */
function freeSlots(windows: { from: number; to: number }[], busy: Interval[], length: number) {
  const slots: { from: number; to: number }[] = [];
  const sorted = busy.toSorted((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  for (const window of windows) {
    let free = window.from;
    for (const taken of sorted) {
      // One of no length takes no time, and must not split a slot.
      if (taken.to <= free || taken.to === taken.from || taken.from >= window.to) continue;
      if (taken.from - free >= length) slots.push({ from: free, to: taken.from });
      free = taken.to;
    }
    if (window.to - free >= length) slots.push({ from: free, to: window.to });
    if (slots.length >= MAX_SLOTS) break;
  }
  return slots.slice(0, MAX_SLOTS);
}

type Dates = { from: string; to: string };

async function findFreeTime(
  source: Source,
  args: Extract<ReadRequest, { name: 'find_free_time' }>['args'],
  settings: Settings,
  now: Date,
): Promise<Reading> {
  const { timezone, workHours } = settings;
  const { from, to } =
    args.range.type === 'next_week' ? nextWeek(now, timezone) : (args.range as Dates);
  const today = localDate(now, timezone);
  // Never in the past (R7.2); the next whole minute.
  const earliest = Math.ceil(now.getTime() / MINUTE_MS) * MINUTE_MS;
  // Past days are not walked through. A range that is wholly past has no days left.
  const first = from > today ? from : today;
  const windows = workingWindows(first, to, timezone, workHours)
    .map(({ start, end }) => ({ from: Math.max(start.getTime(), earliest), to: end.getTime() }))
    .filter((window) => window.to > window.from);

  let busy: Interval[] = [];
  if (windows.length > 0) {
    // Two days more on each side: the calendar may place an all-day event by another time zone.
    const events = await readAll(
      source,
      new Date(windows[0].from - 2 * DAY_MS).toISOString(),
      new Date(Math.min(windows.at(-1)!.to + 2 * DAY_MS, LAST_MS)).toISOString(),
    );
    busy = events.filter(isBusy).map((event) => interval(event, timezone));
  }

  const slots = freeSlots(windows, busy, args.durationMinutes * MINUTE_MS).map((slot) => ({
    start: formatRfc3339(new Date(slot.from), timezone),
    end: formatRfc3339(new Date(slot.to), timezone),
  }));
  const notes = [
    ...(slots.length === 0 ? [NONE_FOUND] : []),
    ...(busy.some((taken) => taken.unreadable) ? [UNREADABLE] : []),
    NOT_CHECKED,
  ];
  return { result: { timeZone: timezone, from, to, slots }, note: notes.join(' ') };
}

export function read(
  request: ReadRequest,
  source: Source,
  settings: Settings,
  now: Date,
): Promise<Reading> {
  return request.name === 'list_events'
    ? listEvents(source, request.args, settings.timezone)
    : findFreeTime(source, request.args, settings, now);
}
