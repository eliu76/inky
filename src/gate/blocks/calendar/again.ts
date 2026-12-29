// What is looked at once more before something is written: the event about to be changed, and,
// before an event is made, the attempts whose result Inky never learned.

import { CalendarError } from '../../../calendar/types.ts';
import { parseRfc3339 } from '../../../time.ts';
import type { GateResponse } from '../../../types.ts';
import { StoppedError } from '../../calendar-guard.ts';
import { fingerprint } from './event.ts';
import type { FrozenProposal } from './operations.ts';
import { CALENDAR_FAILED, failed, type Problem } from './problems.ts';
import type { Source } from './read.ts';
import { readTarget, subjectOf, type Target } from './target.ts';
import { UNDO_WINDOW_MS, type UndoStore } from './undo-store.ts';

const CHANGED = failed('conflict', CALENDAR_FAILED.conflict);

/**
 * The event once more, right before it is changed (R3.4, R8.4). Anything but the same event, also
 * one that cannot be read, means that nothing may be sent.
 */
export function secondLook(
  actionId: string,
  source: Source,
  target: Target,
  timeZone: string,
  as: (problem: Problem) => GateResponse = (problem) => ({ actionId, ...problem }),
): () => Promise<GateResponse | null> {
  const print = fingerprint(target.event, timeZone);
  const subject = subjectOf(target.event);
  return async () => {
    try {
      const now = await readTarget(source, target.event.id, timeZone);
      const same =
        !('status' in now) &&
        fingerprint(now.event, timeZone) === print &&
        subjectOf(now.event) === subject;
      if (same) return null;
    } catch (error) {
      if (!(error instanceof CalendarError || error instanceof StoppedError)) throw error;
    }
    return as(CHANGED);
  };
}

/** What makes two events to be made the same one, beside the calendar. */
const sameness = (title: string, start: string, end: string, guests: readonly string[]) =>
  JSON.stringify([
    title,
    parseRfc3339(start)?.getTime(),
    parseRfc3339(end)?.getTime(),
    [...new Set(guests.map((guest) => guest.toLowerCase()))].sort(),
  ]);

/** Whether Inky never learned if this very event was made, within the last 24 hours (R7.14). */
export function mayBeMade(
  recorder: UndoStore | undefined,
  proposal: FrozenProposal,
  now: Date,
): boolean {
  if (proposal.action !== 'create_event') return false;
  const { calendarId, title, start, end, guests } = proposal;
  const emails = guests.map(({ email }) => email);
  const wanted = sameness(title, start, end, emails);
  return (recorder?.unlearned() ?? []).some(
    ({ asked, ...one }) =>
      asked !== undefined &&
      one.calendarId === calendarId &&
      // Not "at least 0": a clock set back must not let it go unasked.
      now.getTime() - one.at < UNDO_WINDOW_MS &&
      sameness(asked.title, asked.start, asked.end, asked.guests) === wanted,
  );
}
