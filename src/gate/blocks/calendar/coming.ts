// Which events are due for a reminder (R62, R63.1 to R63.3). Pure. The fields of an event are
// outside text.

import { createHash } from 'node:crypto';
import type { CalEvent } from '../../../calendar/types.ts';
import { formatRfc3339, isNight } from '../../../time.ts';
import { earlierFirst, instant, isAllDay, isDeclined, text } from './event.ts';

/** What is kept of an event that can have a reminder. */
export type Coming = {
  /** The SHA-256 of the event's identifier. */
  event: string;
  start: number;
  title: string;
  place: string;
};

/**
 * The user's own event, or one the user said "yes" or "maybe" to. Anyone can send an invitation,
 * so one without such an answer is left out, also if it names no guest.
 */
const isTaken = (event: CalEvent) =>
  event.organizer?.self === true ||
  (event.attendees ?? []).some(
    (guest) =>
      guest.self === true &&
      (guest.responseStatus === 'accepted' || guest.responseStatus === 'tentative'),
  );

export function qualifying(events: CalEvent[], zone: string): Coming[] {
  return events.flatMap((event) => {
    if (event.status === 'cancelled' || event.eventType === 'workingLocation') return [];
    if (isAllDay(event) || isDeclined(event) || !isTaken(event)) return [];
    const start = instant(event.start, zone);
    if (start === undefined) return [];
    return {
      event: createHash('sha256').update(text(event.id)).digest('hex'),
      start,
      title: text(event.summary),
      place: text(event.location),
    };
  });
}

/**
 * Those to announce at `now`, by start. A time at or before the latest "start" is dropped (R67.2);
 * without that time nothing is due. Whether one was announced already is not asked here.
 */
export function due(
  coming: Coming[],
  now: Date,
  minutes: number,
  zone: string,
  startedAt: number | undefined,
): Coming[] {
  if (startedAt === undefined || isNight(formatRfc3339(now, zone).slice(11, 16))) return [];
  const ms = now.getTime();
  return coming
    .filter(({ start }) => {
      const at = start - minutes * 60_000;
      return at <= ms && at > startedAt && ms < start;
    })
    .sort((a, b) => earlierFirst(a.start, b.start));
}
