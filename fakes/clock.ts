import type { Clock } from '../src/types.ts';

/** A clock that moves only when the test moves it. */
export class FakeClock implements Clock {
  #wall: number;
  #mono = 0;

  constructor(start: string = '2026-03-02T10:00:00-08:00') {
    this.#wall = new Date(start).getTime();
  }

  now(): Date {
    return new Date(this.#wall);
  }

  monotonicMs(): number {
    return this.#mono;
  }

  /** Time passes: both readings move forward. */
  advance(ms: number): void {
    if (ms < 0) throw new Error('fake clock: time cannot pass backwards; use setWallClock');
    this.#wall += ms;
    this.#mono += ms;
  }

  /** Someone changes the computer's clock: the monotonic reading does not move. */
  setWallClock(time: string): void {
    this.#wall = new Date(time).getTime();
  }
}
