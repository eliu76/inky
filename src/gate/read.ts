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

// Outside text is bounded before it is worked through, so that "stop" is never kept waiting.
/** Of a title, a description or a location. An event with a longer one is never changed. */
export const MAX_TEXT = 100_000;
/** Of every other text of an event: an ID, an address, a name. */
export const MAX_FIELD = 1024;
/** Of one event. */
export const MAX_GUESTS = 2000;
/** Over all pages of one read: events and guests, and the characters of their texts. */
export const MAX_READ_ITEMS = 100_000;
export const MAX_READ_CHARS = 16_000_000;
/**
 * Of the events of one `list_events` as they are sent: JSON inside the JSON of the message. The
 * client of the MCP SDK takes no message of more than 10 MiB and drops the connection.
 */
export const MAX_LIST_BYTES = 8 * 1024 * 1024;
/** Of a time or a zone. No real one is near it. */
const MAX_TIME = 64;
/** Events whose times are worked out in one turn. */
const TIMES_PER_TURN = 500;
/** Bytes of events written in one turn, if they are fewer than `VIEWS_PER_TURN`. */
const BYTES_PER_TURN = 500_000;
const SOME_SHORTENED = 'Some long texts or guest lists were shortened.';

/** Of `list_events`. Writing times in a zone is slow, so others get a turn between this many. */
export const VIEWS_PER_TURN = 100;

export class TooManyEvents extends Error {}
/** Few enough events, but too much in them. */
export class TooMuchToRead extends TooManyEvents {}

const over = (value: unknown, max: number) => typeof value === 'string' && value.length > max;

/** Cut to `max`, and said to be. It does not split a character of two units. */
export function cut(value: string, max: number): string {
  if (value.length <= max) return value;
  const last = value.charCodeAt(max - 1);
  return `${value.slice(0, last >= 0xd800 && last < 0xdc00 ? max - 1 : max)} (shortened)`;
}

/**
 * True if the event holds more than can be compared and shown in full. It is then not changed:
 * nothing may go through because part of it was not looked at.
 */
export function oversized(event: CalEvent): boolean {
  const { summary, description, location, id, etag, eventType, visibility } = event;
  const guests = event.attendees ?? [];
  return (
    [summary, description, location].some((value) => over(value, MAX_TEXT)) ||
    [id, etag, eventType, visibility, event.organizer?.email].some((v) => over(v, MAX_FIELD)) ||
    guests.length > MAX_GUESTS ||
    guests.some((g) => over(g.email, MAX_FIELD) || over(g.displayName, MAX_FIELD))
  );
}

/** The bound over all pages. Throws once it is passed. */
function readBound() {
  let items = 0;
  let chars = 0;
  const length = (value: unknown) => (typeof value === 'string' ? value.length : 0);
  return (event: CalEvent): void => {
    items += 1 + (event.attendees?.length ?? 0);
    // Before the guests are walked through.
    if (items > MAX_READ_ITEMS) throw new TooMuchToRead();
    chars += length(event.id) + length(event.summary);
    chars += length(event.description) + length(event.location);
    for (const guest of event.attendees ?? []) {
      chars += length(guest.email) + length(guest.displayName);
    }
    if (chars > MAX_READ_CHARS) throw new TooMuchToRead();
  };
}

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
  const count = readBound();
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const query = { timeMin, timeMax, ...(pageToken ? { pageToken } : {}) };
    const page = await operation.run(() => calendar.listEvents(query));
    // A "stop" that arrived meanwhile: what was read is not used.
    operation.assertLive();
    page.events.forEach(count);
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

/** `use` for each event, a few in each turn, so that "stop" is read in between. */
export async function inTurns<T>(
  operation: Operation,
  events: readonly CalEvent[],
  use: (event: CalEvent) => T,
): Promise<T[]> {
  const found: T[] = [];
  for (const [at, event] of events.entries()) {
    if (at > 0 && at % TIMES_PER_TURN === 0) {
      await ownTurn();
      operation.assertLive();
    }
    found.push(use(event));
  }
  return found;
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
  value.length <= MAX_FIELD &&
  value.includes('@') &&
  schemas.create_event.shape.guests.element.safeParse(value).success;
const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** `shortened` is true if something of the event is not there in full. */
function view(event: CalEvent, timeZone: string): { seen: EventView; shortened: boolean } {
  const allDay = isAllDay(event);
  const written = (time: EventTime | undefined) => {
    // Only a real date: the field could hold any text beside a valid time.
    if (allDay) return time?.date !== undefined && isDate(time.date) ? time.date : '';
    const ms = instant(time, timeZone);
    return ms === undefined ? '' : formatRfc3339(new Date(ms), timeZone);
  };
  const others = (event.attendees ?? []).filter((guest) => guest.self !== true);
  let shortened = others.length > MAX_GUESTS;
  const bounded = (value: unknown, max: number) => {
    shortened ||= over(value, max);
    return cut(text(value), max);
  };
  const guests = others.slice(0, MAX_GUESTS);
  const known = !over(event.id, MAX_FIELD);
  const seen: EventView = {
    eventId:
      known && schemas.cancel_event.shape.eventId.safeParse(event.id).success ? event.id : '',
    start: written(event.start),
    end: written(event.end),
    allDay,
    busy: isBusy(event),
    solo: isSolo(event),
    recurring: Boolean(event.recurringEventId || event.recurrence?.length),
    guestAddresses: guests.map((guest) => guest.email).filter(isAddress),
    untrusted: {
      title: bounded(event.summary, MAX_TEXT),
      description: bounded(event.description, MAX_TEXT),
      location: bounded(event.location, MAX_TEXT),
      // An "address" that is not one is kept, as the outside text it is.
      guestNames: guests
        .flatMap((guest) => [guest.displayName, isAddress(guest.email) ? '' : guest.email])
        .map((name) => bounded(name, MAX_FIELD))
        .filter((name) => name !== ''),
    },
  };
  return { seen, shortened };
}

async function listEvents(
  source: Source,
  { from, to }: { from: string; to: string },
  timeZone: string,
): Promise<Reading> {
  const all = (await readAll(source, from, to)).filter((event) => event.status !== 'cancelled');
  const found = (
    await inTurns(source.operation, all, (event) => ({
      at: instant(event.start, timeZone) ?? -Infinity,
      event,
    }))
  ).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const events: EventView[] = [];
  let bytes = 0;
  let shortened = false;
  // What this turn has done. It starts full, so that the first event waits for a turn.
  let views = VIEWS_PER_TURN;
  let inTurn = 0;
  for (const { event } of found) {
    if (views >= VIEWS_PER_TURN || inTurn >= BYTES_PER_TURN) {
      await ownTurn();
      // A "stop" during the turn that was given away ends the read.
      source.operation.assertLive();
      views = 0;
      inTurn = 0;
    }
    const one = view(event, timeZone);
    shortened ||= one.shortened;
    const size = Buffer.byteLength(JSON.stringify(JSON.stringify(one.seen)));
    views++;
    inTurn += size;
    bytes += size;
    if (bytes > MAX_LIST_BYTES) throw new TooMuchToRead();
    events.push(one.seen);
  }
  return { result: { timeZone, events }, ...(shortened ? { note: SOME_SHORTENED } : {}) };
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
    busy = await inTurns(source.operation, events.filter(isBusy), (event) =>
      interval(event, timezone),
    );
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
