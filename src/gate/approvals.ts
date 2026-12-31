// Approval records (plan section 3.5). Memory only, so a restart drops every one (R3.10).
// Every method is synchronous: nothing can run between a test of a state and its change.

import { createHash, randomInt } from 'node:crypto';
import type { Clock } from '../types.ts';

export const APPROVAL_TTL_MS = 15 * 60_000;
/** Enough for one person to answer; a further question is refused until one closes. */
export const MAX_OPEN_APPROVALS = 5;

/** Exactly what will be sent: the action, and what its block needs for it. */
export type Proposal = { action: string; [field: string]: unknown };

export type DeepReadonly<T> = T extends object
  ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
  : T;
export type FrozenProposal = DeepReadonly<Proposal>;

export type Approval = Readonly<{
  /** For the gate chat only: never put it in a response or the log. */
  code: string;
  actionId: string;
  conversation?: string;
  proposal: FrozenProposal;
  digest: string;
  shownOverlapIds: readonly string[];
  createdAt: number;
  createdMono: number;
  expiresAt: string;
}>;

export type ApprovalState = 'open' | 'used' | 'declined' | 'expired' | 'invalid';

export type NewApproval = {
  actionId: string;
  conversation?: string;
  proposal: Proposal;
  shownOverlapIds?: readonly string[];
};

export type Lapse = { approval: Approval; why: 'expired' | 'clock_rollback' };

/** `running` is true from the claim until the action has finished; `sent` once it was sent. */
type Entry = { approval: Approval; state: ApprovalState; running: boolean; sent: boolean };

/** JSON with sorted keys. Throws on anything JSON would change or freezing would not protect. */
function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    // `map` skips holes and extra properties, so two different arrays could get one digest.
    const keys = Object.keys(value);
    if (keys.length === value.length && keys.every((key, index) => key === String(index))) {
      return `[${value.map(canonical).join(',')}]`;
    }
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const fields = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`);
    return `{${fields.join(',')}}`;
  }
  throw new TypeError('a proposal holds only plain values');
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

export class Approvals {
  #clock: Clock;
  /** Every approval of this process, so that no code is ever issued twice. */
  #entries = new Map<string, Entry>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  /** Copies and freezes the request. It covers nothing until it is passed to `add`. */
  prepare(request: NewApproval): Approval | 'too_many_open' {
    if (this.open().length >= MAX_OPEN_APPROVALS) return 'too_many_open';
    const proposal = deepFreeze(structuredClone(request.proposal));
    const digest = createHash('sha256').update(canonical(proposal)).digest('hex');
    const createdAt = this.#clock.now().getTime();
    return Object.freeze({
      code: this.#newCode(),
      actionId: request.actionId,
      conversation: request.conversation,
      proposal,
      digest,
      shownOverlapIds: Object.freeze([...(request.shownOverlapIds ?? [])]),
      createdAt,
      createdMono: this.#clock.monotonicMs(),
      expiresAt: new Date(createdAt + APPROVAL_TTL_MS).toISOString(),
    });
  }

  add(approval: Approval): void {
    this.#entries.set(approval.code, { approval, state: 'open', running: false, sent: false });
  }

  find(code: string): Readonly<{ approval: Approval; state: ApprovalState }> | undefined {
    return this.#entries.get(code);
  }

  open(): Approval[] {
    return [...this.#entries.values()]
      .filter((entry) => entry.state === 'open')
      .map((entry) => entry.approval);
  }

  /** Those answered "yes" whose action has not finished. */
  running(): Approval[] {
    return [...this.#entries.values()]
      .filter((entry) => entry.running)
      .map((entry) => entry.approval);
  }

  /** The open ones still within both clocks' limits. Unlike `sweep`, it ends nothing. */
  peek(): Approval[] {
    const now = this.#clock.now().getTime();
    const mono = this.#clock.monotonicMs();
    return this.open().filter((approval) => !lapsed(approval, now, mono));
  }

  /**
   * Ends every live approval whose time is over or whose clock went back. It is for good: a clock
   * that recovers does not bring one back (R3.5, R3.6).
   */
  sweep(): Lapse[] {
    const now = this.#clock.now().getTime();
    const mono = this.#clock.monotonicMs();
    const lapses: Lapse[] = [];
    for (const entry of this.#entries.values()) {
      if (!isLive(entry)) continue;
      const { approval } = entry;
      const why = lapsed(approval, now, mono);
      if (!why) continue;
      lapses.push({ approval, why });
      entry.state = why === 'expired' ? 'expired' : 'invalid';
    }
    return lapses;
  }

  /** Uses the approval up. True for one caller only (R3.7). Call `sweep` first. */
  claim(code: string): boolean {
    const entry = this.#entries.get(code);
    if (entry?.state !== 'open') return false;
    entry.state = 'used';
    entry.running = true;
    return true;
  }

  decline(code: string): boolean {
    const entry = this.#entries.get(code);
    if (entry?.state !== 'open') return false;
    entry.state = 'declined';
    return true;
  }

  /**
   * True once, if a claimed approval still allows sending; it then counts as sent. Call `sweep`
   * first, and send at once.
   */
  markSent(code: string): boolean {
    const entry = this.#entries.get(code);
    if (!entry || entry.state !== 'used' || !isLive(entry)) return false;
    entry.sent = true;
    return true;
  }

  /** Why the time of an approval is over now, if it is, also for one that counts as sent. */
  overdue(code: string): Lapse['why'] | undefined {
    const entry = this.#entries.get(code);
    if (!entry) return 'expired';
    return lapsed(entry.approval, this.#clock.now().getTime(), this.#clock.monotonicMs());
  }

  finish(code: string): void {
    const entry = this.#entries.get(code);
    if (entry) entry.running = false;
  }

  /**
   * Ends the live approvals of one action, or all of them, and returns them as `ended`. What was
   * sent cannot be ended and is returned as `sent`: for one action even if it has finished, for
   * all only while it has not.
   */
  invalidate(actionId?: string): { ended: Approval[]; sent: Approval[] } {
    const ended: Approval[] = [];
    const sent: Approval[] = [];
    for (const entry of this.#entries.values()) {
      if (actionId !== undefined && entry.approval.actionId !== actionId) continue;
      if (isLive(entry)) {
        entry.state = 'invalid';
        ended.push(entry.approval);
      } else if (entry.sent && (actionId !== undefined || entry.running)) {
        sent.push(entry.approval);
      }
    }
    return { ended, sent };
  }

  /** Six digits. Fails rather than loops if unused codes become hard to find. */
  #newCode(): string {
    for (let attempt = 0; attempt < 100; attempt++) {
      const code = String(randomInt(1_000_000)).padStart(6, '0');
      if (!this.#entries.has(code)) return code;
    }
    throw new Error('no unused approval code');
  }
}

/** Why an approval's time is over, if it is. */
function lapsed(approval: Approval, now: number, mono: number): Lapse['why'] | undefined {
  const age = now - approval.createdAt;
  const monoAge = mono - approval.createdMono;
  // Stated as what is valid, so that an unreadable clock (NaN) is not.
  if (age >= 0 && age < APPROVAL_TTL_MS && monoAge >= 0 && monoAge < APPROVAL_TTL_MS) {
    return undefined;
  }
  const over = age >= APPROVAL_TTL_MS || monoAge >= APPROVAL_TTL_MS;
  return over ? 'expired' : 'clock_rollback';
}

function isLive(entry: Entry): boolean {
  return entry.state === 'open' || (entry.state === 'used' && entry.running && !entry.sent);
}
