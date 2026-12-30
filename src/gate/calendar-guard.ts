// The last check before each calendar request (plan sections 3.3 and 4, R5.4).
//
// A connection takes `guard.beforeRequest`. It allows a request only inside an operation, and
// only while no "stop" has arrived since that operation began. So every use of the calendar is:
//
//   const operation = guard.operation();           // when the work begins, before any await
//   await operation.run(() => calendar.getEvent(id));
//   operation.assertLive();                        // before using what was read
//
// An operation begun inside another ends with it.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { StopState } from './stop.ts';

/** Thrown instead of sending a request: that request did not go out. */
export class StoppedError extends Error {
  /** Set if an earlier request of the same change went out and certainly changed nothing. */
  nothingDone?: boolean;

  constructor() {
    super('stopped');
    this.name = 'StoppedError';
  }
}

export class Operation {
  #state: StopState;
  #current: AsyncLocalStorage<Operation>;
  #generation: number;
  #ended: boolean;
  #parent?: Operation;

  constructor(state: StopState, current: AsyncLocalStorage<Operation>, parent?: Operation) {
    this.#state = state;
    this.#current = current;
    this.#parent = parent;
    this.#generation = state.generation;
    this.#ended = state.stopped || parent?.live === false;
  }

  /** Once false, false for good: a later "start" does not revive it. */
  get live(): boolean {
    this.#ended ||=
      this.#parent?.live === false ||
      this.#state.generation !== this.#generation ||
      this.#state.stopped;
    return !this.#ended;
  }

  assertLive(): void {
    if (!this.live) throw new StoppedError();
  }

  /** Calls `work` at once. Requests it makes, also after an `await`, belong to this operation. */
  run<T>(work: () => T): T {
    return this.#current.run(this, work);
  }
}

export class CalendarGuard {
  readonly state: StopState;
  #current = new AsyncLocalStorage<Operation>();
  #requests = 0;

  constructor(state: StopState) {
    this.state = state;
  }

  /**
   * How many requests that could read or change the calendar were allowed to go out, by any
   * operation. So that none can be missed, whoever wants to know what went out compares this.
   */
  get requests(): number {
    return this.#requests;
  }

  operation(): Operation {
    return new Operation(this.state, this.#current, this.#current.getStore());
  }

  /**
   * For the connection's constructor. Synchronous; throws rather than let a request go. Only a
   * request that cannot read or change the calendar is named: `token_refresh`, or `not_calendar`
   * for one of another service.
   */
  readonly beforeRequest = (kind?: 'token_refresh' | 'not_calendar'): void => {
    const operation = this.#current.getStore();
    if (!operation) throw new Error('a calendar request outside an operation');
    operation.assertLive();
    if (kind === undefined) this.#requests++;
  };
}
