// Creating, moving and cancelling events (R7.6-R7.12): what one request reads, proposes and does.
// Nothing here holds the calendar connection: it gets an object that can only read, and whatever
// writes is handed a writer by the gate that allows one write.

import { formatRfc3339, parseRfc3339 } from '../../../time.ts';
import type { GateResponse } from '../../../types.ts';
import { UNCHANGED } from '../../block.ts';
import { decide } from '../../decide.ts';
import type { Ruled } from '../../gate.ts';
import type { Limited } from '../../limit.ts';
import type { LogEntry } from '../../log.ts';
import type { Settings } from '../../settings.ts';
import { mayBeMade, secondLook } from './again.ts';
import {
  askFor,
  questionContext,
  runDirect,
  takePlace,
  UNLEARNED_RULE,
  type TakenPlace,
  type WriteContext,
} from './carry-out.ts';
import { fingerprint, newEventId } from './event.ts';
import { lookUpGuests, type Lookup } from './guests.ts';
import type { Proposal, Request } from './operations.ts';
import { findOverlaps, NO_OVERLAPS } from './overlaps.ts';
import { performRecorded } from './perform.ts';
import {
  NOT_CONNECTED,
  PAST,
  POLICY_REFUSES,
  readProblem,
  refused,
  type Problem,
} from './problems.ts';
import type { QuestionContext } from './question.ts';
import { readTarget, subjectOf, type Target } from './target.ts';

export type WriteRequest = Request<'create_event' | 'move_event' | 'cancel_event'>;

type Times = { start: string; end: string; from: number; to: number };

/** The times as they will be shown and sent: whole seconds, in the user's zone. */
export function proposedTimes(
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
    return end(NOT_CONNECTED);
  }
  const { operation } = source;
  let proposal: Proposal;
  let question: QuestionContext;
  let found = NO_OVERLAPS;
  let drafted: Drafted;
  let rule: string;
  let place: TakenPlace | undefined;
  let limited: Limited | undefined;
  try {
    const first = await draft(request, context);
    if ('status' in first) return end(first);
    drafted = first;
    const decision = decide(context.policy, action, drafted.subject);
    if (decision.verdict === 'refuse') return end(POLICY_REFUSES, decision.rule);
    rule = decision.rule;
    proposal = propose(request, drafted, settings);
    // Looked at before a place is taken, and once more after the reads, during which an attempt
    // can have ended (R7.14).
    const repeats = () => mayBeMade(context.recorder, proposal, context.clock.now());
    let repeat = repeats();
    const { lookup, times, target } = drafted;
    if (lookup && !lookup.ok) {
      note('refuse', lookup.rule);
      context.tell(lookup.message);
      return { status: 'needs_input', actionId, message: lookup.message };
    }
    if (decision.verdict === 'allow') {
      const taken = takePlace(context, action, eventId, rule, repeat);
      if ('status' in taken) return taken;
      ({ place, limited, rule } = taken);
    }
    if (times) found = await findOverlaps(source, times, settings.timezone, eventId);
    operation.assertLive();
    repeat ||= repeats();
    if (repeat && proposal.action === 'create_event') {
      // An attempt that ended during the reads: the place is given up.
      if (place) {
        place.giveBack();
        place = undefined;
        rule = UNLEARNED_RULE;
      }
      proposal = { ...proposal, unlearned: true };
    }
    question = questionContext(target, found, settings);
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
    again: drafted.target && secondLook(actionId, source, drafted.target, settings.timezone),
    action,
    subject: drafted.subject,
    within,
    eventId,
    proposal,
    question,
    found,
    notCalled: giveBack,
    send: (writer) =>
      performRecorded(
        {
          actionId,
          proposal,
          before,
          timeZone: settings.timezone,
          recorder: context.recorder,
          requests: context.requests,
          notSent: giveBack,
        },
        writer,
      ),
  });
}
