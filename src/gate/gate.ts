// The gate. So far: asking for approval, delivering the question and running an approved action
// (R3), with their log entries (R6). The action itself is injected.

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Clock, Failure, GateResponse, Refusal } from '../types.ts';
import { Approvals, type Approval, type FrozenProposal, type NewApproval } from './approvals.ts';
import type { ActionLog, LogEntry } from './log.ts';

export type Approved = Readonly<{
  actionId: string;
  conversation?: string;
  proposal: FrozenProposal;
  shownOverlapIds: readonly string[];
}>;

/** `send` makes exactly one write and answers `ok` or `failed`. `stop` says nothing was sent. */
export type Prepared =
  { kind: 'send'; send: () => Promise<GateResponse> } | { kind: 'stop'; response: GateResponse };

/** May only read. The gate checks the approval and calls `send` itself. */
export type Executor = (approved: Approved) => Promise<Prepared>;

export type AskRequest = NewApproval & {
  /** The policy rule that said "ask". */
  rule: string;
};

export type AskResult =
  { ok: true; approval: Approval } | { ok: false; reason: 'too_many_open' | 'log_unavailable' };

export type AskUserResult =
  | AskResult
  /** `approval_ended`: delivered, but ended meanwhile, for example by "stop". */
  | { ok: false; reason: 'chat_unavailable' | 'approval_ended' };

/** Thrown by a delivery to give the log a more exact reason than `chat_unavailable`. */
export class Undeliverable extends Error {
  readonly rule: string;

  constructor(rule: string) {
    super(rule);
    this.rule = rule;
  }
}

export type AnswerResult =
  /**
   * `ran`: `send` was called, so the calendar may have changed. `not_sent`: the executor stopped or
   * failed before that. `logged` is false if the result could not be written.
   */
  | { outcome: 'ran' | 'not_sent'; actionId: string; response: GateResponse; logged: boolean }
  | { outcome: 'declined' | 'expired'; actionId: string }
  | { outcome: 'not_run'; actionId: string; reason: 'log_unavailable' | 'approval_ended' }
  /** The question is still being sent. It stays open and can be answered afterwards. */
  | { outcome: 'not_delivered' }
  | { outcome: 'not_open' };

// What an executor or `send` returns is checked, so that nothing else reaches a response.
const failures: Record<Failure, true> = {
  unreachable: true,
  auth_expired: true,
  not_found: true,
  conflict: true,
  duplicate: true,
  unknown_result: true,
  not_connected: true,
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
    send: z.custom<() => Promise<GateResponse>>((value) => typeof value === 'function'),
  }),
  z.strictObject({ kind: z.literal('stop'), response: unsentResponse }),
]);

type Done = { outcome: 'ran' | 'not_sent'; response: GateResponse };

export class Gate {
  #approvals: Approvals;
  #log: Pick<ActionLog, 'write'>;
  #execute: Executor;
  /** Codes of questions whose delivery is not yet confirmed. */
  #delivering = new Set<string>();

  constructor(parts: { clock: Clock; log: Pick<ActionLog, 'write'>; execute: Executor }) {
    this.#approvals = new Approvals(parts.clock);
    this.#log = parts.log;
    this.#execute = parts.execute;
  }

  /**
   * Creates a question and has `deliver` send it. It can be answered only once `deliver` has
   * resolved. If it rejects, the approval ends and nothing can have run on it (R3.12).
   */
  async askUser(
    request: AskRequest,
    deliver: (approval: Approval) => Promise<void>,
  ): Promise<AskUserResult> {
    const asked = this.ask(request);
    if (!asked.ok) return asked;
    const { code, actionId } = asked.approval;
    // No `await` between `ask` and this, so no answer can come first.
    this.#delivering.add(code);
    try {
      await deliver(asked.approval);
    } catch (error) {
      this.invalidate(actionId, error instanceof Undeliverable ? error.rule : 'chat_unavailable');
      return { ok: false, reason: 'chat_unavailable' };
    } finally {
      this.#delivering.delete(code);
    }
    this.tick();
    if (this.#approvals.find(code)?.state !== 'open')
      return { ok: false, reason: 'approval_ended' };
    return asked;
  }

  /** Creates a question without sending it. Outside tests, only `askUser` calls this. */
  ask(request: AskRequest): AskResult {
    this.tick();
    const approval = this.#approvals.prepare(request);
    if (approval === 'too_many_open') {
      this.#tryWrite({
        action: request.proposal.action,
        decision: 'refuse',
        rule: approval,
        actionId: request.actionId,
        conversation: request.conversation,
      });
      return { ok: false, reason: approval };
    }
    if (!this.#tryWrite(entryFor(approval, 'ask', request.rule))) {
      return { ok: false, reason: 'log_unavailable' };
    }
    this.#approvals.add(approval);
    return { ok: true, approval };
  }

  /** The user's answer to one question. The caller has already checked who sent it. */
  async answer(code: string, verdict: 'yes' | 'no'): Promise<AnswerResult> {
    // No `await` from here to the claim and its log entry (R3.7).
    this.tick();
    const found = this.#approvals.find(code);
    const isAnswer = verdict === 'yes' || verdict === 'no';
    if (!found || found.state !== 'open' || !isAnswer) {
      this.#tryWrite(
        found
          ? entryFor(found.approval, 'refuse', 'not_open')
          : { action: 'answer', decision: 'refuse', rule: 'not_open', actionId: randomUUID() },
      );
      return found?.state === 'expired'
        ? { outcome: 'expired', actionId: found.approval.actionId }
        : { outcome: 'not_open' };
    }
    const { approval } = found;
    const { actionId } = approval;
    if (this.#delivering.has(code)) {
      this.#tryWrite(entryFor(approval, 'refuse', 'not_delivered'));
      return { outcome: 'not_delivered' };
    }

    if (verdict === 'no') {
      this.#approvals.decline(code);
      this.#tryWrite(entryFor(approval, 'declined', 'user'));
      return { outcome: 'declined', actionId };
    }

    this.#approvals.claim(code);
    try {
      if (!this.#tryWrite(entryFor(approval, 'approved', 'user'))) {
        return { outcome: 'not_run', actionId, reason: 'log_unavailable' };
      }
      const done = await this.#run(approval);
      if (done === null) return { outcome: 'not_run', actionId, reason: 'approval_ended' };
      const { outcome, response } = done;
      const result = 'reason' in response ? response.reason : response.status;
      const logged = this.#tryWrite({ ...entryFor(approval, 'result', response.status), result });
      return { outcome, actionId, response, logged };
    } finally {
      this.#approvals.finish(code);
    }
  }

  /**
   * Ends the approval of one action, for example when its question was not delivered. Returns it
   * if it was already sent, finished or not: the caller must then not say that nothing happened.
   */
  invalidate(actionId: string, reason: string): Approval[] {
    return this.#end(reason, actionId);
  }

  /** Returns the actions already sent and not yet finished, which the caller must name (R5.5). */
  invalidateAll(reason: string): Approval[] {
    return this.#end(reason);
  }

  /**
   * Expires what is due and logs it. Writing an entry takes time, in which more can fall due, so
   * it returns only after a sweep that found nothing.
   */
  tick(): void {
    for (;;) {
      const lapses = this.#approvals.sweep();
      if (lapses.length === 0) return;
      for (const { approval, why } of lapses) {
        this.#tryWrite(entryFor(approval, 'expired', why));
      }
    }
  }

  openApprovals(): Approval[] {
    this.tick();
    return this.#approvals.open();
  }

  /** The open questions that reached the user. */
  openQuestions(): Approval[] {
    return this.openApprovals().filter(({ code }) => !this.#delivering.has(code));
  }

  /**
   * Null if the approval ended before `send`, which whatever ended it has logged. A failure still
   * uses the approval up (R3.8).
   */
  async #run(approval: Approval): Promise<Done | null> {
    const { actionId, conversation, proposal, shownOverlapIds, code } = approval;
    // Errors are not repeated: they may hold calendar text or credentials.
    const failure = (reason: Failure, message: string): GateResponse => ({
      status: 'failed',
      actionId,
      reason,
      message: `${message} Its approval is used up.`,
    });
    let send: () => Promise<GateResponse>;
    try {
      const next = prepared.parse(
        await this.#execute({ actionId, conversation, proposal, shownOverlapIds }),
      );
      if (next.kind === 'stop') {
        if (next.response.actionId !== actionId) throw new Error('another action');
        return { outcome: 'not_sent', response: next.response };
      }
      send = next.send;
      // The last check. No `await` from here to the call of `send` (R3.5, R3.7).
      this.tick();
      if (!this.#approvals.markSent(code)) return null;
    } catch {
      const response = failure('internal_error', 'The action failed and nothing was sent.');
      return { outcome: 'not_sent', response };
    }
    try {
      const response = sentResponse.parse(await send());
      if (response.actionId !== actionId) throw new Error('another action');
      return { outcome: 'ran', response };
    } catch {
      const message = 'The action was sent but its result is unknown. Check your calendar.';
      return { outcome: 'ran', response: failure('unknown_result', message) };
    }
  }

  #end(reason: string, actionId?: string): Approval[] {
    const { ended, sent } = this.#approvals.invalidate(actionId);
    for (const approval of ended) this.#tryWrite(entryFor(approval, 'refuse', reason));
    return sent;
  }

  /** False if the entry is not on disk. Whatever would run on it must then not run (R6.3). */
  #tryWrite(entry: LogEntry): boolean {
    try {
      this.#log.write(entry);
      return true;
    } catch {
      return false;
    }
  }
}

function entryFor(approval: Approval, decision: LogEntry['decision'], rule: string): LogEntry {
  return {
    action: approval.proposal.action,
    decision,
    rule,
    actionId: approval.actionId,
    conversation: approval.conversation,
    approvalDigest: approval.digest,
    eventId: approval.proposal.eventId,
  };
}
