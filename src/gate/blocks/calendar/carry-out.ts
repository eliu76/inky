// What becomes of a proposal that the policy does not refuse, for a change and for an undo alike: it
// is sent at once, or the user is asked.

import type { GateResponse } from '../../../types.ts';
import { UNCHANGED, type BlockContext } from '../../block.ts';
import type { Ruled } from '../../gate.ts';
import { limitRule, type Limited, type Place } from '../../limit.ts';
import { limitReason } from '../../message.ts';
import type { Settings } from '../../settings.ts';
import { MAX_FIELD } from './bounds.ts';
import type { Proposal } from './operations.ts';
import { overlapNote, type Overlaps } from './overlaps.ts';
import { withNote, type OneWrite } from './perform.ts';
import { refused, type Problem } from './problems.ts';
import { summarise, type QuestionContext } from './question.ts';
import type { ReadOnlyCalendar } from './read.ts';
import { storedEvent, type Target } from './target.ts';
import type { UndoStore } from './undo-store.ts';

/** What a change or an undo needs, for one request. */
export type WriteContext = BlockContext<ReadOnlyCalendar, OneWrite> & {
  /** Where changes are recorded for undo. Without one, nothing can be undone. */
  recorder?: UndoStore;
};

export type TakenPlace = Extract<Place, { ok: true }>;

/**
 * For a change the policy allows: a place under the limit, and the decision on disk before anything
 * more happens (R6.3). Without a place, `limited` and `rule` say why the user is asked instead: the
 * limit only ever turns "allow" into "ask" (R1A.10). No `await` may stand between the policy's
 * decision and this (R1A.7).
 */
export function takePlace(
  context: WriteContext,
  action: string,
  eventId: string | undefined,
  rule: string,
): GateResponse | { place?: TakenPlace; limited?: Limited; rule: string } {
  const place = context.take();
  if (!place.ok) return { limited: place.limited, rule: limitRule(place.limited) };
  if (context.log({ action, decision: 'allow', rule, eventId })) return { place, rule };
  place.giveBack();
  const message = `The action log cannot be written, so this is refused. ${UNCHANGED}`;
  return { status: 'refused', actionId: context.actionId, reason: 'log_unavailable', message };
}

/** What a question says beside the proposal: the event as it is stored, and what overlaps. */
export const questionContext = (
  target: Target | undefined,
  { ids, listed }: Overlaps,
  settings: Settings,
): QuestionContext => ({
  ...(target ? { event: storedEvent(target, settings) } : {}),
  overlaps: listed,
  overlapCount: ids.length,
});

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
    question: QuestionContext;
    found: Overlaps;
    send: (writer: OneWrite) => Promise<GateResponse>;
    /** Called if the gate does not call `send`: nothing changed. */
    notCalled: () => void;
  },
): Promise<GateResponse> {
  const { settings } = context;
  const { action, eventId, proposal, question, found, send } = write;
  const what = summarise(proposal, question, settings.timezone);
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
  if (!called) write.notCalled();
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

const PENDING =
  "Nothing has been changed yet. The question is in the user's approval chat and can be answered for 15 minutes.";

export function notAsked(reason: string, stopped: boolean): Problem {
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

/** Asks the user about a proposal. Nothing is changed by this. */
export async function askFor(
  context: WriteContext,
  asking: {
    action: string;
    eventId: string | undefined;
    rule: string;
    proposal: Proposal;
    question: QuestionContext;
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
    { ...question, limited },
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
