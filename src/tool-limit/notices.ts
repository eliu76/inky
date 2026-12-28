// What the user is told about the tool limit (R34, R35.1), in the gate's own chat and window. The
// texts are fixed: nothing of a file, path or error can be in them.

import type { Clock } from '../types.ts';
import { REASONS, type Unknown, type Verdict } from './types.ts';

const RETRY_MS = 30_000;
/** A map, so that no name is looked up on an object. */
const SENTENCES = new Map(Object.entries(REASONS));

const LOST = [
  "Warning: NanoClaw's code no longer holds the assistant's tool limit.",
  'The assistant may be able to run commands and use the web. Inky cannot prevent that.',
  'Inky now refuses everything the assistant asks for. "start" does not change this.',
  'Do not write to the assistant. On the computer, follow "When the tool limit is lost" in docs/setup.md.',
].join('\n');
const cannotTell = (reason: Unknown) =>
  [
    `I cannot tell whether the assistant still has its tool limit: ${SENTENCES.get(reason)}`,
    'Nothing may be wrong, but until it is clear I refuse everything the assistant asks for.',
    'On the computer, follow "When the tool limit is not confirmed" in docs/setup.md.',
  ].join('\n');
const NOT_CONFIRMED =
  "NanoClaw is not confirmed, so the assistant's requests are refused. Do step 8 of docs/setup.md, then run: pnpm run confirm";
const ALL_CLEAR =
  "NanoClaw's code holds the confirmed tool limit again. Inky takes the assistant's requests again. If you have not restarted the assistant since the repair, do it now.";
const STILL_REFUSED =
  'Requests from the assistant are still refused, because its tool limit is not confirmed.';

type Parts = {
  last(): Verdict | undefined;
  clock: Clock;
  window(text: string): void;
  /** False if it was not delivered. Missing without a chat. */
  chat?(text: string): Promise<boolean>;
};

export class Notices {
  #parts: Parts;
  /** For the chat, the next one first. */
  #pending: string[] = [];
  /** Whether "cannot tell" has been queued since the last change. */
  #asked = false;
  /** Whether a warning was delivered since the gate started. */
  #warned = false;
  #retryAt = -Infinity;
  #sending?: Promise<void>;

  constructor(parts: Parts) {
    this.#parts = parts;
  }

  changed(found: Verdict): void {
    const { window } = this.#parts;
    if (found.result === 'in_place') this.#pending = [ALL_CLEAR];
    else if (found.result === 'lost') {
      window(LOST);
      this.#pending = [LOST];
    } else {
      window(found.reason === 'not_confirmed' ? NOT_CONFIRMED : cannotTell(found.reason));
      // A warning of the loss that is still to be delivered holds until "in place".
      this.#pending = this.#pending.filter((text) => text === LOST);
    }
    this.#asked = false;
    this.#retryAt = -Infinity;
    this.tick();
  }

  /** A request of the assistant was refused for the last finding. */
  refused(): void {
    const found = this.#parts.last();
    if (found?.result !== 'unknown' || this.#asked) return;
    this.#asked = true;
    this.#pending.push(cannotTell(found.reason));
    this.tick();
  }

  /** Sends what waits. Call it now and then. */
  tick(): void {
    const { chat, clock } = this.#parts;
    if (!chat || clock.monotonicMs() < this.#retryAt) return;
    this.#sending ??= this.#send(chat).finally(() => (this.#sending = undefined));
  }

  idle(): Promise<void> {
    return this.#sending ?? Promise.resolve();
  }

  /** The line for the answer to "start" (R34.2). */
  line(): string | undefined {
    const found = this.#parts.last();
    return found && found.result !== 'in_place' ? STILL_REFUSED : undefined;
  }

  async #send(chat: (text: string) => Promise<boolean>): Promise<void> {
    for (let text = this.#pending[0]; text !== undefined; text = this.#pending[0]) {
      // The all-clear only after a warning, which may have been on its way until now.
      if (text !== ALL_CLEAR || this.#warned) {
        const delivered = await chat(text);
        // One that a change has dropped meanwhile does not hold back what replaced it.
        if (!delivered && this.#pending.includes(text)) {
          this.#retryAt = this.#parts.clock.monotonicMs() + RETRY_MS;
          return;
        }
        if (delivered && text !== ALL_CLEAR) this.#warned = true;
      }
      const at = this.#pending.indexOf(text);
      if (at >= 0) this.#pending.splice(at, 1);
    }
  }
}
