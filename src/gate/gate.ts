// The gate. So far: asking for approval and running an approved action (R3), with their log
// entries (R6). The action itself is injected.

import { randomUUID } from 'node:crypto';
import type { Clock, GateResponse } from '../types.ts';
import { Approvals, type Approval, type FrozenProposal, type NewApproval } from './approvals.ts';
import type { ActionLog, LogEntry } from './log.ts';

export type Approved = Readonly<{
  actionId: string;
  conversation?: string;
  proposal: FrozenProposal;
  shownOverlapIds: readonly string[];
  /**
   * Call synchronously right before the write, with no `await` between. Throws `ApprovalError` if
   * the approval no longer covers it. Let that error through.
   */
  check: () => void;
}>;

export type Executor = (approved: Approved) => Promise<GateResponse>;

export class ApprovalError extends Error {}

export type AskRequest = NewApproval & {
  /** The policy rule that said "ask". */
  rule: string;
};

export type AskResult =
  { ok: true; approval: Approval } | { ok: false; reason: 'too_many_open' | 'log_unavailable' };

export type AnswerResult =
  /** `logged` is false if the action ran but its result could not be written. */
  | { outcome: 'ran'; actionId: string; response: GateResponse; logged: boolean }
  | { outcome: 'declined' | 'expired'; actionId: string }
  | { outcome: 'not_run'; actionId: string; reason: 'log_unavailable' | 'approval_ended' }
  | { outcome: 'not_open' };

export class Gate {
  #approvals: Approvals;
  #log: Pick<ActionLog, 'write'>;
  #execute: Executor;

  constructor(parts: { clock: Clock; log: Pick<ActionLog, 'write'>; execute: Executor }) {
    this.#approvals = new Approvals(parts.clock);
    this.#log = parts.log;
    this.#execute = parts.execute;
  }

  /** Creates the question. Nothing runs until `answer` (R3.1). */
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
      const response = await this.#run(approval);
      if (response === null) return { outcome: 'not_run', actionId, reason: 'approval_ended' };
      const result = 'reason' in response ? response.reason : response.status;
      const logged = this.#tryWrite({ ...entryFor(approval, 'result', response.status), result });
      return { outcome: 'ran', actionId, response, logged };
    } finally {
      this.#approvals.finish(code);
    }
  }

  /** Ends the approval of one action, for example when its question was not delivered. */
  invalidate(actionId: string, reason: string): void {
    this.#logEnded(this.#approvals.invalidate(actionId), reason);
  }

  invalidateAll(reason: string): void {
    this.#logEnded(this.#approvals.invalidate(), reason);
  }

  /** Expires what is due and logs it. */
  tick(): void {
    for (const { approval, why, wasOpen } of this.#approvals.sweep()) {
      // A claimed one is logged by its `check`, since its action may already have started.
      if (wasOpen) this.#tryWrite(entryFor(approval, 'expired', why));
    }
  }

  openApprovals(): Approval[] {
    this.tick();
    return this.#approvals.open();
  }

  /** Null if `check` stopped the action. A failure still uses the approval up (R3.8). */
  async #run(approval: Approval): Promise<GateResponse | null> {
    const { actionId, conversation, proposal, shownOverlapIds, code } = approval;
    const check = () => {
      this.tick();
      if (this.#approvals.mayStart(code)) return;
      this.#tryWrite(
        this.#approvals.find(code)?.state === 'expired'
          ? entryFor(approval, 'expired', 'expired')
          : entryFor(approval, 'refuse', 'approval_ended'),
      );
      throw new ApprovalError('the approval no longer covers this action');
    };
    try {
      return await this.#execute({ actionId, conversation, proposal, shownOverlapIds, check });
    } catch (error) {
      if (error instanceof ApprovalError) return null;
      // The error is not repeated: it may hold calendar text or credentials.
      return {
        status: 'failed',
        actionId,
        reason: 'internal_error',
        message: 'The action failed. Its approval is used up.',
      };
    }
  }

  #logEnded(approvals: Approval[], reason: string): void {
    for (const approval of approvals) this.#tryWrite(entryFor(approval, 'refuse', reason));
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
