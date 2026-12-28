// Reading the calendar and finding free time (R7.1-R7.5). Nothing here decides whether it may:
// the gate does that first. Every request goes through the guard operation it is given (R5.4).

import { CalendarError, type CalEvent, type EventTime } from '../../../calendar/types.ts';
import type { Failure, GateResponse } from '../../../types.ts';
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
} from '../../../time.ts';
import {
  cut,
  inTurns,
  MAX_FIELD,
  MAX_GUESTS,
  MAX_TEXT,
  over,
  ownTurn,
  readBound,
  TooManyEvents,
  TooMuchToRead,
} from './bounds.ts';
import type { Answer, ReadContext, Source as BlockSource } from '../../block.ts';
import { StoppedError } from '../../calendar-guard.ts';
import type { Settings } from '../../settings.ts';
import { schemas, type Request } from './operations.ts';
import type { ReadOnlyCalendar } from './write.ts';

/** More pages than this is refused: part of a calendar must never pass for all of it. */
export const MAX_PAGES = 20;
export const MAX_SLOTS = 5;

const NOT_CHECKED = "Guests' availability was not checked.";
const NONE_FOUND = 'No free time was found.';
const UNREADABLE = 'An event with unreadable times was counted as busy.';
const SOME_SHORTENED = 'Some long texts or guest lists were shortened.';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** The last instant that RFC 3339 can write. */
const LAST_MS = Date.UTC(9999, 11, 31, 23, 59, 59);

/**
 * Of the events of one `list_events` as they are sent: JSON inside the JSON of the message. The
 * client of the MCP SDK takes no message of more than 10 MiB and drops the connection.
 */
export const MAX_LIST_BYTES = 8 * 1024 * 1024;
/** Of a time or a zone. No real one is near it. */
const MAX_TIME = 64;
/** Of `list_events`. Writing times in a zone is slow, so others get a turn between this many. */
export const VIEWS_PER_TURN = 100;
/** Bytes of events written in one turn, if they are fewer than `VIEWS_PER_TURN`. */
const BYTES_PER_TURN = 500_000;

export type ReadRequest = Request<'list_events' | 'find_free_time'>;
type Reading = { result: Record<string, unknown>; note?: string };
type Source = BlockSource<ReadOnlyCalendar>;

export type Untrusted = {
  title: string;
  description: string;
  location: string;
  guestNames: string[];
};

export type EventView = {
  eventId: string;
  start: string;
  end: string;
  allDay: boolean;
  busy: boolean;
  solo: boolean;
  recurring: boolean;
  guestAddresses: string[];
  untrusted: Untrusted;
};

/** All events that overlap the range. Throws rather than return only some of them. */
export async function readAll(
  { reader, operation }: Source,
  timeMin: string,
  timeMax: string,
): Promise<CalEvent[]> {
  const events: CalEvent[] = [];
  let pageToken: string | undefined;
  const count = readBound();
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const query = { timeMin, timeMax, ...(pageToken ? { pageToken } : {}) };
    const page = await operation.run(() => reader.listEvents(query));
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

const TOO_MUCH_IN_RANGE =
  'There is too much in your calendar for that range to read at once, so none is shown. Ask for a shorter range.';
const NOT_READ: Partial<Record<Failure, string>> = {
  unreachable: 'Your calendar could not be reached. Try again later.',
  auth_expired: 'Access to your calendar has expired. It has to be connected again.',
  turned_down:
    'Your calendar turned the request down. Check the settings and your rights to this calendar.',
  try_again: 'Your calendar did not take the request just now. Try again later.',
  not_found: 'The calendar was not found. Check the settings.',
  too_large: TOO_MUCH_IN_RANGE,
  not_connected: 'No calendar is connected.',
};

/** A read, or why it failed. It throws for what it does not expect. */
export async function answerRead(
  request: ReadRequest,
  { actionId, settings, clock, source }: ReadContext<ReadOnlyCalendar>,
): Promise<Answer> {
  const failed = (reason: Failure, message: string, why?: string) => ({
    response: { status: 'failed' as const, actionId, reason, message },
    why,
  });
  if (settings.calendar.provider === 'none' || !source) {
    return failed('not_connected', NOT_READ.not_connected!);
  }
  const { operation } = source;
  let response: GateResponse;
  try {
    const reading: Reading = await (request.name === 'list_events'
      ? listEvents(source, request.args, settings.timezone)
      : findFreeTime(source, request.args, settings, clock.now()));
    operation.assertLive();
    response = { status: 'ok', actionId, ...reading };
  } catch (error) {
    // Errors are not repeated: they may hold calendar text or credentials.
    if (!operation.live || error instanceof StoppedError) {
      return failed('stopped', '"stop" ended this read. Nothing was changed.');
    }
    if (error instanceof TooMuchToRead) {
      return failed('internal_error', TOO_MUCH_IN_RANGE, 'too_much_to_read');
    }
    if (error instanceof TooManyEvents) {
      const message =
        'There are too many events in that range to read them all, so none are shown. Ask for a shorter range.';
      return failed('internal_error', message, 'too_many_events');
    }
    if (error instanceof CalendarError) {
      // A read with no reply changed nothing: to the user the calendar was not reached.
      const kind = error.kind === 'unknown_result' ? 'unreachable' : error.kind;
      const message = NOT_READ[kind];
      if (message) return failed(kind, message);
    }
    throw error;
  }
  return { response };
}
