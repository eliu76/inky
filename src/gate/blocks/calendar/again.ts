// What is looked at once more before something is written: the event about to be changed, and,
// before an event is made, the attempts whose result Inky never learned.

import { parseRfc3339 } from '../../../time.ts';
import type { GateResponse } from '../../../types.ts';
import { fingerprint } from './event.ts';
import { addsEvent, type FrozenProposal } from './operations.ts';
import { CALENDAR_FAILED, failed, readProblem, type Problem } from './problems.ts';
import type { Source } from './read.ts';
import { readTarget, subjectOf, type Target } from './target.ts';
import { attemptedAt, UNDO_WINDOW_MS, type UndoStore } from './undo-store.ts';

const CHANGED = failed('conflict', CALENDAR_FAILED.conflict);

/**
 * The event once more, right before it is changed (R3.4, R8.4). Anything but the same event means
 * that nothing may be sent, and so does a read that fails, which is told as what it is.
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
      return same ? null : as(CHANGED);
    } catch (error) {
      return as(readProblem(error, source.operation));
    }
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

/**
 * Whether Inky never learned if this very event was made, within the last 24 hours (R7.14). What
 * came from a mail counts only for another from a mail: else the assistant could confirm a guess of
 * its title by the question it then gets.
 */
export function mayBeMade(
  recorder: UndoStore | undefined,
  proposal: FrozenProposal,
  now: Date,
): boolean {
  if (!addsEvent(proposal)) return false;
  const mail = proposal.action === 'add_event_from_email';
  const { calendarId, title, start, end, guests } = proposal;
  const emails = guests.map(({ email }) => email);
  const wanted = sameness(title, start, end, emails);
  return (recorder?.unlearned() ?? []).some(
    ({ asked, ...one }) =>
      asked !== undefined &&
      (mail || !one.fromMail) &&
      one.calendarId === calendarId &&
      // Not "at least 0": a clock set back must not let it go unasked.
      now.getTime() - attemptedAt({ ...one, asked }) < UNDO_WINDOW_MS &&
      sameness(asked.title, asked.start, asked.end, asked.guests) === wanted,
  );
}
