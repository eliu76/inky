// Undo (R8): reversing one of the changes that `undo-store.ts` keeps. What a record holds of an event
// is outside text. It goes to the calendar and to the question, and never into the log, a message or
// a response.

import { parseRfc3339 } from '../../../time.ts';
import type { GateResponse } from '../../../types.ts';
import { UNCHANGED } from '../../block.ts';
import { decide } from '../../decide.ts';
import type { Ruled } from '../../gate.ts';
import type { Limited } from '../../limit.ts';
import type { Settings } from '../../settings.ts';
import { secondLook } from './again.ts';
import type { UndoCheck } from './approved.ts';
import { ownTurn } from './bounds.ts';
import {
  askFor,
  questionContext,
  runDirect,
  takePlace,
  type TakenPlace,
  type WriteContext,
} from './carry-out.ts';
import { fingerprint, isSolo, newEventId } from './event.ts';
import { notListed } from './guests.ts';
import { schemas, type FrozenProposal, type Proposal, type Restoring } from './operations.ts';
import { findOverlaps, NO_OVERLAPS } from './overlaps.ts';
import { perform, unsentSince, withNote, type OneWrite } from './perform.ts';
import {
  NOT_CONNECTED,
  PAST,
  POLICY_REFUSES,
  readProblem,
  refused,
  type Problem,
} from './problems.ts';
import {
  NOT_RESTORED,
  VISIBILITY_NOT_RESTORED,
  visibilityLost,
  type QuestionContext,
} from './question.ts';
import type { Source } from './read.ts';
import { readTarget, type Target } from './target.ts';
import type { UndoRecord, UndoStore } from './undo-store.ts';

const changed = (what: string) =>
  refused('event_changed', `${what}, so Inky does not undo this. ${UNCHANGED}`);

const isAddress = (value: string) =>
  value.includes('@') && schemas.create_event.shape.guests.element.safeParse(value).success;

type Inspected = { subject: Ruled['subject']; target?: Target };

/**
 * Whether the calendar still is as the action left it (R8.4), and who it involves. A fixed limit
 * comes first: `policy.yaml` cannot allow what could not truly be restored (R8.3).
 */
async function inspect(
  entry: UndoRecord,
  source: Source,
  settings: Settings,
): Promise<Inspected | Problem> {
  if (entry.calendarId !== settings.calendar.id) {
    return refused(
      'wrong_calendar',
      `That change was made in another calendar than the one in the settings. ${UNCHANGED}`,
    );
  }
  if (entry.kind === 'cancel') {
    if (!entry.organizerIsUser) {
      return refused(
        'cannot_restore',
        `Inky cannot truly restore this event, because you did not organize it or its organizer is unknown. ${UNCHANGED}`,
      );
    }
    if (!entry.before!.guestsComplete || !entry.before!.guests.every(isAddress)) {
      return refused(
        'cannot_restore',
        `Inky cannot truly restore this event, because it does not have the full guest list. ${UNCHANGED}`,
      );
    }
    const { reader, operation } = source;
    const event = await operation.run(() => reader.getEvent(entry.eventId));
    operation.assertLive();
    if (event && event.status !== 'cancelled') {
      return changed('The cancelled event is on your calendar again');
    }
    // The copy is a create, so any guest it would invite involves others (R1.5).
    const others = entry.involvedOthers || entry.before!.guests.length > 0;
    return { subject: others ? 'others' : 'solo' };
  }
  const target = await readTarget(source, entry.eventId, settings.timezone);
  if ('status' in target) {
    return target.reason === 'not_found'
      ? changed('The event is no longer on your calendar')
      : target;
  }
  if (fingerprint(target.event, settings.timezone) !== entry.after) {
    return changed(
      "The event was changed after Inky's action (its title, description, location, time, guests, status or organizer)",
    );
  }
  const others = entry.involvedOthers || !isSolo(target.event);
  return { subject: others ? 'others' : 'solo', target };
}

/** The visibility of a copy. Where the old one cannot be restored, the copy shows the least. */
function restoring(was: string | undefined): Restoring {
  if (was === 'default') return {};
  if (was === 'public' || was === 'private') return { visibility: was };
  // "confidential" too: what Google offers now for making an event has no such value.
  return { visibility: 'private', visibilityLost: { was: was ?? null } };
}

function propose(entry: UndoRecord, found: Inspected, settings: Settings): Proposal {
  const { calendarId, eventId } = entry;
  const sendUpdates = found.subject === 'solo' ? 'none' : 'all';
  if (entry.kind === 'create') {
    return {
      action: 'undo_create',
      calendarId,
      eventId,
      fingerprint: entry.after!,
      sendUpdates,
    };
  }
  const before = entry.before!;
  if (entry.kind === 'move') {
    return {
      action: 'undo_move',
      calendarId,
      eventId,
      oldStart: found.target!.start,
      oldEnd: found.target!.end,
      start: before.start,
      end: before.end,
      timeZone: before.timeZone,
      fingerprint: entry.after!,
      sendUpdates,
    };
  }
  const flagged = notListed(settings.guests);
  const { title, description, location, start, end, timeZone, transparency } = before;
  return {
    action: 'undo_cancel',
    calendarId,
    // A new copy: the old event's ID stays taken.
    eventId: newEventId(),
    title,
    description,
    location,
    guests: before.guests.map((email) => ({ email, flagged: flagged(email) })),
    start,
    end,
    timeZone,
    transparency,
    ...restoring(before.visibility),
    sendUpdates,
  };
}

/** The one write of a claimed undo, and what becomes of the claim. */
async function performUndo(
  store: UndoStore,
  undo: {
    actionId: string;
    /** The action it undoes. */
    original: string;
    proposal: FrozenProposal;
    etag: string | undefined;
    requests: () => number;
    /** Called if it is certain that the write was not sent. */
    notSent?: () => void;
  },
  writer: OneWrite,
): Promise<GateResponse> {
  const { actionId, original, proposal, etag, requests, notSent } = undo;
  let response: GateResponse;
  const unsent = unsentSince(requests);
  try {
    response = await perform(proposal, etag, writer, actionId);
    if (unsent.answered(response)) notSent?.();
  } catch (error) {
    // The guard refused the write itself, so it never went out. Anything else is in doubt.
    if (unsent.threw(error)) {
      store.release(original);
      notSent?.();
    }
    store.settled(original);
    throw error;
  }
  // As for a change: the claim stays taken until this is saved.
  await ownTurn();
  store.settled(original);
  if (response.status !== 'ok') {
    if (response.status === 'failed' && response.reason !== 'unknown_result') {
      store.release(original);
    }
    return response;
  }
  store.spend(original);
  const done = { ...response, result: { ...response.result, undone: original } };
  if (proposal.action !== 'undo_cancel') return done;
  const lost = proposal.visibilityLost;
  const noted = withNote(done, NOT_RESTORED);
  return lost ? withNote(noted, VISIBILITY_NOT_RESTORED) : noted;
}

/** For the check after "yes". `targets` says which action each asked undo means. */
export function undoCheck(
  store: UndoStore,
  targets: ReadonlyMap<string, string>,
  requests: () => number,
): UndoCheck {
  return async (actionId, source, settings) => {
    const original = targets.get(actionId);
    if (original === undefined) throw new Error('an undo that was not asked for');
    const entry = store.choose(original);
    if ('status' in entry) return entry;
    const found = await inspect(entry, source, settings);
    if ('status' in found) return found;
    return {
      ...found,
      claim: () => store.claim(original),
      send: (proposal, etag, writer) =>
        performUndo(store, { actionId, original, proposal, etag, requests }, writer),
    };
  };
}

/** One request to undo, after the schema, policy, settings and "stop". */
export async function runUndo(
  context: WriteContext,
  named: string | undefined,
  store: UndoStore,
  targets: Map<string, string>,
): Promise<GateResponse> {
  const { actionId, settings, source, clock } = context;
  let action = 'undo';
  let eventId: string | undefined;
  /** Ends a request that changes nothing, with its entry. */
  const end = (problem: Problem, rule: string = problem.reason): GateResponse => {
    context.log({ action, decision: 'refuse', rule, eventId });
    return { actionId, ...problem };
  };

  if (settings.calendar.provider === 'none' || !source) {
    return end(NOT_CONNECTED);
  }
  const entry = store.choose(named);
  if ('status' in entry) return end(entry);
  action = `undo_${entry.kind}`;
  eventId = entry.eventId;

  const { operation } = source;
  let found: Inspected;
  let proposal: Proposal;
  let question: QuestionContext;
  let overlaps = NO_OVERLAPS;
  let rule: string;
  let place: TakenPlace | undefined;
  let limited: Limited | undefined;
  try {
    const inspected = await inspect(entry, source, settings);
    if ('status' in inspected) return end(inspected);
    found = inspected;
    const decision = decide(context.policy, action, found.subject);
    if (decision.verdict === 'refuse') return end(POLICY_REFUSES, decision.rule);
    rule = decision.rule;
    proposal = propose(entry, found, settings);
    let times: { from: number; to: number } | undefined;
    if ('start' in proposal) {
      const from = parseRfc3339(proposal.start)!.getTime();
      if (from < clock.now().getTime()) {
        return end(PAST);
      }
      times = { from, to: parseRfc3339(proposal.end)!.getTime() };
    }
    if (decision.verdict === 'allow') {
      const taken = takePlace(context, action, eventId, rule);
      if ('status' in taken) return taken;
      ({ place, limited, rule } = taken);
    }
    if (times) overlaps = await findOverlaps(source, times, settings.timezone, entry.eventId);
    operation.assertLive();
    question = questionContext(found.target, overlaps, settings);
  } catch (error) {
    // Only reads can have failed here, so nothing was sent.
    place?.giveBack();
    const problem = readProblem(error, operation);
    if (!place) return end(problem);
    context.log({ action, decision: 'result', rule: problem.status, eventId });
    return { actionId, ...problem };
  }

  if (!place) {
    targets.set(actionId, entry.actionId);
    const asking = { action, eventId, rule, proposal, question, found: overlaps, limited };
    return askFor(context, asking);
  }
  const { giveBack, within } = place;
  const etag = found.target?.event.etag;
  return runDirect(context, {
    action,
    subject: found.subject,
    again: found.target && secondLook(actionId, source, found.target, settings.timezone),
    within,
    // Taken by the gate right before the send, as after a "yes" (R8.5).
    claim: () => {
      const taken = store.claim(entry.actionId);
      return taken && { actionId, ...taken };
    },
    eventId,
    proposal,
    question,
    found: overlaps,
    send: async (writer) => {
      const response = await performUndo(
        store,
        {
          actionId,
          original: entry.actionId,
          proposal,
          etag,
          requests: context.requests,
          notSent: giveBack,
        },
        writer,
      );
      // No question was asked, which would have named it.
      const lost = proposal.action === 'undo_cancel' ? proposal.visibilityLost : undefined;
      if (lost && response.status === 'ok') context.tell(visibilityLost(lost));
      return response;
    },
    // Nothing was claimed, and another undo's claim is not this one's to give back.
    notCalled: giveBack,
  });
}
