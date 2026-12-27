// The text of an approval question (R3.2, R4.6). Pure. Every value that someone else could have
// written is on one line that starts with a gate label, between « and », with anything unseen
// made visible. So such a value cannot start a line, end early or pass for the gate's own words.

import type { Visibility } from '../calendar/types.ts';
import { formatRfc3339, parseRfc3339, weekdayOf, type Weekday } from '../time.ts';
import type { Approval, FrozenProposal } from './approvals.ts';
import type { Limited } from './limit.ts';

/** Telegram's limit for one message (unverified). A longer question is refused, never cut. */
export const MAX_MESSAGE_LENGTH = 4096;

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

/** What a proposal to create a cancelled event again says about who can see the copy. */
export type Restoring = {
  /** Sent with the copy. Missing for the calendar's default. */
  visibility?: Exclude<Visibility, 'default'>;
  /** Set if the cancelled event's own cannot be restored: the value, or null if none was kept. */
  visibilityLost?: { was: string | null };
};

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
  again?: 'changed' | 'busy';
  /** Set when the policy allows the change, and the limit is why the user is asked (R1A.2). */
  limited?: Limited;
};

/** Why a change is asked although the policy allows it. In gate words only, without a full stop. */
export function limitReason({ why, limit }: Limited): string {
  const the = `the limit of ${limit} ${limit === 1 ? 'change' : 'changes'} in 60 minutes without a code`;
  const cannot = `so it cannot check ${the}`;
  if (why === 'reached') return `${the} was reached`;
  if (why === 'count_unknown') {
    return `Inky's saved count of changes is missing, damaged or cannot be read, ${cannot}`;
  }
  if (why === 'clock_behind') {
    return `the computer's clock reads earlier than it did at an earlier count, ${cannot}`;
  }
  return `Inky could not save its count of changes, ${cannot}`;
}

/** What the owner can do, if the count is in doubt. */
const LIMIT_REMEDY: Record<Limited['why'], string> = {
  reached: '',
  count_unknown: ' Inky starts a new count once it has run for 60 minutes from noticing this.',
  clock_behind:
    ' Check the clock. Inky counts again once it is right, or once Inky has run for 60 minutes from noticing this.',
  not_saved: ' Check the disk.',
};

/** Stands for a question that cannot fit: longer than a message, so that it is never sent. */
const TOO_LONG = '-'.repeat(MAX_MESSAGE_LENGTH + 1);

/** More than this are counted, not listed. */
const MAX_OVERLAPS = 5;
/** Of an outside title where several are listed. */
const MAX_SHORT = 100;

/** Of a cancelled event that is created again (R8.2). */
export const NOT_RESTORED =
  'This makes a new copy of the event. Guest responses, reminders and similar extras are not restored.';

/** In gate words only, so that it can be told to the assistant. */
export const VISIBILITY_NOT_RESTORED =
  "The event's visibility could not be restored, so the copy is private. Check it in your calendar.";

/** For the user: this names a value the calendar had, which is outside text. */
export function visibilityLost({ was }: { was: string | null }): string {
  const why =
    was === null ? 'Inky did not record it' : `Inky does not know the value ${shortened(was)}`;
  return `Visibility: the cancelled event's cannot be restored, because ${why}. The copy is private.`;
}

const ASKED_AGAIN = {
  changed: 'the event was changed after you were asked',
  busy: 'another event now takes that time',
};

const actions: Record<FrozenProposal['action'], string> = {
  create_event: 'Create an event',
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

// Controls, direction marks and other invisible or blank characters (some are blank without
// Unicode saying so), the marks that enclose a value and those that look like them, the
// backslash, and combining marks piled high enough to cover another line.
const UNSEEN =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\uFFFC\u{13441}\u{13442}\u{16FE4}\u{1D159}\\«»‹›《》〈〉≪≫⋘⋙⟨⟩⟪⟫⧼⧽⪡⪢❬❭❮❯❰❱\u2329\u232A]|(?! )\p{Zs}|(?<=\p{M}{2})\p{M}/gu;

/** A backslash that was typed is doubled, so that it never reads as one of these escapes. */
const escaped = (character: string) =>
  character === '\\'
    ? '\\\\'
    : `\\u{${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}}`;

/** Outside text as it may appear in a message of the gate. */
export function shown(value: string): string {
  // Padding could push what follows onto a line of its own on a narrow screen.
  const spaced = value.replace(/^ +| +$| {2,}/g, (run) =>
    run.length === 1 ? '[1 space]' : `[${run.length} spaces]`,
  );
  return `«${spaced.replace(UNSEEN, escaped)}»`;
}

const optional = (value: string) => (value === '' ? 'none' : shown(value));

/** As `shown`, cut so that it takes at most `max` characters, and said to be cut. */
export function shortened(value: string, max: number = MAX_SHORT): string {
  if (value.length <= max && shown(value).length <= max) return shown(value);
  const characters = [...value.slice(0, 2 * max)];
  while (shown(characters.join('')).length > max) characters.pop();
  return `${shown(characters.join(''))} (shortened)`;
}

/** Everything but printable ASCII is spelled out, so that a look-alike letter stands out. */
const address = (value: string) => `«${value.replace(/[^\x21-\x7e]|[«»\\]/gu, escaped)}»`;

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

export function writeQuestion(
  approval: Pick<Approval, 'code' | 'proposal'>,
  context: QuestionContext,
  userTimeZone: string,
): string {
  const { code, proposal } = approval;
  const creates = proposal.action === 'create_event' || proposal.action === 'undo_cancel';
  const event = creates ? proposal : stored(context);
  const moves = proposal.action === 'move_event' || proposal.action === 'undo_move';
  const zone = 'timeZone' in proposal ? proposal.timeZone : userTimeZone;
  const times = 'start' in proposal ? proposal : stored(context);
  const guests = 'guests' in event ? event.guests : [];
  const incomplete = !creates && stored(context).guestsIncomplete === true;
  const organizer = creates ? undefined : stored(context).organizer;

  // Others decide how many guests there are, and writing them out is slow. An address never gets
  // shorter when written, so whether they can fit is known before anything is escaped.
  const least = guests.reduce((sum, { email }) => sum + 'Guest: «»\n'.length + email.length, 0);
  if (least > MAX_MESSAGE_LENGTH) return TOO_LONG;

  const before = [
    'Inky asks for your approval. Text between « and » is not from Inky.',
    ...(context.limited
      ? [
          `You are asked because ${limitReason(context.limited)}.${LIMIT_REMEDY[context.limited.why]}`,
        ]
      : []),
    ...(context.again
      ? [
          `Your earlier approval was not used, because ${ASKED_AGAIN[context.again]}. Nothing was changed. This is a new question.`,
        ]
      : []),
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

  const overlapLines = (listed: number) => {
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
  };

  const after: string[] = [];
  if (organizer !== undefined) {
    after.push(`Organizer (not you): ${organizer === '' ? 'unknown' : address(organizer)}`);
  }
  if (creates) {
    after.push(`Shown as: ${proposal.transparency === 'opaque' ? 'busy' : 'free'}`);
  }
  after.push(
    `Calendar: ${shown(proposal.calendarId)}`,
    `Messages to guests: ${proposal.sendUpdates === 'all' ? 'sent' : 'not sent'}`,
  );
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
  after.push(`Reply "yes ${code}" or "no ${code}" within 15 minutes.`);

  // Written once, not once for each try below: it is outside text and can be long.
  const location = optional(event.location);
  const assemble = (description: string, listed: number) =>
    [
      ...before,
      `Description: ${description}`,
      `Location: ${location}`,
      ...overlapLines(listed),
      ...after,
    ].join('\n');

  // Others can add overlapping events, so these give way first.
  let listed = Math.min(context.overlaps.length, MAX_OVERLAPS);
  // A stored description longer than a message is not escaped as a whole only to be cut.
  const long = !creates && event.description.length > MAX_MESSAGE_LENGTH;
  const whole = long ? '' : optional(event.description);
  let text = assemble(whole, listed);
  while (text.length > MAX_MESSAGE_LENGTH && listed > 0) {
    text = assemble(whole, --listed);
  }
  // A stored description is not sent again, so its start is enough. One to be sent is not cut.
  if (creates || (!long && text.length <= MAX_MESSAGE_LENGTH)) return text;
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
    if (cut(middle).length <= MAX_MESSAGE_LENGTH) fits = middle;
    else over = middle;
  }
  return cut(fits);
}
