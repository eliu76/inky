// What the assistant may ask of the calendar, and what Inky proposes to do there. Pure: whether a
// time is in the past, or an event exists, is checked where the clock and calendar are.

import { z } from 'zod';
import type { SendUpdates, Visibility } from '../../../calendar/types.ts';
import { DAY_MS, isDate, parseRfc3339 } from '../../../time.ts';
import type { DeepReadonly } from '../../approvals.ts';
import { id, OUTSIDE } from '../../block.ts';
import { guest } from '../../settings.ts';

const MAX_LIST_MS = 31 * DAY_MS;
/** Longer than any real RFC 3339 time, so that a huge fraction is never parsed. */
const MAX_TIME_LENGTH = 40;
/** Of a range of dates, both ends counted, so that a huge one cannot stall the gate. */
const MAX_DATES = 31;

const time = z
  .string()
  .max(MAX_TIME_LENGTH)
  .refine((value) => parseRfc3339(value) !== null);
const date = z.string().refine(isDate);

const millis = (value: string) => parseRfc3339(value)?.getTime() ?? Number.NaN;
const endsAfterStart = ({ start, end }: { start: string; end: string }) =>
  millis(end) > millis(start);

export const schemas = {
  list_guests: z.strictObject({}),
  list_events: z.strictObject({ from: time, to: time }).refine(({ from, to }) => {
    const length = millis(to) - millis(from);
    return length > 0 && length <= MAX_LIST_MS;
  }),
  find_free_time: z.strictObject({
    durationMinutes: z.int().min(5).max(480),
    range: z.discriminatedUnion('type', [
      z.strictObject({ type: z.literal('next_week') }),
      z.strictObject({ type: z.literal('dates'), from: date, to: date }).refine(({ from, to }) => {
        const days = (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;
        return days >= 1 && days <= MAX_DATES;
      }),
    ]),
  }),
  create_event: z
    .strictObject({
      title: z.string().min(1).max(200),
      start: time,
      end: time,
      guests: z.array(guest).max(20),
      description: z.string().max(1000).optional(),
      location: z.string().max(200).optional(),
    })
    .refine(endsAfterStart),
  move_event: z.strictObject({ eventId: id, start: time, end: time }).refine(endsAfterStart),
  cancel_event: z.strictObject({ eventId: id }),
};

type Name = keyof typeof schemas;
/** A request the schema took. */
export type Request<N extends Name> = {
  [K in N]: { name: K; args: z.infer<(typeof schemas)[K]> };
}[N];

/** The whole description of an event suggested from a mail. */
export const FROM_MAIL = 'Suggested from an email';
/** What the assistant gets as the title of such an event: the real one is taken from the mail. */
export const HIDDEN_TITLE = 'an event from your mail';

/** Also if something was added to it, as an editor of the calendar may do. */
export const isFromMail = (description: unknown): boolean =>
  typeof description === 'string' && description.includes(FROM_MAIL);

/** A proposal to make an event, as the assistant or the user asked. */
export const addsEvent = <P extends { action: string }>(
  proposal: P,
): proposal is P & { action: 'create_event' | 'add_event_from_email' } =>
  proposal.action === 'create_event' || proposal.action === 'add_event_from_email';

const TIMES = 'Times are RFC 3339 with an offset.';

export const descriptions: Record<Name, string> = {
  list_guests: "Lists the guests in the owner's guest list.",
  list_events: `Lists events in a range of at most 31 days. ${TIMES} ${OUTSIDE}`,
  find_free_time:
    "Finds free time next week, or between two dates at most 31 days apart. Guests' calendars are not checked.",
  create_event: `Creates an event. A guest is an address or a name from the guest list. The user may be asked first. ${TIMES} ${OUTSIDE}`,
  move_event: `Moves an event. The user may be asked first. ${TIMES} ${OUTSIDE}`,
  cancel_event: `Cancels an event. The user may be asked first. ${OUTSIDE}`,
};

const INVALID = 'The request is not valid.';

/** Why arguments that hold times were not taken (R7.7). */
const why =
  (fields: z.ZodType) =>
  (args: unknown): string => {
    const issue = fields.safeParse(args).error?.issues[0];
    if (!issue) return INVALID;
    // With no path and no other kind of fault, it is the comparison of the two times.
    if (issue.path.length === 0) {
      return issue.code === 'custom' ? 'The end must be after the start.' : INVALID;
    }
    const [field] = issue.path;
    if (field === 'start' || field === 'end') {
      if (!Object.hasOwn(args as object, field)) return `The ${field} is missing.`;
      return `The ${field} is not a real date and time with an offset.`;
    }
    return field === 'guests' ? 'A guest is not a valid address or name.' : INVALID;
  };

export const explain = {
  create_event: why(schemas.create_event),
  move_event: why(schemas.move_event),
};

/** What a proposal says about who can see the copy of a cancelled event. Only for `undo_cancel`. */
export type Restoring = {
  /** Sent with the copy. Missing for the calendar's default. */
  visibility?: Exclude<Visibility, 'default'>;
  /** Set if the cancelled event's own cannot be restored: the value, or null if none was kept. */
  visibilityLost?: { was: string | null };
};

/** An event to be made, with all of it. */
type NewEventProposal = {
  calendarId: string;
  eventId: string;
  title: string;
  description: string;
  location: string;
  guests: { email: string; flagged: boolean }[];
  start: string;
  end: string;
  timeZone: string;
  transparency: 'opaque' | 'transparent';
  sendUpdates: SendUpdates;
  /** Set if Inky never learned whether this very event was made before. Then it asks. */
  unlearned?: true;
} & Restoring;

/** Exactly what will be sent. */
export type Proposal =
  | ({ action: 'create_event' | 'undo_cancel' } & NewEventProposal)
  /** `assumedEnd` is set if the mail gave no end. */
  | ({ action: 'add_event_from_email'; assumedEnd?: true } & NewEventProposal)
  | {
      action: 'move_event' | 'undo_move';
      calendarId: string;
      eventId: string;
      oldStart: string;
      oldEnd: string;
      start: string;
      end: string;
      timeZone: string;
      fingerprint: string;
      sendUpdates: SendUpdates;
    }
  | {
      action: 'cancel_event' | 'undo_create';
      calendarId: string;
      eventId: string;
      fingerprint: string;
      sendUpdates: SendUpdates;
    };

export type FrozenProposal = DeepReadonly<Proposal>;
