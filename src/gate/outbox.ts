// The messages a block has the gate send, each at its own time (plan section 15.2). Which are due is
// the job of the block. The checks, the send and the log are here: "stop" and the policy are looked
// at just before each message, and what cannot be logged is not sent.

import type { Clock } from '../types.ts';
import type { Message, Outbox, Outcome } from './block.ts';
import type { CalendarGuard } from './calendar-guard.ts';
import type { ChatRoute } from './chat.ts';
import { decide } from './decide.ts';
import type { ConfigPaths } from './gate.ts';
import type { ActionLog, LogDecision } from './log.ts';
import { loadPolicy } from './policy.ts';
import { loadSettings } from './settings.ts';

/** After a message was refused or did not surely arrive. */
const RETRY_MS = 60_000;
/** Stands for the note among the IDs of messages. */
const NOTE = 'note';

type Parts = {
  clock: Clock;
  outbox: Outbox;
  route: Pick<ChatRoute, 'sendOnce'>;
  guard: Pick<CalendarGuard, 'operation' | 'state'>;
  log: Pick<ActionLog, 'write'>;
  config: ConfigPaths;
};

export class Sender {
  #parts: Parts;
  /** By action ID: what is being sent now. */
  #sending = new Map<string, Promise<void>>();
  /** By action ID: from when, on the monotonic clock, it is tried again. */
  #waits = new Map<string, number>();
  /** The refusals already logged, so that each is logged once. */
  #refused = new Set<string>();
  #closed = false;

  constructor(parts: Parts) {
    this.#parts = parts;
  }

  /** Starts what is due. It never throws: the gate goes on whatever fails here. */
  tick(): void {
    try {
      this.#tick();
    } catch {
      // Without the error, which may hold text from outside.
    }
  }

  /** Resolves when nothing is being sent. */
  async idle(): Promise<void> {
    await Promise.all(this.#sending.values());
  }

  /** Nothing more is sent. */
  close(): void {
    this.#closed = true;
  }

  #tick(): void {
    const { clock, config, guard, outbox, route } = this.#parts;
    if (this.#closed) return;
    const loaded = loadSettings(config.settingsPath);
    if (!loaded.ok) return;
    const now = clock.now();
    const { timezone } = loaded.settings;
    if (guard.state.stopped) return outbox.drop(now, timezone);
    const note = this.#free(NOTE) ? outbox.note() : undefined;
    if (note) {
      this.#start(NOTE, async () => {
        const outcome = await route.sendOnce(note.text);
        note.done(outcome);
        if (outcome === 'not_sent') this.#wait(NOTE);
      });
    }
    for (const message of outbox.due(now, timezone)) {
      const { actionId } = message;
      if (this.#free(actionId)) this.#start(actionId, () => this.#send(message));
    }
  }

  async #send(message: Message): Promise<void> {
    const { config, guard, outbox, route } = this.#parts;
    const { actionId, text } = message;
    const policy = loadPolicy(config.policyPath);
    const { verdict, rule } = policy.ok
      ? decide(policy.policy, outbox.action, 'none')
      : { verdict: 'refuse', rule: `policy_invalid:${policy.reason}` };
    if (verdict !== 'allow') {
      const key = `${actionId} ${rule}`;
      if (!this.#refused.has(key) && this.#write(actionId, 'refuse', rule)) this.#refused.add(key);
      return this.#wait(actionId);
    }
    const operation = guard.operation();
    if (!this.#write(actionId, 'allow', rule)) return this.#wait(actionId);
    if (!message.claim()) {
      this.#write(actionId, 'result', 'not_claimed', 'not_sent');
      return this.#wait(actionId);
    }
    // No `await` from this check to the send.
    const live = operation.live;
    const outcome: Outcome = live ? await route.sendOnce(text) : 'not_sent';
    message.done(outcome);
    this.#write(actionId, 'result', live ? 'send' : 'stopped', outcome);
    if (outcome !== 'sent') this.#wait(actionId);
  }

  #free(id: string): boolean {
    return !this.#sending.has(id) && this.#parts.clock.monotonicMs() >= (this.#waits.get(id) ?? 0);
  }

  #wait(id: string): void {
    this.#waits.set(id, this.#parts.clock.monotonicMs() + RETRY_MS);
  }

  /** `work` begins at once. */
  #start(id: string, work: () => Promise<void>): void {
    const running: Promise<void> = work()
      // What could not be finished is found as interrupted, or tried again.
      .catch(() => this.#wait(id))
      .finally(() => this.#sending.delete(id));
    this.#sending.set(id, running);
  }

  /** False if the entry is not on disk. No entry holds anything of the message. */
  #write(actionId: string, decision: LogDecision, rule: string, result?: string): boolean {
    const { log, outbox } = this.#parts;
    try {
      log.write({ actionId, action: outbox.action, decision, rule, result });
      return true;
    } catch {
      return false;
    }
  }
}
