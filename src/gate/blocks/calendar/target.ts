// The event that a change is about, read from the calendar right before it is used.

import type { CalEvent } from '../../../calendar/types.ts';
import { UNCHANGED } from '../../block.ts';
import type { Ruled } from '../../gate.ts';
import type { Settings } from '../../settings.ts';
import { oversized, ownTurn } from './bounds.ts';
import { instant, isAllDay, isSolo, writtenTime } from './event.ts';
import { lower } from './guests.ts';
import { failed, refused, type Problem } from './problems.ts';
import type { QuestionContext } from './question.ts';
import type { Source } from './read.ts';

export type Target = { event: CalEvent; start: string; end: string };

/** The stored event, if it is one Inky may change (R7.7, R7.8). */
export async function readTarget(
  { reader, operation }: Source,
  eventId: string,
  timeZone: string,
): Promise<Target | Problem> {
  const event = await operation.run(() => reader.getEvent(eventId));
  await ownTurn();
  operation.assertLive();
  if (!event || event.id !== eventId || event.status === 'cancelled') {
    return failed('not_found', `There is no such event. ${UNCHANGED}`);
  }
  if (event.recurringEventId !== undefined || event.recurrence?.length) {
    return refused('recurring', `Inky does not change recurring events. ${UNCHANGED}`);
  }
  if (isAllDay(event)) {
    return refused('all_day', `Inky does not change all-day events. ${UNCHANGED}`);
  }
  // Before any of it is compared, shown or stored.
  if (oversized(event)) {
    const message = `This event holds more text or more guests than Inky can compare and show, so Inky does not change it. Change it in your calendar yourself. ${UNCHANGED}`;
    return refused('unsupported_event', message);
  }
  const from = instant(event.start, timeZone);
  const to = instant(event.end, timeZone);
  const start = from === undefined ? undefined : writtenTime(from, timeZone);
  const end = to === undefined ? undefined : writtenTime(to, timeZone);
  if (event.eventType !== 'default' || start === undefined || end === undefined) {
    return refused('unsupported_event', `Inky cannot change this kind of event. ${UNCHANGED}`);
  }
  // Without one the change could not be tied to the event as read: "*" would match any.
  if (typeof event.etag !== 'string' || event.etag === '' || event.etag === '*') {
    const message = `The calendar gave no version of this event, so Inky cannot change it safely. ${UNCHANGED}`;
    return refused('unsupported_event', message);
  }
  return { event, start, end };
}

export const subjectOf = (event: CalEvent): Ruled['subject'] => (isSolo(event) ? 'solo' : 'others');

export function storedEvent(
  target: Target,
  settings: Settings,
): NonNullable<QuestionContext['event']> {
  const { event, start, end } = target;
  const listed = new Set(settings.guests.map(({ email }) => lower(email)));
  return {
    title: event.summary ?? '',
    description: event.description ?? '',
    location: event.location ?? '',
    start,
    end,
    guests: (event.attendees ?? [])
      .filter((guest) => guest.self !== true)
      .map((guest) => ({
        email: String(guest.email),
        flagged: !listed.has(lower(String(guest.email))),
      })),
    guestsIncomplete: event.attendeesOmitted === true,
    ...(event.organizer?.self === true ? {} : { organizer: event.organizer?.email ?? '' }),
  };
}
