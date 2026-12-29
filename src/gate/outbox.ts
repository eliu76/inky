// The messages a block has the gate send, each at its own time (plan section 15.2). Which are due is
// the job of the block. The checks, the send and the log are here: "stop" and the policy are looked
// at just before each message, and what cannot be logged is not sent. So is a read that an outbox
// needs first.

import { randomUUID } from 'node:crypto';
import type { Clock } from '../types.ts';
import { NotRead, type Message, type Outbox, type Outcome, type Source } from './block.ts';
import type { CalendarGuard, Operation } from './calendar-guard.ts';
import type { ChatRoute } from './chat.ts';
import { decide } from './decide.ts';
import type { ConfigPaths } from './gate.ts';
import type { ActionLog, LogDecision } from './log.ts';
import { loadPolicy, type Policy } from './policy.ts';
import { loadSettings, type Settings } from './settings.ts';

/** After a message was refused or did not surely arrive. */
const RETRY_MS = 60_000;
/** Stands for the note among the IDs of messages. */
const NOTE = 'note';
/** And this one for the read. */
const LOOK = 'look';

const BAD_MINUTES =
  'eventReminderMinutes in the settings is not valid. It must be a whole number from 5 to 120.';

/** The first policy line of these messages that does not permit, if one does not. */
export function unpermitted(policy: Policy, { action, look }: Outbox) {
  return [action, ...(look ? [look.reads] : [])]
    .map((line) => ({ line, ...decide(policy, line, 'none') }))
    .find(({ verdict }) => verdict !== 'allow');
}

type Parts = {
  clock: Clock;
  outbox: Outbox;
  route: Pick<ChatRoute, 'sendOnce'>;
  guard: Pick<CalendarGuard, 'operation' | 'state'>;
  log: Pick<ActionLog, 'write'>;
  config: ConfigPaths;
  /** Of an outbox with a `look`: what it reads through. */
  source?(operation: Operation, settings: Settings): Source<unknown> | undefined;
  say?(line: string): void;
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
  #toldBadMinutes = false;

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
    const { clock, config, guard, outbox, route, say } = this.#parts;
    if (this.#closed) return;
    const loaded = loadSettings(config.settingsPath);
    const badMinutes = !loaded.ok && loaded.reason === 'bad_reminder_minutes';
    if (badMinutes && !this.#toldBadMinutes) say?.(BAD_MINUTES);
    this.#toldBadMinutes = badMinutes;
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
    const { look } = outbox;
    if (look && this.#free(LOOK) && look.wanted(now, timezone)) {
      this.#start(LOOK, () => this.#look(look, now, loaded.settings));
    }
    for (const message of outbox.due(now, timezone)) {
      const { actionId } = message;
      if (this.#free(actionId)) this.#start(actionId, () => this.#send(message));
    }
  }

  async #look(look: NonNullable<Outbox['look']>, now: Date, settings: Settings): Promise<void> {
    const { guard, source } = this.#parts;
    const actionId = randomUUID();
    if (!this.#permitted(LOOK, actionId)) return;
    const operation = guard.operation();
    const write = (decision: LogDecision, rule: string, result?: string) =>
      this.#write(actionId, decision, rule, result, look.reads);
    if (!write('allow', look.reads)) return this.#wait(LOOK);
    try {
      await look.run(source?.(operation, settings), now, settings.timezone);
      operation.assertLive();
      write('result', 'ok', 'ok');
    } catch (error) {
      const why = error instanceof NotRead ? error.reason : 'internal_error';
      write('result', 'failed', operation.live ? why : 'stopped');
      this.#wait(LOOK);
    }
  }

  /** Asks the policy now. A refusal is logged, under the line that refused, and waited out. */
  #permitted(id: string, actionId: string): boolean {
    const { config, outbox } = this.#parts;
    const policy = loadPolicy(config.policyPath);
    const refused = policy.ok
      ? unpermitted(policy.policy, outbox)
      : { line: outbox.action, rule: `policy_invalid:${policy.reason}` };
    if (!refused) return true;
    const { line, rule } = refused;
    const key = `${id} ${rule}`;
    if (!this.#refused.has(key) && this.#write(actionId, 'refuse', rule, undefined, line)) {
      this.#refused.add(key);
    }
    this.#wait(id);
    return false;
  }

  async #send(message: Message): Promise<void> {
    const { guard, outbox, route } = this.#parts;
    const { actionId, text } = message;
    if (!this.#permitted(actionId, actionId)) return;
    const operation = guard.operation();
    if (!this.#write(actionId, 'allow', outbox.action)) return this.#wait(actionId);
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
  #write(
    actionId: string,
    decision: LogDecision,
    rule: string,
    result?: string,
    action = this.#parts.outbox.action,
  ): boolean {
    const { log } = this.#parts;
    try {
      log.write({ actionId, action, decision, rule, result });
      return true;
    } catch {
      return false;
    }
  }
}
