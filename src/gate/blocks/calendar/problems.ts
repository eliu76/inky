// Why the calendar block does not do something, in gate words, and what each fault of the calendar
// is called. None of it repeats an error: that may hold calendar text or credentials.

import { CalendarError } from '../../../calendar/types.ts';
import type { Failure, Refusal } from '../../../types.ts';
import { UNCHANGED } from '../../block.ts';
import { StoppedError, type Operation } from '../../calendar-guard.ts';
import { TooManyEvents, TooMuchToRead } from './bounds.ts';

export type Problem =
  | { status: 'refused'; reason: Refusal; message: string }
  | { status: 'failed'; reason: Failure; message: string };

export const refused = (reason: Refusal, message: string): Problem => ({
  status: 'refused',
  reason,
  message,
});

export const failed = (reason: Failure, message: string): Problem => ({
  status: 'failed',
  reason,
  message,
});

/** A connection keeps the calendar it was made for, so a changed setting needs a new one. */
export const WRONG_CALENDAR =
  'The settings name another calendar than the one Inky is connected to. Restart Inky.';

const TOO_MUCH = `Your calendar holds too much at or around that event or time to read at once, so Inky could not check it. ${UNCHANGED} You can make this change in your calendar yourself.`;

export const CALENDAR_FAILED: Record<Exclude<Failure, 'stopped' | 'internal_error'>, string> = {
  unreachable: `Your calendar could not be reached. ${UNCHANGED}`,
  auth_expired: `Access to your calendar has expired. It has to be connected again. ${UNCHANGED}`,
  turned_down: `Your calendar turned the request down. ${UNCHANGED} Check the settings and your rights to this calendar.`,
  try_again: `Your calendar did not take the request just now. ${UNCHANGED} Try again later.`,
  too_large: TOO_MUCH,
  not_found: `The event or the calendar was not found. ${UNCHANGED}`,
  conflict: `The event was changed just before, so nothing was changed.`,
  duplicate: `The calendar says this event is there already, so nothing new was created.`,
  needs_approval:
    'Google wants its own confirmation for this, so nothing was changed. Do it in your calendar yourself.',
  unknown_result:
    'The change was sent but its result is unknown. Check your calendar. Inky will not try again.',
  not_connected: `No calendar is connected. ${UNCHANGED}`,
};

export const POLICY_REFUSES = refused('policy', `The policy does not allow this. ${UNCHANGED}`);

export const PAST = refused('invalid_request', `The start is in the past. ${UNCHANGED}`);

export const NOT_CONNECTED = failed('not_connected', CALENDAR_FAILED.not_connected);

/** A failure of a read, which changed nothing. Anything unexpected is thrown on. */
export function readProblem(error: unknown, operation: Operation): Problem {
  if (!operation.live || error instanceof StoppedError) {
    return failed('stopped', `"stop" ended this before it was sent. ${UNCHANGED}`);
  }
  if (error instanceof TooMuchToRead) return failed('internal_error', TOO_MUCH);
  if (error instanceof TooManyEvents) {
    return failed('internal_error', `There are too many events around that time. ${UNCHANGED}`);
  }
  if (error instanceof CalendarError) {
    const kind = error.kind === 'unknown_result' ? 'unreachable' : error.kind;
    return failed(kind, CALENDAR_FAILED[kind]);
  }
  throw error;
}
