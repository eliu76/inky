// What a question says of a calendar action (R3.2): every detail that will be sent.

import { formatRfc3339, parseRfc3339, weekdayOf, type Weekday } from '../../../time.ts';
import type { Approval } from '../../approvals.ts';
import type { Limited } from '../../limit.ts';
import {
  address,
  MAX_MESSAGE_LENGTH,
  shortened,
  shown,
  writeQuestion as frame,
  type Words,
} from '../../message.ts';
import { addsEvent, FROM_MAIL, type FrozenProposal } from './operations.ts';

/** The event as the calendar stores it, for a question whose proposal does not hold it. */
export type StoredEvent = {
  title: string;
  description: string;
  location: string;
  start: string;
  end: string;
  guests: readonly { email: string; flagged: boolean }[];
  /** True if the calendar did not give every guest. */
  guestsIncomplete?: boolean;
  /** Set only if the organizer is not the user; empty if unknown. */
  organizer?: string;
};

/** The times are missing if the calendar's could not be read. */
export type Overlap = { title: string; start?: string; end?: string };

/**
 * `event` is required for a move, a cancel and an undo of a create or move. Every time is
 * RFC 3339 with an offset, also for an all-day event that overlaps.
 */
export type QuestionContext = {
  /** The first of them suffice, if `overlapCount` says how many there are. */
  overlaps: readonly Overlap[];
  overlapCount?: number;
  event?: StoredEvent;
  /** Set when the user is asked a second time, and why (R3.4). */
  again?: 'changed' | 'busy' | 'unlearned';
  /** Set when the policy allows the change, and the limit is why the user is asked (R1A.2). */
  limited?: Limited;
};

/** More than this are counted, not listed. */
export const MAX_OVERLAPS = 5;

/** Of a cancelled event that is created again (R8.2). */
export const NOT_RESTORED =
  'This makes a new copy of the event. Guest responses, reminders and similar extras are not restored.';

/** In gate words only, so that it can be told to the assistant. */
export const VISIBILITY_NOT_RESTORED =
  "The event's visibility could not be restored, so the copy is private. Check it in your calendar.";

/** For the user: this names a value the calendar had, which is outside text. */
export function visibilityLost({ was }: { was: string | null }): string {
  const why =
    was === null
      ? 'Inky did not record it'
      : was === 'confidential'
        ? `Google's new service has no value "confidential"`
        : `Inky does not know the value ${shortened(was)}`;
  return `Visibility: the cancelled event's cannot be restored, because ${why}. The copy is private.`;
}

const ASKED_AGAIN = {
  changed: 'the event was changed after you were asked',
  busy: 'another event now takes that time',
  unlearned: 'Inky never learned whether the same event was made before',
};

const UNLEARNED =
  'Inky never learned whether this same event was made before, so it may now be made twice.';

const actions: Record<FrozenProposal['action'], string> = {
  create_event: 'Create an event',
  add_event_from_email: 'Create an event',
  move_event: 'Move an event',
  cancel_event: 'Cancel an event',
  undo_create: 'Undo: remove the event that was created',
  undo_move: 'Undo: move the event back',
  undo_cancel: 'Undo: create the cancelled event again',
};

const weekdays: Record<Weekday, string> = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday',
};

const optional = (value: string) => (value === '' ? 'none' : shown(value));

export function when(value: string, timeZone: string): string {
  const instant = parseRfc3339(value);
  if (!instant) throw new Error('not a time');
  const local = formatRfc3339(instant, timeZone);
  // A year past 9999 cannot be written: rather no time than a wrong one.
  if (!parseRfc3339(local)) throw new Error('not a time');
  const date = local.slice(0, 10);
  const time = local.slice(11, 19).replace(/:00$/, '');
  return `${weekdays[weekdayOf(date)]} ${date} ${time} (UTC${local.slice(19)})`;
}

/** The time of an overlapping event. It never throws: others decide what these hold. */
export function span(start: string | undefined, end: string | undefined, timeZone: string): string {
  try {
    if (start && end) return `${when(start, timeZone)} to ${when(end, timeZone)}`;
  } catch {
    // Said below.
  }
  return 'at an unreadable time';
}

/** For a question that did not fit. In gate words only. */
export function tooLongNotice(action: FrozenProposal['action']): string {
  return `Inky could not ask you about an action, because the question is too long for this chat. Action: ${actions[action]}. Nothing was changed. You can make this change in your calendar yourself.`;
}

function stored(context: QuestionContext): StoredEvent {
  if (!context.event) throw new Error('the question needs the stored event');
  return context.event;
}

/** One line in gate words only, for the list of open questions. */
export function summarise(
  proposal: FrozenProposal,
  context: QuestionContext,
  userTimeZone: string,
): string {
  const start = 'start' in proposal ? proposal.start : stored(context).start;
  const zone = 'timeZone' in proposal ? proposal.timeZone : userTimeZone;
  return `${actions[proposal.action]}, ${when(start, zone)}`;
}

/** The first `listed` of the overlapping events, and how many more there are. */
function overlapLines(context: QuestionContext, listed: number, zone: string): string[] {
  const count = context.overlapCount ?? context.overlaps.length;
  if (count === 0) return ['Overlaps: none'];
  const lines = context.overlaps.slice(0, listed).map((other) => {
    const time = span(other.start, other.end, zone);
    const title = other.title === '' ? 'none' : shortened(other.title);
    return `Overlap: ${time}, ${title}`;
  });
  const more = count - lines.length;
  if (more > 0) lines.push(`Overlaps: ${more} more, not listed`);
  return lines;
}

/** What follows the overlaps. `organizer` is set only if it is not the user; empty if unknown. */
function closingLines(proposal: FrozenProposal, organizer: string | undefined): string[] {
  const after: string[] = [];
  if (organizer !== undefined) {
    after.push(`Organizer (not you): ${organizer === '' ? 'unknown' : address(organizer)}`);
  }
  if (addsEvent(proposal) || proposal.action === 'undo_cancel') {
    after.push(`Shown as: ${proposal.transparency === 'opaque' ? 'busy' : 'free'}`);
  }
  after.push(
    `Calendar: ${shown(proposal.calendarId)}`,
    `Messages to guests: ${proposal.sendUpdates === 'all' ? 'sent' : 'not sent'}`,
  );
  if (addsEvent(proposal) && proposal.unlearned) after.push(UNLEARNED);
  if (proposal.action === 'add_event_from_email') {
    after.push(`${FROM_MAIL}. Inky cannot check who sent it.`);
    if (proposal.assumedEnd) after.push('Its length of 1 hour is assumed.');
  }
  if (proposal.action === 'undo_cancel') {
    const { visibility, visibilityLost: lost } = proposal;
    if (lost) after.push(visibilityLost(lost));
    else if (visibility) after.push(`Visibility: ${visibility}`);
    after.push(NOT_RESTORED);
  }
  // "none" only where the gate could tell that no one else attends.
  if (proposal.action.startsWith('undo_') && proposal.sendUpdates !== 'none') {
    after.push('Guests may be notified again.');
  }
  return after;
}

/** As `Words.details`. */
function details(
  proposal: FrozenProposal,
  context: QuestionContext,
  userTimeZone: string,
  room: number,
): string[] | undefined {
  const creates = addsEvent(proposal) || proposal.action === 'undo_cancel';
  const event = creates ? proposal : stored(context);
  const moves = proposal.action === 'move_event' || proposal.action === 'undo_move';
  const removes = proposal.action === 'cancel_event' || proposal.action === 'undo_create';
  const zone = 'timeZone' in proposal ? proposal.timeZone : userTimeZone;
  const times = 'start' in proposal ? proposal : stored(context);
  const guests = 'guests' in event ? event.guests : [];
  const incomplete = !creates && stored(context).guestsIncomplete === true;
  const organizer = creates ? undefined : stored(context).organizer;

  // Others decide how many guests there are, and writing them out is slow. An address never gets
  // shorter when written, so whether they can fit is known before anything is escaped.
  const least = guests.reduce((sum, { email }) => sum + 'Guest: «»\n'.length + email.length, 0);
  if (least > MAX_MESSAGE_LENGTH) return undefined;

  const before = [
    `Action: ${actions[proposal.action]}`,
    `Title: ${optional(event.title)}`,
    ...guests.map(
      (guest) => `Guest: ${address(guest.email)}${guest.flagged ? ' (not in your list)' : ''}`,
    ),
  ];
  if (incomplete) before.push('Guests: the full list is not available. There may be more.');
  else if (guests.length === 0) before.push('Guests: none');
  before.push(
    `Start: ${when(times.start, zone)}`,
    `End: ${when(times.end, zone)}`,
    `Time zone: ${zone}`,
  );
  if (moves) {
    before.push(
      `Old start: ${when(proposal.oldStart, zone)}`,
      `Old end: ${when(proposal.oldEnd, zone)}`,
    );
  }

  const after = closingLines(proposal, organizer);

  // Written once, not once for each try below: it is outside text and can be long.
  const location = optional(event.location);
  const assemble = (description: string, listed: number) => [
    ...before,
    `Description: ${description}`,
    `Location: ${location}`,
    // Where an event is only removed, none are looked for, so nothing is said of them.
    ...(removes ? [] : overlapLines(context, listed, zone)),
    ...after,
  ];
  const fitting = (lines: string[]) => lines.join('\n').length <= room;

  // Others can add overlapping events, so these give way first.
  let listed = Math.min(context.overlaps.length, MAX_OVERLAPS);
  // A stored description longer than a message is not escaped as a whole only to be cut.
  const long = !creates && event.description.length > MAX_MESSAGE_LENGTH;
  const whole = long ? '' : optional(event.description);
  let lines = assemble(whole, listed);
  while (!fitting(lines) && listed > 0) {
    lines = assemble(whole, --listed);
  }
  // A stored description is not sent again, so its start is enough. One to be sent is not cut.
  if (creates || (!long && fitting(lines))) return lines;
  const characters = [...event.description];
  const cut = (kept: number) =>
    assemble(
      `${shown(characters.slice(0, kept).join(''))} (${characters.length - kept} more characters left out)`,
      listed,
    );
  let fits = 0;
  let over = Math.min(characters.length, MAX_MESSAGE_LENGTH);
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);
    if (fitting(cut(middle))) fits = middle;
    else over = middle;
  }
  return cut(fits);
}

export const words: Words = {
  details,
  askedAgain: (context: QuestionContext) => context.again && ASKED_AGAIN[context.again],
  summary: summarise,
  tooLong: tooLongNotice,
};

export const writeQuestion = (
  approval: Pick<Approval, 'code' | 'proposal'>,
  context: QuestionContext,
  userTimeZone: string,
): string => frame(words, approval, context, userTimeZone);
