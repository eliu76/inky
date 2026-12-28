// Undo (R8): reversing one of the changes that `undo-store.ts` keeps. What a record holds of an event
// is outside text. It goes to the calendar and to the question, and never into the log, a message or
// a response.

import { parseRfc3339 } from '../../../time.ts';
import type { GateResponse } from '../../../types.ts';
import { UNCHANGED } from '../../block.ts';
import { decide } from '../../decide.ts';
import type { Ruled } from '../../gate.ts';
import { limitRule, type Limited, type Place } from '../../limit.ts';
import type { Settings } from '../../settings.ts';
import type { UndoCheck } from './approved.ts';
import { ownTurn } from './bounds.ts';
import {
  askFor,
  logAllowed,
  runDirect,
  type ActionContext,
  type WriteContext,
} from './carry-out.ts';
import { fingerprint, isSolo, newEventId } from './event.ts';
import { schemas, type FrozenProposal, type Proposal, type Restoring } from './operations.ts';
import { findOverlaps, type Overlaps } from './overlaps.ts';
import { failedUnsent, perform, unsentSince, withNote, type OneWrite } from './perform.ts';
import {
  failed,
  PAST_MESSAGE,
  POLICY_REFUSES,
  readProblem,
  refused,
  type Problem,
} from './problems.ts';
import { NOT_RESTORED, VISIBILITY_NOT_RESTORED, visibilityLost } from './question.ts';
import type { Source } from './read.ts';
import { readTarget, storedEvent, type Target } from './target.ts';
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
  if (was === 'public' || was === 'private' || was === 'confidential') return { visibility: was };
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
  const listed = new Set(settings.guests.map(({ email }) => email.toLowerCase()));
  const { title, description, location, start, end, timeZone, transparency } = before;
  return {
    action: 'undo_cancel',
    calendarId,
    // A new copy: the old event's ID stays taken.
    eventId: newEventId(),
    title,
    description,
    location,
    guests: before.guests.map((email) => ({ email, flagged: !listed.has(email.toLowerCase()) })),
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
  original: string,
  proposal: FrozenProposal,
  etag: string | undefined,
  writer: OneWrite,
  actionId: string,
  requests: () => number,
  /** Called if it is certain that the write was not sent. */
  notSent?: () => void,
): Promise<GateResponse> {
  let response: GateResponse;
  const unsent = unsentSince(requests);
  const gone = requests();
  try {
    response = await perform(proposal, etag, writer, actionId);
    if (failedUnsent(response, requests() === gone)) notSent?.();
  } catch (error) {
    // The guard refused the write itself, so it never went out. Anything else is in doubt.
    if (unsent(error)) {
      store.release(original);
      notSent?.();
    }
    throw error;
  }
  // As for a change: the claim stays taken until this is saved.
  await ownTurn();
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
        performUndo(store, original, proposal, etag, writer, actionId, requests),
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
    return end(failed('not_connected', `No calendar is connected. ${UNCHANGED}`));
  }
  const entry = store.choose(named);
  if ('status' in entry) return end(entry);
  action = `undo_${entry.kind}`;
  eventId = entry.eventId;

  const { operation } = source;
  let found: Inspected;
  let proposal: Proposal;
  let question: ActionContext;
  let overlaps: Overlaps = { ids: [], listed: [] };
  let rule: string;
  let place: (Place & { ok: true }) | undefined;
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
        return end(refused('invalid_request', PAST_MESSAGE));
      }
      times = { from, to: parseRfc3339(proposal.end)!.getTime() };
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
        limited = taken.limited;
        rule = limitRule(limited);
      }
    }
    if (times) overlaps = await findOverlaps(source, times, settings.timezone, entry.eventId);
    operation.assertLive();
    question = found.target ? { event: storedEvent(found.target, settings) } : {};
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
  // No `await` from the claim to the send, so a second undo finds it taken.
  const taken = store.claim(entry.actionId);
  if (taken) {
    giveBack();
    return end(taken);
  }
  let sent = false;
  const etag = found.target?.event.etag;
  return runDirect(context, {
    action,
    subject: found.subject,
    within,
    eventId,
    proposal,
    question,
    found: overlaps,
    giveBack,
    send: async (writer) => {
      sent = true;
      const response = await performUndo(
        store,
        entry.actionId,
        proposal,
        etag,
        writer,
        actionId,
        context.requests,
        giveBack,
      );
      // No question was asked, which would have named it.
      const lost = proposal.action === 'undo_cancel' ? proposal.visibilityLost : undefined;
      if (lost && response.status === 'ok') context.tell(visibilityLost(lost));
      return response;
    },
    // The gate refused before the send: nothing changed.
    after: () => {
      if (!sent) store.release(entry.actionId);
    },
  });
}
