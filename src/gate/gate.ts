// The gate. So far: asking for approval, delivering the question and running an approved action
// (R3), "stop" and "start" (R5), with their log entries (R6). The action itself is injected.

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Clock, Failure, GateResponse, Refusal } from '../types.ts';
import { Approvals, type Approval, type FrozenProposal, type NewApproval } from './approvals.ts';
import { CalendarGuard, StoppedError, type Operation } from './calendar-guard.ts';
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
  | { ok: true; approval: Approval }
  | { ok: false; reason: 'too_many_open' | 'log_unavailable' | 'stopped' };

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

export type StopOutcome = {
  /** False if a restart might not come up stopped. */
  saved: boolean;
  logged: boolean;
  /** Approved actions already being sent, which could not be recalled (R5.5). */
  sent: Approval[];
  /** The same for writes that needed no approval, as given to `sendDirect`. */
  direct: string[];
};

export type StartOutcome =
  | { outcome: 'started' | 'already_on' | 'log_unavailable' }
  /**
   * `restart_needed`: the state folder has been missing or another one. `unreadable`: it cannot be
   * read just now. `staysStopped` is false if a restart might not come up stopped.
   */
  | { outcome: 'not_saved' | 'restart_needed' | 'unreadable'; staysStopped: boolean };

/** `what` is in gate words only: it is shown to the user. */
export type DirectWrite = { actionId: string; what: string };

/** True at any later moment too, whether or not a "start" has followed. */
const STOPPED_UNSENT = '"stop" ended this before it was sent. Nothing was changed.';

// What an executor or `send` returns is checked, so that nothing else reaches a response.
const failures: Record<Failure, true> = {
  unreachable: true,
  auth_expired: true,
  not_found: true,
  conflict: true,
  duplicate: true,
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
  #guard: CalendarGuard;
  /** Writes without approval that are being sent now. */
  #direct = new Set<DirectWrite>();
  #lateResult?: (what: string, response: GateResponse) => void;

  constructor(parts: {
    clock: Clock;
    log: Pick<ActionLog, 'write'>;
    execute: Executor;
    guard: CalendarGuard;
  }) {
    // The guard carries "stop": there is no gate without it.
    if (!(parts.guard instanceof CalendarGuard)) throw new Error('a gate needs a calendar guard');
    this.#approvals = new Approvals(parts.clock);
    this.#log = parts.log;
    this.#execute = parts.execute;
    this.#guard = parts.guard;
  }

  get stopped(): boolean {
    return this.#guard.state.stopped;
  }

  /**
   * "stop" (R5). Synchronous, so it is in force when this returns. It holds even if neither the
   * state nor the log can be written (R6.3).
   */
  stop(source: 'user' | 'relay'): StopOutcome {
    const { saved } = this.#guard.state.stop();
    const sent = this.invalidateAll('stopped');
    const direct = [...this.#direct].map(({ what }) => what);
    const logged = this.#tryWrite({
      action: 'stop',
      decision: 'stop',
      rule: source,
      actionId: randomUUID(),
      result: saved ? 'saved' : 'not_saved',
    });
    return { saved, logged, sent, direct };
  }

  /** Tries again to save a "stop" that could not be. True once, when that succeeds. */
  retryStopSave(): boolean {
    if (!this.#guard.state.retrySave()) return false;
    this.#tryWrite({
      action: 'stop',
      decision: 'stop',
      rule: 'retry',
      actionId: randomUUID(),
      result: 'saved',
    });
    return true;
  }

  /** "start" (R5.7). It stays stopped unless both the log and the state can be written. */
  start(): StartOutcome {
    const state = this.#guard.state;
    const wasStopped = state.stopped;
    // What was asked before or during the "stop" stays dead (R5.3).
    if (wasStopped) this.invalidateAll('stopped');
    const actionId = randomUUID();
    const entry = { action: 'start', actionId } as const;
    // Before the log, which may be on the same disk: it is a restart that helps.
    const folder = state.folder;
    if (folder !== 'same') {
      const lost = folder === 'lost';
      const rule = lost ? 'state_folder' : 'state_unreadable';
      this.#tryWrite({ ...entry, decision: 'refuse', rule });
      return { outcome: lost ? 'restart_needed' : 'unreadable', staysStopped: !state.unsaved };
    }
    if (!this.#tryWrite({ ...entry, decision: 'start', rule: 'user' })) {
      return { outcome: 'log_unavailable' };
    }
    if (!wasStopped) return { outcome: 'already_on' };
    const result = state.start();
    if (result.started) return { outcome: 'started' };
    this.#tryWrite({ ...entry, decision: 'refuse', rule: 'not_saved' });
    return { outcome: 'not_saved', staysStopped: result.staysStopped };
  }

  /**
   * The one way to send a write that needs no approval: it checks "stop" and lets a "stop" name
   * it. The caller has already logged its decision, and logs the result.
   */
  async sendDirect(
    operation: Operation,
    write: DirectWrite,
    send: () => Promise<GateResponse>,
  ): Promise<GateResponse> {
    const state = this.#guard.state;
    const { actionId, what } = write;
    // No `await` from here to the call of `send`.
    if (!operation.live) {
      return { status: 'failed', actionId, reason: 'stopped', message: STOPPED_UNSENT };
    }
    const generation = state.generation;
    const entry = { actionId, what };
    this.#direct.add(entry);
    try {
      const { response } = await this.#send(actionId, operation, send, '');
      if (state.generation !== generation) this.#lateResult?.(what, response);
      return response;
    } finally {
      this.#direct.delete(entry);
    }
  }

  /** Told the result of each write by `sendDirect` that a "stop" found unfinished. */
  onLateResult(handler: (what: string, response: GateResponse) => void): void {
    this.#lateResult = handler;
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
    if (this.stopped) this.invalidateAll('stopped');
    if (this.#approvals.find(code)?.state !== 'open')
      return { ok: false, reason: 'approval_ended' };
    return asked;
  }

  /** Creates a question without sending it. Outside tests, only `askUser` calls this. */
  ask(request: AskRequest): AskResult {
    this.tick();
    if (this.stopped) {
      this.invalidateAll('stopped');
      this.#tryWrite({
        action: request.proposal.action,
        decision: 'refuse',
        rule: 'stopped',
        actionId: request.actionId,
        conversation: request.conversation,
      });
      return { ok: false, reason: 'stopped' };
    }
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
    if (this.stopped) this.invalidateAll('stopped');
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
    // Begins here, so that any later "stop" ends it for good (R5.4).
    const operation = this.#guard.operation();
    try {
      if (!this.#tryWrite(entryFor(approval, 'approved', 'user'))) {
        return { outcome: 'not_run', actionId, reason: 'log_unavailable' };
      }
      const done = await this.#run(approval, operation);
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
  async #run(approval: Approval, operation: Operation): Promise<Done | null> {
    const { actionId, conversation, proposal, shownOverlapIds, code } = approval;
    // Errors are not repeated: they may hold calendar text or credentials.
    const usedUp = ' Its approval is used up.';
    let send: () => Promise<GateResponse>;
    try {
      const execute = () => this.#execute({ actionId, conversation, proposal, shownOverlapIds });
      const next = prepared.parse(await operation.run(execute));
      if (next.kind === 'stop') {
        if (next.response.actionId !== actionId) throw new Error('another action');
        return { outcome: 'not_sent', response: next.response };
      }
      send = next.send;
      // The last check. No `await` from here to the call of `send` (R3.5, R3.7, R5.4).
      if (!operation.live) this.invalidate(actionId, 'stopped');
      this.tick();
      if (!this.#approvals.markSent(code)) return null;
    } catch {
      const stopped = !operation.live;
      const response: GateResponse = {
        status: 'failed',
        actionId,
        reason: stopped ? 'stopped' : 'internal_error',
        message: `${stopped ? STOPPED_UNSENT : 'The action failed and nothing was sent.'}${usedUp}`,
      };
      return { outcome: 'not_sent', response };
    }
    return this.#send(actionId, operation, send, usedUp);
  }

  /** Calls `send` before its first `await`. `after` ends the message of a failure. */
  async #send(
    actionId: string,
    operation: Operation,
    send: () => Promise<GateResponse>,
    after: string,
  ): Promise<Done> {
    const before = this.#guard.requests;
    try {
      const response = sentResponse.parse(await operation.run(send));
      if (response.actionId !== actionId) throw new Error('another action');
      return { outcome: 'ran', response };
    } catch (error) {
      // Nothing changed only if the guard refused and has let nothing at all out meanwhile. A
      // request of other work counts too: in doubt, the result is unknown.
      const unsent = error instanceof StoppedError && this.#guard.requests === before;
      const message = unsent
        ? STOPPED_UNSENT
        : 'The action was sent but its result is unknown. Check your calendar.';
      return {
        outcome: unsent ? 'not_sent' : 'ran',
        response: {
          status: 'failed',
          actionId,
          reason: unsent ? 'stopped' : 'unknown_result',
          message: `${message}${after}`,
        },
      };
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
