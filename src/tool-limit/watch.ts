// When NanoClaw's code is looked at. Each caller of `check` gets a look that began after its call,
// shared with all that wait for the same one. One look runs at a time, and none waits for ever.

import type { Clock } from '../types.ts';
import type { Look, Unknown, Verdict } from './types.ts';

const LOOK_MS = 5000;
/** Under the 60 seconds of R33.1, also when a tick comes late. */
const EVERY_MS = 55_000;

const unknown = (reason: Unknown): Verdict => ({ result: 'unknown', reason });
const rule = (verdict: Verdict) =>
  verdict.result === 'in_place' ? verdict.result : `${verdict.result}:${verdict.reason}`;
/** The look did not get to see the code, so it is repeated once. */
const failed = (verdict: Verdict) =>
  ['unknown:timed_out', 'unknown:code_unreadable'].includes(rule(verdict));

export class Watch {
  #parts: { look: Look; clock: Clock; changed(verdict: Verdict): void };
  #last?: Verdict;
  #begun = -Infinity;
  /** The last look that was asked for, and the one among them that has not begun. */
  #latest: Promise<unknown> = Promise.resolve();
  #next?: Promise<Verdict>;
  #giveUp?: () => void;
  #closed = false;

  constructor(parts: { look: Look; clock: Clock; changed(verdict: Verdict): void }) {
    this.#parts = parts;
  }

  /** What the last look found, without waiting for one. */
  get last(): Verdict | undefined {
    return this.#last;
  }

  check(): Promise<Verdict> {
    this.#next ??= this.#latest.then(() => {
      this.#next = undefined;
      return this.#decide();
    });
    this.#latest = this.#next;
    return this.#next;
  }

  tick(): void {
    if (this.#parts.clock.monotonicMs() - this.#begun >= EVERY_MS) void this.check();
  }

  /** All that wait, and all that ask from now on, get "cannot tell" at once. */
  close(): void {
    this.#closed = true;
    this.#giveUp?.();
  }

  async #decide(): Promise<Verdict> {
    this.#begun = this.#parts.clock.monotonicMs();
    let verdict = this.#closed ? unknown('timed_out') : await this.#attempt();
    if (!this.#closed && failed(verdict)) verdict = await this.#attempt();
    // Not a finding about NanoClaw, so it is not noted.
    if (this.#closed) return unknown('timed_out');
    // Before the first look, a finding of "in place" is no change.
    const before = this.#last ? rule(this.#last) : 'in_place';
    this.#last = verdict;
    if (rule(verdict) !== before) this.#parts.changed(verdict);
    return verdict;
  }

  #attempt(): Promise<Verdict> {
    return new Promise((resolve) => {
      const settle = (verdict: Verdict) => {
        clearTimeout(timer);
        resolve(verdict);
      };
      const timer = setTimeout(settle, LOOK_MS, unknown('timed_out'));
      this.#giveUp = () => settle(unknown('timed_out'));
      // `async`, so that a look that throws at once has failed like any other.
      (async () => this.#parts.look())().then(settle, () => settle(unknown('code_unreadable')));
    });
  }
}
