// What keeps outside text from delaying "stop": each text and each read is bounded before it is
// worked through, and long work gives turns of the event loop away.

import type { CalEvent } from '../../../calendar/types.ts';
import type { Operation } from '../../calendar-guard.ts';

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
 * Of the file of undo records, which is written whole at each change. Real records take a few KB
 * each, so this holds far more than a day of them.
 */
export const MAX_UNDO_BYTES = 8 * 1024 * 1024;
/** Events whose times are worked out in one turn. */
const TIMES_PER_TURN = 500;

export class TooManyEvents extends Error {}
/** Few enough events, but too much in them. */
export class TooMuchToRead extends Error {}

export const over = (value: unknown, max: number) =>
  typeof value === 'string' && value.length > max;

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
export function readBound() {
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
