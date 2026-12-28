// Creating, moving and cancelling events (R7.6-R7.12, R3.4). Nothing here holds the calendar
// connection: it gets an object that can only read, and whatever writes is handed a writer by the
// gate that allows one write.
//
// The same steps serve undo (`undo.ts`): build a proposal, then `perform` it directly or after
// "yes". Each create, move and cancel is recorded around its write, so that it can be undone.

import { createHash, randomBytes } from 'node:crypto';
import { CalendarError, type CalendarConnection, type CalEvent } from '../../../calendar/types.ts';
import type { Clock, Failure, GateResponse, Refusal } from '../../../types.ts';
import { formatRfc3339, parseRfc3339 } from '../../../time.ts';
import type { FrozenProposal, Proposal } from '../../approvals.ts';
import {
  cut,
  inTurns,
  MAX_FIELD,
  oversized,
  ownTurn,
  TooManyEvents,
  TooMuchToRead,
} from './bounds.ts';
import type { CalendarGuard, Operation } from '../../calendar-guard.ts';
import { StoppedError } from '../../calendar-guard.ts';
import { decide } from '../../decide.ts';
import type {
  AskRequest,
  AskUserResult,
  ConfigPaths,
  Executor,
  Prepared,
  Ruled,
} from '../../gate.ts';
import { limitRule, type Limited, type Place } from '../../limit.ts';
import type { LogEntry } from '../../log.ts';
import { limitReason, shortened, shown } from '../../message.ts';
import { span, summarise, type QuestionContext } from './question.ts';
import { loadPolicy, type Policy } from '../../policy.ts';
import { instant, interval, isAllDay, isBusy, isSolo, readAll } from './read.ts';
import type { OperationRequest } from '../../requests.ts';
import { loadSettings, type Settings } from '../../settings.ts';
import type { UndoStore } from './undo.ts';

export type ReadOnlyCalendar = Readonly<Pick<CalendarConnection, 'getEvent' | 'listEvents'>>;
export type OneWrite = Readonly<
  Pick<CalendarConnection, 'insertEvent' | 'patchEventTime' | 'deleteEvent'>
>;

export type WriteRequest = Extract<
  OperationRequest,
  { name: 'create_event' | 'move_event' | 'cancel_event' }
>;

export type Source = { calendar: ReadOnlyCalendar; operation: Operation };

/** What `runWrite` needs from the gate, for one request. */
export type WriteContext = {
  clock: Clock;
  policy: Policy;
  settings: Settings;
  /** Missing if no calendar is connected. */
  source?: Source;
  actionId: string;
  conversation?: string;
  /** Where changes are recorded for undo. Without one, nothing can be undone. */
  recorder?: UndoStore;
  /** False if the entry is not on disk. */
  log(entry: Omit<LogEntry, 'actionId' | 'conversation'>): boolean;
  /** Nothing if there is no chat to ask in. */
  ask(request: AskRequest, context: QuestionContext): Promise<AskUserResult | undefined>;
  /** Sends the user a message, without waiting for it. */
  tell(text: string): void;
  /** `Gate.sendDirect`. `what` is in gate words only. */
  send(
    what: string,
    ruled: Omit<Ruled, 'conversation'>,
    send: (writer: OneWrite) => Promise<GateResponse>,
  ): Promise<GateResponse>;
  stopped(): boolean;
  /** `CalendarGuard.requests`. */
  requests(): number;
  /** A place for one change without a code, within the limit of the policy (R1A). */
  take(): Place;
  /** By action: why a question was asked about a change the policy allows. */
  limited: Map<string, Limited>;
};

const MAX_LISTED = 5;
/** Of the title of an overlapping event, in a question, a note or a result. */
const MAX_OVERLAP_TITLE = 200;
const DAY_MS = 86_400_000;
/** The last instant that RFC 3339 can write. */
const LAST_MS = Date.UTC(9999, 11, 31, 23, 59, 59);
const ID_LETTERS = '0123456789abcdefghijklmnopqrstuv';

export const UNCHANGED = 'Nothing was changed.';
const NOT_UNDOABLE = 'Inky could not save what is needed to undo this, so it cannot be undone.';
const NOT_SAVED = `Inky could not save what it needs for undo. ${UNCHANGED} Check the disk.`;
const UNDO_FULL = `What Inky keeps to undo the changes of the last 24 hours has no room for this one. ${UNCHANGED} You can make this change in your calendar yourself.`;
/** A connection keeps the calendar it was made for, so a changed setting needs a new one. */
export const WRONG_CALENDAR =
  'The settings name another calendar than the one Inky is connected to. Restart Inky.';
const TOO_MUCH = `Your calendar holds too much at or around that event or time to read at once, so Inky could not check it. ${UNCHANGED} You can make this change in your calendar yourself.`;
const CALENDAR_FAILED: Record<Exclude<Failure, 'stopped' | 'internal_error'>, string> = {
  unreachable: `Your calendar could not be reached. ${UNCHANGED}`,
  auth_expired: `Access to your calendar has expired. It has to be connected again. ${UNCHANGED}`,
  turned_down: `Your calendar turned the request down. ${UNCHANGED} Check the settings and your rights to this calendar.`,
  try_again: `Your calendar did not take the request just now. ${UNCHANGED} Try again later.`,
  too_large: TOO_MUCH,
  not_found: `The event or the calendar was not found. ${UNCHANGED}`,
  conflict: `The event was changed just before, so nothing was changed.`,
  duplicate: `The calendar says this event is there already, so nothing new was created.`,
  unknown_result:
    'The change was sent but its result is unknown. Check your calendar. Inky will not try again.',
  not_connected: `No calendar is connected. ${UNCHANGED}`,
};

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

export const POLICY_REFUSES = refused('policy', `The policy does not allow this. ${UNCHANGED}`);
export const PAST_MESSAGE = `The start is in the past. ${UNCHANGED}`;
const PAST = refused('invalid_request', PAST_MESSAGE);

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

// Guests (R7.9).

type Guest = { email: string; flagged: boolean };
type Lookup =
  { ok: true; guests: Guest[] } | ({ ok: false; rule: 'guest_unknown' | 'guest_ambiguous' } & Ask);
type Ask = { message: string };

const lower = (value: string) => value.toLowerCase();

/** An address is taken as it is; a name must match exactly one address of the owner's list. */
export function lookUpGuests(asked: readonly string[], list: Settings['guests']): Lookup {
  const listed = new Set(list.map(({ email }) => lower(email)));
  const guests = new Map<string, Guest>();
  for (const guest of asked) {
    let email = guest;
    if (!guest.includes('@')) {
      const name = lower(guest.trim());
      const matches = new Map(
        list
          .filter((entry) => {
            const full = lower(entry.name.trim());
            return full === name || full.split(/\s+/)[0] === name;
          })
          .map((entry) => [lower(entry.email), entry]),
      );
      if (matches.size !== 1) {
        const rule = matches.size === 0 ? 'guest_unknown' : 'guest_ambiguous';
        const who =
          matches.size === 0
            ? `Nobody in your guest list matches ${shortened(guest)}.`
            : `${shortened(guest)} matches several people in your guest list: ${[
                ...matches.values(),
              ]
                .slice(0, MAX_LISTED)
                .map((entry) => `${shown(entry.name)} ${shown(entry.email)}`)
                .join(', ')}.`;
        return {
          ok: false,
          rule,
          message: `${who} Who is meant? Give the full name or the address. ${UNCHANGED}`,
        };
      }
      [email] = [...matches.values()].map((entry) => entry.email);
    }
    guests.set(lower(email), { email, flagged: !listed.has(lower(email)) });
  }
  return { ok: true, guests: [...guests.values()] };
}

// Times and events.

type Times = { start: string; end: string; from: number; to: number };

/** The times as they will be shown and sent: whole seconds, in the user's zone. */
function proposedTimes(
  args: { start: string; end: string },
  timeZone: string,
  now: Date,
): Times | Problem {
  const write = (value: string) => formatRfc3339(parseRfc3339(value)!, timeZone);
  const start = write(args.start);
  const end = write(args.end);
  const from = parseRfc3339(start)?.getTime();
  const to = parseRfc3339(end)?.getTime();
  if (from === undefined || to === undefined) {
    return refused('invalid_request', `That date is out of range. ${UNCHANGED}`);
  }
  if (to <= from) {
    return refused('invalid_request', `The end must be after the start. ${UNCHANGED}`);
  }
  if (from < now.getTime()) return PAST;
  return { start, end, from, to };
}

export type Target = { event: CalEvent; start: string; end: string };

/** RFC 3339 in the user's zone, or nothing if the year there cannot be written so. */
function writtenTime(ms: number, timeZone: string): string | undefined {
  const text = formatRfc3339(new Date(ms), timeZone);
  return parseRfc3339(text) ? text : undefined;
}

/** The stored event, if it is one Inky may change (R7.7, R7.8). */
export async function readTarget(
  { calendar, operation }: Source,
  eventId: string,
  timeZone: string,
): Promise<Target | Problem> {
  const event = await operation.run(() => calendar.getEvent(eventId));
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

const subjectOf = (event: CalEvent): Ruled['subject'] => (isSolo(event) ? 'solo' : 'others');

/** What must not change between the question and the action (R3.4). Guests' answers may. */
export function fingerprint(event: CalEvent, timeZone: string): string {
  const parts = [
    event.summary,
    event.description,
    event.location,
    instant(event.start, timeZone),
    instant(event.end, timeZone),
    (event.attendees ?? []).map((guest) => lower(String(guest.email))).sort(),
    event.attendeesOmitted === true,
    event.status,
    lower(event.organizer?.email ?? ''),
    event.organizer?.self === true,
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

type Found = { id: string; title: string; start?: string; end?: string };

/** `ids` holds every overlap, for R3.4. Only the first few are formatted, to be listed. */
export type Overlaps = { ids: string[]; listed: Found[] };

const NO_OVERLAPS: Overlaps = { ids: [], listed: [] };

/** For a question. */
const about = ({ ids, listed }: Overlaps) => ({ overlaps: listed, overlapCount: ids.length });

/** The busy events that share time with `times`, earliest first. */
export async function findOverlaps(
  source: Source,
  times: { from: number; to: number },
  timeZone: string,
  except?: string,
): Promise<Overlaps> {
  // Two days more on each side: the calendar may place an all-day event by another time zone.
  const events = await readAll(
    source,
    new Date(times.from - 2 * DAY_MS).toISOString(),
    new Date(Math.min(times.to + 2 * DAY_MS, LAST_MS)).toISOString(),
  );
  const busy = events.filter((event) => event.id !== except && isBusy(event));
  const timed = await inTurns(source.operation, busy, (event) => ({
    event,
    at: interval(event, timeZone),
  }));
  const overlapping = timed
    .filter(({ at }) => at.to > at.from && at.from < times.to && at.to > times.from)
    .sort((a, b) => (a.at.from < b.at.from ? -1 : a.at.from > b.at.from ? 1 : 0));
  return {
    ids: overlapping.map(({ event }) => event.id),
    // Writing a time in a zone is slow, and others decide how many events there are.
    listed: overlapping.slice(0, MAX_LISTED).map(({ event, at }) => {
      const start = at.unreadable ? undefined : writtenTime(at.from, timeZone);
      const end = at.unreadable ? undefined : writtenTime(at.to, timeZone);
      return {
        id: event.id,
        title: typeof event.summary === 'string' ? cut(event.summary, MAX_OVERLAP_TITLE) : '',
        ...(start && end ? { start, end } : {}),
      };
    }),
  };
}

/** For a note. Titles are outside text, so they are only in a note for the user's own chat. */
function overlapNote({ ids, listed }: Overlaps, timeZone: string, titles: boolean): string {
  if (ids.length === 0) return '';
  const each = listed.map((other) => {
    const time = span(other.start, other.end, timeZone);
    return titles ? `${shortened(other.title)}, ${time}` : time;
  });
  const more = ids.length - each.length;
  if (more > 0) each.push(`and ${more} more`);
  return `This overlaps: ${each.join('; ')}.`;
}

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

export const newEventId = () => [...randomBytes(26)].map((byte) => ID_LETTERS[byte % 32]).join('');

/**
 * The one write of a proposal. `etag` is that of the event as just read, so that a change since
 * then makes it fail. A `StoppedError` or anything unexpected is left to the gate.
 */
export async function perform(
  proposal: FrozenProposal,
  etag: string | undefined,
  writer: OneWrite,
  actionId: string,
  onWritten?: (event: CalEvent) => void,
): Promise<GateResponse> {
  const { eventId, sendUpdates } = proposal;
  try {
    let written: CalEvent | undefined;
    if (proposal.action === 'create_event' || proposal.action === 'undo_cancel') {
      const { timeZone, guests, visibility } = proposal;
      written = await writer.insertEvent(
        {
          id: eventId,
          summary: proposal.title,
          description: proposal.description,
          location: proposal.location,
          transparency: proposal.transparency,
          ...(visibility ? { visibility } : {}),
          start: { dateTime: proposal.start, timeZone },
          end: { dateTime: proposal.end, timeZone },
          ...(guests.length === 0 ? {} : { attendees: guests.map(({ email }) => ({ email })) }),
        },
        { sendUpdates },
      );
    } else if (proposal.action === 'move_event' || proposal.action === 'undo_move') {
      const { start, end, timeZone } = proposal;
      const options = { ifMatch: etag!, sendUpdates };
      written = await writer.patchEventTime(eventId, { start, end, timeZone }, options);
    } else {
      await writer.deleteEvent(eventId, { ifMatch: etag!, sendUpdates });
    }
    // A reply that holds no event, or another one, confirms nothing.
    const deletes = proposal.action === 'cancel_event' || proposal.action === 'undo_create';
    if (!deletes && written?.id !== eventId) throw new CalendarError('unknown_result');
    if (written) onWritten?.(written);
    const times = 'start' in proposal ? { start: proposal.start, end: proposal.end } : {};
    return { status: 'ok', actionId, result: { eventId, ...times } };
  } catch (error) {
    if (!(error instanceof CalendarError)) throw error;
    return { status: 'failed', actionId, reason: error.kind, message: CALENDAR_FAILED[error.kind] };
  }
}

export const withNote = (response: GateResponse, note: string): GateResponse => {
  if (note === '') return response;
  if (response.status === 'ok') {
    return { ...response, note: response.note ? `${response.note} ${note}` : note };
  }
  return { ...response, message: `${response.message} ${note}` };
};

/**
 * Call right before a write. What it returns says whether an error of that write means that nothing
 * went out: only a `StoppedError`, and only if the guard has let no request out since, counted as
 * the gate counts it.
 */
export function unsentSince(requests: () => number): (error: unknown) => boolean {
  const before = requests();
  return (error) => error instanceof StoppedError && requests() === before;
}

/**
 * True if the write failed and the guard let no request out meanwhile, so it was certainly not
 * sent. A connection asks the guard immediately before each request.
 */
export const failedUnsent = (response: GateResponse, noneOut: boolean): boolean =>
  noneOut && response.status === 'failed' && response.reason !== 'unknown_result';

/**
 * `perform` with the record for undo around it. `before` is the event as just read, for a move or a
 * cancel. If the record cannot be saved, nothing is sent (R8.1).
 */
async function performRecorded(
  recorder: UndoStore | undefined,
  proposal: FrozenProposal,
  before: CalEvent | undefined,
  timeZone: string,
  writer: OneWrite,
  actionId: string,
  requests: () => number,
  /** Called if it is certain that the write was not sent. */
  notSent?: () => void,
): Promise<GateResponse> {
  const record = recorder?.begin(actionId, proposal, before, timeZone);
  // "failed": after `send`, the gate takes no answer that says "refused".
  if (record === 'full' || (recorder && !record)) {
    notSent?.();
    return { actionId, ...failed('internal_error', record === 'full' ? UNDO_FULL : NOT_SAVED) };
  }
  let written: CalEvent | undefined;
  let response: GateResponse;
  const unsent = unsentSince(requests);
  const gone = requests();
  try {
    response = await perform(proposal, before?.etag, writer, actionId, (event) => {
      written = event;
    });
    // For example access that could not be renewed: the write itself was never let out.
    if (failedUnsent(response, requests() === gone)) notSent?.();
  } catch (error) {
    // The guard refused the write itself, so it never went out. Anything else is in doubt.
    const nothing = unsent(error);
    record?.({ sent: nothing ? 'nothing' : 'unknown' });
    if (nothing) notSent?.();
    throw error;
  }
  if (!record) return response;
  // Saving takes long if there are many records. Until then the record says "unknown".
  await ownTurn();
  if (response.status === 'ok') {
    return record({ sent: 'done', written }) ? response : withNote(response, NOT_UNDOABLE);
  }
  const unknown = response.status === 'failed' && response.reason === 'unknown_result';
  record({ sent: unknown ? 'unknown' : 'nothing' });
  return response;
}

type Drafted = {
  subject: Ruled['subject'];
  times?: Times;
  target?: Target;
  lookup?: Lookup;
};

/** Reads what the decision depends on (R1.5): the guest list to be sent, or the stored event. */
async function draft(request: WriteRequest, context: WriteContext): Promise<Drafted | Problem> {
  const { settings, source, clock } = context;
  const { timezone } = settings;
  if (request.name === 'create_event') {
    const times = proposedTimes(request.args, timezone, clock.now());
    if ('status' in times) return times;
    // Any guest at all, also the user's own address: the gate cannot know that it is theirs.
    const subject = request.args.guests.length === 0 ? 'solo' : 'others';
    return { subject, times, lookup: lookUpGuests(request.args.guests, settings.guests) };
  }
  let times: Times | undefined;
  if (request.name === 'move_event') {
    const proposed = proposedTimes(request.args, timezone, clock.now());
    if ('status' in proposed) return proposed;
    times = proposed;
  }
  const target = await readTarget(source!, request.args.eventId, timezone);
  if ('status' in target) return target;
  return { subject: subjectOf(target.event), times, target };
}

function propose(request: WriteRequest, drafted: Drafted, settings: Settings): Proposal {
  const { subject, times, target, lookup } = drafted;
  const sendUpdates = subject === 'solo' ? 'none' : 'all';
  const calendarId = settings.calendar.id;
  const timeZone = settings.timezone;
  if (request.name === 'create_event') {
    const { title, description = '', location = '' } = request.args;
    return {
      action: 'create_event',
      calendarId,
      eventId: newEventId(),
      title,
      description,
      location,
      guests: lookup?.ok ? lookup.guests : [],
      start: times!.start,
      end: times!.end,
      timeZone,
      transparency: 'opaque',
      sendUpdates,
    };
  }
  const { eventId } = request.args;
  const print = fingerprint(target!.event, timeZone);
  if (request.name === 'cancel_event') {
    return { action: 'cancel_event', calendarId, eventId, fingerprint: print, sendUpdates };
  }
  return {
    action: 'move_event',
    calendarId,
    eventId,
    oldStart: target!.start,
    oldEnd: target!.end,
    start: times!.start,
    end: times!.end,
    timeZone,
    fingerprint: print,
    sendUpdates,
  };
}

const PENDING =
  "Nothing has been changed yet. The question is in the user's approval chat and can be answered for 15 minutes.";

function notAsked(reason: string, stopped: boolean): Problem {
  if (reason === 'too_many_open') {
    const message = `Too many questions are waiting for an answer. ${UNCHANGED}`;
    return refused('too_many_open', message);
  }
  if (reason === 'log_unavailable') {
    return refused('log_unavailable', `The action log cannot be written. ${UNCHANGED}`);
  }
  if (stopped || reason === 'stopped') return refused('stopped', `Inky is stopped. ${UNCHANGED}`);
  if (reason === 'shutting_down') {
    const message = `Inky is shutting down, so the question was not sent. ${UNCHANGED}`;
    return refused('chat_unavailable', message);
  }
  if (reason === 'message_too_long') {
    const message = `The question is too long for the approval chat, so it was not asked. ${UNCHANGED}`;
    return refused('chat_unavailable', message);
  }
  if (reason === 'chat_unavailable') {
    const message = `The question could not be delivered to the user. ${UNCHANGED}`;
    return refused('chat_unavailable', message);
  }
  return refused('internal_error', `The question ended before it could be answered. ${UNCHANGED}`);
}

/** One request to create, move or cancel, after the schema, policy, settings and "stop". */
export async function runWrite(
  context: WriteContext,
  request: WriteRequest,
): Promise<GateResponse> {
  const { actionId, settings, source } = context;
  const action = request.name;
  const eventId = 'eventId' in request.args ? request.args.eventId : undefined;
  const note = (decision: LogEntry['decision'], rule: string, result?: string) =>
    context.log({ action, decision, rule, eventId, result });
  /** Ends a request that changes nothing, with its entry. */
  const end = (problem: Problem, rule: string = problem.reason): GateResponse => {
    note('refuse', rule);
    return { actionId, ...problem };
  };

  if (settings.calendar.provider === 'none' || !source) {
    return end(failed('not_connected', CALENDAR_FAILED.not_connected));
  }
  const { operation } = source;
  let proposal: Proposal;
  let question: ActionContext;
  let found = NO_OVERLAPS;
  let drafted: Drafted;
  let rule: string;
  let place: (Place & { ok: true }) | undefined;
  let limited: Limited | undefined;
  try {
    const first = await draft(request, context);
    if ('status' in first) return end(first);
    drafted = first;
    const decision = decide(context.policy, action, drafted.subject);
    if (decision.verdict === 'refuse') return end(POLICY_REFUSES, decision.rule);
    rule = decision.rule;
    const { lookup, times, target } = drafted;
    if (lookup && !lookup.ok) {
      note('refuse', lookup.rule);
      context.tell(lookup.message);
      return { status: 'needs_input', actionId, message: lookup.message };
    }
    if (decision.verdict === 'allow') {
      // No `await` between the decision and this (R1A.7).
      const taken = context.take();
      if (taken.ok) {
        place = taken;
        const unlogged = logAllowed(context, action, eventId, rule);
        if (unlogged) {
          place.giveBack();
          return unlogged;
        }
      } else {
        // The limit only ever turns "allow" into "ask" (R1A.10).
        limited = taken.limited;
        rule = limitRule(limited);
      }
    }
    if (times) found = await findOverlaps(source, times, settings.timezone, eventId);
    operation.assertLive();
    proposal = propose(request, drafted, settings);
    question = target ? { event: storedEvent(target, settings) } : {};
  } catch (error) {
    // Only reads can have failed here, so nothing was sent.
    place?.giveBack();
    const problem = readProblem(error, operation);
    if (!place) return end(problem);
    note('result', problem.status, problem.reason);
    return { actionId, ...problem };
  }

  if (!place) {
    return askFor(context, { action, eventId, rule, proposal, question, found, limited });
  }
  const { giveBack, within } = place;
  const before = drafted.target?.event;
  return runDirect(context, {
    action,
    subject: drafted.subject,
    within,
    eventId,
    proposal,
    question,
    found,
    giveBack,
    send: (writer) =>
      performRecorded(
        context.recorder,
        proposal,
        before,
        settings.timezone,
        writer,
        actionId,
        context.requests,
        giveBack,
      ),
  });
}

/** The decision to act without asking, on disk before anything more happens (R6.3). */
export function logAllowed(
  context: WriteContext,
  action: string,
  eventId: string | undefined,
  rule: string,
): GateResponse | undefined {
  if (context.log({ action, decision: 'allow', rule, eventId })) return undefined;
  const message = `The action log cannot be written, so this is refused. ${UNCHANGED}`;
  return { status: 'refused', actionId: context.actionId, reason: 'log_unavailable', message };
}

/** What a question says of the action itself; the overlaps are given beside it. */
export type ActionContext = Omit<QuestionContext, 'overlaps' | 'overlapCount'>;

/** The write of an action that needs no approval, and its result. */
export async function runDirect(
  context: WriteContext,
  write: {
    action: string;
    /** Of the event as last read, for the gate's last look at the policy. */
    subject: Ruled['subject'];
    within: Ruled['within'];
    eventId: string | undefined;
    proposal: Proposal;
    question: ActionContext;
    found: Overlaps;
    send: (writer: OneWrite) => Promise<GateResponse>;
    /** Gives back the place under the limit. Called here if the gate does not call `send`. */
    giveBack: () => void;
    /** Called once the send has returned, or the gate has refused to call it. */
    after?: () => void;
  },
): Promise<GateResponse> {
  const { actionId, settings } = context;
  const { action, eventId, proposal, question, found, send } = write;
  const what = summarise(proposal, { ...question, ...about(found) }, settings.timezone);
  // Made before the write: nothing that can throw may come between a write and its reply.
  const overlapping = overlapNote(found, settings.timezone, false);
  const overlaps = found.listed.map(({ id, title, start, end }) => ({
    // Outside text: a longer one is no ID that could be used.
    eventId: id.length <= MAX_FIELD ? id : '',
    start,
    end,
    untrusted: { title },
  }));
  let called = false;
  const { subject, within } = write;
  const ruled = { action, subject, eventId, within };
  let response = await context.send(what, ruled, (writer) => {
    called = true;
    return send(writer);
  });
  if (!called) write.giveBack();
  write.after?.();
  if (response.status === 'failed' && response.reason === 'unknown_result') {
    context.tell(`${what}: ${response.message}`);
  }
  const overlapCount = found.ids.length;
  if (response.status === 'ok' && overlapCount > 0) {
    response = withNote(
      { ...response, result: { ...response.result, overlapCount, overlaps } },
      overlapping,
    );
  }
  const result = 'reason' in response ? response.reason : response.status;
  const logged = context.log({
    action,
    decision: 'result',
    rule: response.status,
    result,
    eventId,
  });
  return logged ? response : withNote(response, 'The result could not be written to the log.');
}

/** Asks the user about a proposal. Nothing is changed by this. */
export async function askFor(
  context: WriteContext,
  asking: {
    action: string;
    eventId: string | undefined;
    rule: string;
    proposal: Proposal;
    question: ActionContext;
    found: Overlaps;
    /** Set if the limit is why the user is asked. */
    limited?: Limited;
  },
): Promise<GateResponse> {
  const { actionId } = context;
  const { action, eventId, rule, proposal, question, found, limited } = asking;
  if (limited) context.limited.set(actionId, limited);
  const withWhy = (start: string, message: string) =>
    limited ? `${start} because ${limitReason(limited)}. ${message}` : message;
  const asked = await context.ask(
    {
      actionId,
      conversation: context.conversation,
      rule,
      proposal,
      shownOverlapIds: found.ids,
    },
    { ...question, ...about(found), limited },
  );
  const notDelivered = (reason: string) => {
    const problem = notAsked(reason, context.stopped());
    return {
      actionId,
      ...problem,
      message: withWhy("This needs the user's approval", problem.message),
    };
  };
  // The gate has logged why a question it created did not stay open.
  if (!asked) {
    context.log({ action, decision: 'refuse', rule: 'no_chat', eventId });
    return notDelivered('chat_unavailable');
  }
  if (!asked.ok) return notDelivered(asked.reason);
  const { expiresAt } = asked.approval;
  const message = withWhy('The user is being asked', PENDING);
  return { status: 'pending_approval', actionId, expiresAt, message };
}

// After "yes".

export type ExecutorParts = {
  clock: Clock;
  guard: CalendarGuard;
  config?: ConfigPaths;
  /** Of the connection, if there is one. */
  calendarId?: string;
  ask: WriteContext['ask'];
  recorder?: UndoStore;
  undo?: UndoCheck;
  limited?: ReadonlyMap<string, Limited>;
  /** Told to the assistant with its next response: it has no other way to learn it. */
  tellAssistant(conversation: string | undefined, text: string): void;
};

/** The record and the event of an asked undo, as they are now (R8.4). */
export type UndoCheck = (
  actionId: string,
  source: Source,
  settings: Settings,
) => Promise<
  | Problem
  | {
      subject: Ruled['subject'];
      target?: Target;
      claim: () => Problem | null;
      send: (
        proposal: FrozenProposal,
        etag: string | undefined,
        writer: OneWrite,
      ) => Promise<GateResponse>;
    }
>;

const WHY = {
  changed: 'the event was changed after you were asked',
  busy: 'another event now takes that time',
};

/**
 * Checks the approved action again, against the policy, the settings and the calendar as they are
 * now (R2.5, R3.4). It only reads; the gate calls `send`.
 */
export function writeExecutor(parts: ExecutorParts): Executor {
  return async (approved, calendar): Promise<Prepared> => {
    const { actionId, conversation, proposal, shownOverlapIds } = approved;
    const stop = (problem: Problem): Extract<Prepared, { kind: 'stop' }> => ({
      kind: 'stop',
      response: {
        actionId,
        ...problem,
        message: `${problem.message} Its approval is used up.`,
      },
    });
    const { action } = proposal;
    const undoes = action.startsWith('undo_');
    const policy = loadPolicy(parts.config!.policyPath);
    if (!policy.ok) {
      const message = `The policy file is missing or invalid. ${UNCHANGED}`;
      return stop(refused('policy_invalid', message));
    }
    const loaded = loadSettings(parts.config!.settingsPath);
    if (!loaded.ok) {
      const message = `The settings file is missing or invalid. ${UNCHANGED}`;
      return stop(refused('settings_invalid', message));
    }
    const { settings } = loaded;
    const { timezone } = settings;
    if (settings.calendar.provider === 'none') {
      return stop(failed('not_connected', CALENDAR_FAILED.not_connected));
    }
    // The settings, the connection and the question must all name one calendar, before any read.
    const connected = parts.calendarId ?? proposal.calendarId;
    if (settings.calendar.id !== connected || proposal.calendarId !== connected) {
      return stop(refused('wrong_calendar', `${WRONG_CALENDAR} ${UNCHANGED}`));
    }

    const times =
      'start' in proposal
        ? {
            from: parseRfc3339(proposal.start)!.getTime(),
            to: parseRfc3339(proposal.end)!.getTime(),
          }
        : undefined;
    if (times && times.from < parts.clock.now().getTime()) return stop(PAST);

    const operation = parts.guard.operation();
    const source = { calendar, operation };
    let target: Target | undefined;
    let found = NO_OVERLAPS;
    let subject: Ruled['subject'];
    let undo: Exclude<Awaited<ReturnType<UndoCheck>>, Problem> | undefined;
    try {
      if (undoes) {
        if (!parts.undo) throw new Error('nothing to undo with');
        const checked = await parts.undo(actionId, source, settings);
        if ('status' in checked) return stop(checked);
        undo = checked;
        ({ subject, target } = checked);
      } else if (proposal.action === 'create_event') {
        subject = proposal.guests.length === 0 ? 'solo' : 'others';
      } else {
        const read = await readTarget(source, proposal.eventId, timezone);
        if ('status' in read) return stop(read);
        target = read;
        subject = subjectOf(target.event);
      }
      const decision = decide(policy.policy, action, subject);
      if (decision.verdict === 'refuse') return stop(POLICY_REFUSES);
      if (times) found = await findOverlaps(source, times, timezone, proposal.eventId);
      operation.assertLive();
    } catch (error) {
      return stop(readProblem(error, operation));
    }

    const print = target && fingerprint(target.event, timezone);
    const changed = 'fingerprint' in proposal && proposal.fingerprint !== print;
    const seen = new Set(shownOverlapIds);
    const busy = found.ids.some((id) => !seen.has(id));
    if (!changed && !busy) {
      const etag = target?.event.etag;
      // Made before the write: nothing that can throw may come between a write and its reply.
      const overlapping = overlapNote(found, timezone, true);
      const before = target?.event;
      const claim = undo?.claim;
      return {
        kind: 'send',
        subject,
        // Taken by the gate right before the send, so that a second undo finds it gone (R8.5).
        ...(claim
          ? {
              claim: () => {
                const problem = claim();
                return problem && stop(problem).response;
              },
            }
          : {}),
        send: async (writer) => {
          const response = undo
            ? await undo.send(proposal, etag, writer)
            : await performRecorded(
                parts.recorder,
                proposal,
                before,
                timezone,
                writer,
                actionId,
                () => parts.guard.requests,
              );
          if (response.status === 'ok') {
            return withNote(response, overlapping);
          }
          return withNote(response, 'Its approval is used up.');
        },
      };
    }

    // Ask again, about things as they are now (R3.4).
    const why = changed ? 'changed' : 'busy';
    const fresh = structuredClone(proposal) as Proposal;
    if (target && 'fingerprint' in fresh) {
      fresh.fingerprint = print!;
      fresh.sendUpdates = subject === 'solo' ? 'none' : 'all';
      if (fresh.action === 'move_event') {
        fresh.oldStart = target.start;
        fresh.oldEnd = target.end;
      }
    }
    operation.assertLive();
    const asked = await parts.ask(
      {
        actionId,
        conversation,
        rule: `ask_again.${why}`,
        proposal: fresh,
        shownOverlapIds: found.ids,
      },
      {
        ...about(found),
        again: why,
        limited: parts.limited?.get(actionId),
        ...(target ? { event: storedEvent(target, settings) } : {}),
      },
    );
    const first = `The approval did nothing and nothing was changed, because ${WHY[why]}.`;
    parts.tellAssistant(
      conversation,
      `For action ${actionId}: ${first} ${asked?.ok ? 'The user was asked again.' : 'The user could not be asked again.'}`,
    );
    if (asked?.ok) {
      const { expiresAt } = asked.approval;
      const message = `${first} A new question with a new code was sent.`;
      return {
        kind: 'stop',
        response: { status: 'pending_approval', actionId, expiresAt, message },
      };
    }
    const problem = notAsked(asked?.reason ?? 'chat_unavailable', false);
    return {
      kind: 'stop',
      response: { actionId, ...problem, message: `${first} ${problem.message}` },
    };
  };
}
