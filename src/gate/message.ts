// The text of an approval question (R3.2, R4.6). Pure. Every value that someone else could have
// written is on one line that starts with a gate label, between « and », with anything unseen
// made visible. So such a value cannot start a line, end early or pass for the gate's own words.

import { formatRfc3339, parseRfc3339, weekdayOf, type Weekday } from '../time.ts';
import type { Approval, FrozenProposal } from './approvals.ts';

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

export type Overlap = { title: string; start: string; end: string };

/**
 * `event` is required for a move, a cancel and an undo of a create or move. Every time is
 * RFC 3339 with an offset, also for an all-day event that overlaps.
 */
export type QuestionContext = { overlaps: readonly Overlap[]; event?: StoredEvent };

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

/** Everything but printable ASCII is spelled out, so that a look-alike letter stands out. */
const address = (value: string) => `«${value.replace(/[^\x21-\x7e]|[«»\\]/gu, escaped)}»`;

function when(value: string, timeZone: string): string {
  const instant = parseRfc3339(value);
  if (!instant) throw new Error('not a time');
  const local = formatRfc3339(instant, timeZone);
  const date = local.slice(0, 10);
  const time = local.slice(11, 19).replace(/:00$/, '');
  return `${weekdays[weekdayOf(date)]} ${date} ${time} (UTC${local.slice(19)})`;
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

  const lines = [
    'Inky asks for your approval. Text between « and » is not from Inky.',
    `Action: ${actions[proposal.action]}`,
    `Title: ${optional(event.title)}`,
    ...guests.map(
      (guest) => `Guest: ${address(guest.email)}${guest.flagged ? ' (not in your list)' : ''}`,
    ),
  ];
  if (incomplete) lines.push('Guests: the full list is not available. There may be more.');
  else if (guests.length === 0) lines.push('Guests: none');
  lines.push(
    `Start: ${when(times.start, zone)}`,
    `End: ${when(times.end, zone)}`,
    `Time zone: ${zone}`,
  );
  if (moves) {
    lines.push(
      `Old start: ${when(proposal.oldStart, zone)}`,
      `Old end: ${when(proposal.oldEnd, zone)}`,
    );
  }
  lines.push(
    `Description: ${optional(event.description)}`,
    `Location: ${optional(event.location)}`,
    ...(context.overlaps.length === 0
      ? ['Overlaps: none']
      : context.overlaps.map(
          (other) =>
            `Overlap: ${when(other.start, zone)} to ${when(other.end, zone)}, ${optional(other.title)}`,
        )),
  );
  if (organizer !== undefined) {
    lines.push(`Organizer (not you): ${organizer === '' ? 'unknown' : address(organizer)}`);
  }
  if (creates) {
    lines.push(`Shown as: ${proposal.transparency === 'opaque' ? 'busy' : 'free'}`);
  }
  lines.push(
    `Calendar: ${shown(proposal.calendarId)}`,
    `Messages to guests: ${proposal.sendUpdates === 'all' ? 'sent' : 'not sent'}`,
  );
  if (proposal.action === 'undo_cancel') {
    lines.push(
      'This makes a new copy of the event. Guest responses, reminders and similar extras are not restored.',
    );
  }
  if (proposal.action.startsWith('undo_')) lines.push('Guests may be notified again.');
  lines.push(`Reply "yes ${code}" or "no ${code}" within 15 minutes.`);
  return lines.join('\n');
}
