// The last check before a write, and the write itself (R2.4, R2.5, R3.5, R3.7, R5.4). Every write
// is sent from `sendNow`, approved or not: the gate is the only caller.

import { z } from 'zod';
import type { Failure, GateResponse, Refusal } from '../types.ts';
import type { Approval, Approvals, FrozenProposal } from './approvals.ts';
import { UNCHANGED, type Refused } from './block.ts';
import type { Writer } from './blocks/index.ts';
import { StoppedError, type CalendarGuard, type Operation } from './calendar-guard.ts';
import { decide } from './decide.ts';
import type { Approved, Prepared, Ruled } from './gate.ts';
import { LIMIT_RULE } from './limit.ts';
import { entryAbout, type LogEntry } from './log.ts';
import { loadPolicy } from './policy.ts';

/** What the last check and the send need from the gate. */
export type Sending = {
  guard: CalendarGuard;
  /** Missing only in a gate that a test gave its own executor or writes. */
  policyPath?: string;
  approvals: Approvals;
  /** What the blocks change, for a user who has to look. */
  noun: string;
  /** A writer for one write. After that write, or once closed, it refuses. */
  writer(): { writer: Writer; close(): void };
  /** Why an approved proposal must not be written through the connection there is. */
  misdirected(proposal: FrozenProposal): Refused | undefined;
  execute(approved: Approved): Promise<Prepared>;
  tick(): void;
  invalidate(actionId: string, reason: string): void;
  /** False if the entry is not on disk. */
  log(entry: LogEntry): boolean;
};

export const unknownResult = (noun: string) =>
  `The action was sent but its result is unknown. Check ${noun}.`;

/**
 * The writer as the gate hands it out. The gate alone knows of a "yes", so what a block puts in
 * `confirmed` is replaced.
 */
const confirming = (writer: Writer, confirmed?: () => void): Writer => ({
  ...writer,
  insertEvent: (event, options) => writer.insertEvent(event, { ...options, confirmed }),
  patchEventTime: (id, time, options) => writer.patchEventTime(id, time, { ...options, confirmed }),
  deleteEvent: (id, options) => writer.deleteEvent(id, { ...options, confirmed }),
});

export type Done = { outcome: 'ran' | 'not_sent'; response: GateResponse };

/**
 * What `sendNow` looks at before it calls `send`: `again`, then `begin`, the policy, asked again
 * about `action` for the `subject`, and `claim`. All else is what a log entry says of the write.
 * Before the answer to a service's approval form, `stillValid` and the policy are looked at again.
 */
export type LastLook = Partial<Ruled> & {
  approved: boolean;
  approvalDigest?: string;
  /** Marks the write as under way. False if it may no longer be: its approval has ended. */
  begin?: () => boolean;
  /** After `begin`: false once the approval's time is over. */
  stillValid?: () => boolean;
};

/** True at any later moment too, whether or not a "start" has followed. */
export const STOPPED_UNSENT = '"stop" ended this before it was sent. Nothing was changed.';

// What the last look at the policy says.
const POLICY_GONE = `The policy file is missing or invalid. ${UNCHANGED}`;
const POLICY_REFUSED = `The policy does not allow this. ${UNCHANGED}`;
const AGAIN = `${UNCHANGED} Request it again, and the user will be asked.`;
const NOW_ASKED = `The policy now asks the user about this, so it was not sent. ${AGAIN}`;
const OVER_LIMIT = `This is no longer within the limit on changes without a code, so it was not sent. ${AGAIN}`;

// What an executor or `send` returns is checked, so that nothing else reaches a response.
const failures: Record<Failure, true> = {
  unreachable: true,
  auth_expired: true,
  turned_down: true,
  try_again: true,
  too_large: true,
  not_found: true,
  conflict: true,
  duplicate: true,
  needs_approval: true,
  unknown_result: true,
  not_connected: true,
  stopped: true,
  internal_error: true,
};
const refusals: Record<Refusal, true> = {
  unknown_action: true,
  invalid_request: true,
  policy: true,
  policy_invalid: true,
  stopped: true,
  log_unavailable: true,
  recurring: true,
  all_day: true,
  wrong_calendar: true,
  unsupported_event: true,
  nothing_to_undo: true,
  already_undone: true,
  event_changed: true,
  chat_unavailable: true,
  cannot_restore: true,
  too_many_open: true,
  settings_invalid: true,
  tool_limit_unconfirmed: true,
  internal_error: true,
};
const keyOf = <K extends string>(keys: Record<K, true>) =>
  z.custom<K>((value) => typeof value === 'string' && Object.hasOwn(keys, value));

const base = { actionId: z.string() };
const said = { ...base, message: z.string() };
const ok = z.strictObject({
  ...base,
  status: z.literal('ok'),
  result: z.record(z.string(), z.unknown()),
  note: z.string().optional(),
});
const failed = z.strictObject({ ...said, status: z.literal('failed'), reason: keyOf(failures) });
/** After `send`, no answer may say that the action did not run. */
const sentResponse = z.discriminatedUnion('status', [ok, failed]);
/** Before it, none may say that it did. */
const unsentResponse = z.discriminatedUnion('status', [
  failed,
  z.strictObject({ ...said, status: z.literal('refused'), reason: keyOf(refusals) }),
  z.strictObject({ ...said, status: z.literal('needs_input') }),
  z.strictObject({ ...said, status: z.literal('pending_approval'), expiresAt: z.string() }),
]);
const prepared = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('send'),
    subject: z.enum(['solo', 'others']).optional(),
    claim: z.custom<() => GateResponse | null>((value) => typeof value === 'function').optional(),
    again: z
      .custom<() => Promise<GateResponse | null>>((value) => typeof value === 'function')
      .optional(),
    send: z.custom<(writer: Writer) => Promise<GateResponse>>(
      (value) => typeof value === 'function',
    ),
  }),
  z.strictObject({ kind: z.literal('stop'), response: unsentResponse }),
]);

/**
 * Null if the approval ended before `send`, which whatever ended it has logged. A failure still
 * uses the approval up (R3.8).
 */
export async function runApproved(
  gate: Sending,
  approval: Approval,
  operation: Operation,
): Promise<Done | null> {
  const { actionId, conversation, proposal, shownOverlapIds, code } = approval;
  // Errors are not repeated: they may hold calendar text or credentials.
  const usedUp = ' Its approval is used up.';
  let send: (writer: Writer) => Promise<GateResponse>;
  const look: LastLook = { ...entryAbout(approval), approved: true };
  try {
    const approved = { actionId, conversation, proposal, shownOverlapIds };
    const execute = () => gate.execute(approved);
    const next = prepared.parse(await operation.run(execute));
    if (next.kind === 'stop') {
      if (next.response.actionId !== actionId) throw new Error('another action');
      return { outcome: 'not_sent', response: next.response };
    }
    send = next.send;
    look.subject = next.subject;
    look.claim = next.claim;
    look.again = next.again;
    // The question said where it goes: nothing is written anywhere else.
    const elsewhere = gate.misdirected(proposal);
    if (elsewhere) {
      const message = `${elsewhere.message} ${UNCHANGED}${usedUp}`;
      const response = { status: 'refused' as const, actionId, ...elsewhere, message };
      return { outcome: 'not_sent', response };
    }
    look.begin = () => {
      if (!operation.live) gate.invalidate(actionId, 'stopped');
      gate.tick();
      return gate.approvals.markSent(code);
    };
    look.stillValid = () => {
      const why = gate.approvals.overdue(code);
      if (why) gate.log({ ...entryAbout(approval), decision: 'expired', rule: why });
      return !why;
    };
  } catch {
    return { outcome: 'not_sent', response: unsentFailure(actionId, operation, usedUp) };
  }
  return sendNow(gate, actionId, operation, send, usedUp, look);
}

/**
 * The policy as it is now, for a write that is about to be sent (R2.4, R2.5). Nothing means that
 * it may go. A write without approval must still be allowed, and within the limit. Synchronous.
 */
function policyNow(
  gate: Sending,
  actionId: string,
  look: LastLook,
  after: string,
): GateResponse | undefined {
  // Only a gate that a test gave its own executor or writes has no policy file.
  if (gate.policyPath === undefined) return undefined;
  const { subject, approved, within, again: _, claim: __, ...rest } = look;
  const { begin: ___, stillValid: ____, ...about } = rest;
  const { action } = about;
  const no = (reason: 'policy' | 'policy_invalid', rule: string, message: string) => {
    gate.log({ ...about, action: action ?? 'unknown', actionId, decision: 'refuse', rule });
    return { status: 'refused' as const, actionId, reason, message: `${message}${after}` };
  };
  const loaded = loadPolicy(gate.policyPath);
  if (!loaded.ok) return no('policy_invalid', `policy_invalid:${loaded.reason}`, POLICY_GONE);
  if (action === undefined) return undefined;
  const { policy } = loaded;
  for (const one of subject ? [subject] : (['solo', 'others'] as const)) {
    const { verdict, rule } = decide(policy, action, one);
    if (verdict === 'refuse') return no('policy', rule, POLICY_REFUSED);
    if (!approved && verdict !== 'allow') return no('policy', rule, NOW_ASKED);
  }
  if (within && !within(policy.changesWithoutCodePerHour)) {
    return no('policy', LIMIT_RULE, OVER_LIMIT);
  }
  return undefined;
}

/**
 * The one place from which a write is sent, approved or not. `again` reads from the calendar and
 * comes first. From then on nothing is awaited before the call of `send`, so what is looked at
 * still holds then (R3.5, R3.7, R5.4). A service that answers with its own approval form has run
 * nothing: the answer to it is then what sends the change, and the same is looked at again right
 * before it (R2.5). `after` ends the message of a failure. Null if the approval has ended.
 */
export async function sendNow(
  gate: Sending,
  actionId: string,
  operation: Operation,
  send: (writer: Writer) => Promise<GateResponse>,
  after: string,
  look: LastLook,
): Promise<Done | null> {
  /** What holds the write back now: null for an approval that has ended. Synchronous. */
  const heldBack = (approval?: () => boolean): GateResponse | null | undefined => {
    try {
      if (approval?.() === false) return null;
      if (!operation.live) return unsentFailure(actionId, operation, after);
      return policyNow(gate, actionId, look, after);
    } catch {
      return unsentFailure(actionId, operation, after);
    }
  };
  try {
    if (look.again && operation.live) {
      const found = await operation.run(look.again);
      // After a "stop", that is what is said.
      if (found && operation.live) return notSent(actionId, found);
    }
    const held = heldBack(look.begin);
    if (held !== undefined) return held && { outcome: 'not_sent', response: held };
    // Only now: what `send` needs for itself alone is not taken for nothing (R8.5).
    const taken = look.claim?.();
    if (taken) return notSent(actionId, taken);
  } catch {
    return { outcome: 'not_sent', response: unsentFailure(actionId, operation, after) };
  }
  const before = gate.guard.requests;
  const { writer, close } = gate.writer();
  let unanswered: GateResponse | null | undefined;
  const confirmed = () => {
    unanswered = heldBack(look.stillValid);
    // As a "stop" would, so that whoever sends knows that nothing was changed.
    if (unanswered !== undefined) throw new StoppedError();
  };
  const given = confirming(writer, look.approved ? confirmed : undefined);
  try {
    const response = sentResponse.parse(await operation.run(() => send(given)));
    if (response.actionId !== actionId) throw new Error('another action');
    return { outcome: 'ran', response };
  } catch (error) {
    if (unanswered !== undefined) {
      return unanswered && { outcome: 'not_sent', response: unanswered };
    }
    // Nothing changed only if the guard refused, and either has let nothing at all out meanwhile
    // or the connection knows that what went out changed nothing. A request of other work counts
    // too: in doubt, the result is unknown.
    const unsent =
      error instanceof StoppedError && (error.nothingDone || gate.guard.requests === before);
    const message = unsent ? STOPPED_UNSENT : unknownResult(gate.noun);
    return {
      outcome: unsent ? 'not_sent' : 'ran',
      response: {
        status: 'failed',
        actionId,
        reason: unsent ? 'stopped' : 'unknown_result',
        message: `${message}${after}`,
      },
    };
  } finally {
    close();
  }
}

/** A block's reason not to send, checked before it becomes the answer. */
function notSent(actionId: string, given: GateResponse): Done {
  const response = unsentResponse.parse(given);
  if (response.actionId !== actionId) throw new Error('another action');
  return { outcome: 'not_sent', response };
}

/** Something failed before `send`. */
function unsentFailure(actionId: string, operation: Operation, after: string): GateResponse {
  const stopped = !operation.live;
  return {
    status: 'failed',
    actionId,
    reason: stopped ? 'stopped' : 'internal_error',
    message: `${stopped ? STOPPED_UNSENT : 'The action failed and nothing was sent.'}${after}`,
  };
}
