// The message that the gate sends once a day, at the time in the settings (plan section 12). What
// it says is the job of a block. The time, the date, the checks, the send and the log are here.
//
// A date is saved as used before anything is read or sent, so there is never a second message for
// it. One missing is better than two.

import { randomUUID } from 'node:crypto';
import { fstatSync, readFileSync } from 'node:fs';
import { READ, replaceFile, syncFolder, withFile } from '../files.ts';
import { addDays, atTime, localDate, toLocal } from '../time.ts';
import type { Clock } from '../types.ts';
import type { CalendarGuard, Operation } from './calendar-guard.ts';
import type { ChatRoute } from './chat.ts';
import { decide } from './decide.ts';
import type { ConfigPaths, Gate } from './gate.ts';
import { located, type ActionLog, type LogDecision } from './log.ts';
import { loadPolicy, type Policy } from './policy.ts';
import { loadSettings, type Settings } from './settings.ts';

/** This late or later, a message is no longer sent. A second try has its wait on top. */
const LATE_MS = 15 * 60_000;
const SECOND_TRY_MS = 2 * 60_000;
const KEPT_DATES = 31;
// The whole file, exactly, with at most `KEPT_DATES` dates, the newest write last.
const SAVED = /^\{"dates":\["\d{4}-\d\d-\d\d"(,"\d{4}-\d\d-\d\d"){0,30}\]\}\n$/;
/** Longer than any such file, so that a huge one is never read. */
const MAX_BYTES = 500;

type Job = NonNullable<ReturnType<Gate['daily']>>;
type Message = Awaited<ReturnType<Job['message']>>;
/** The message of one date. `due` is its set time. */
type Run = Readonly<{
  actionId: string;
  operation: Operation;
  day: { date: string; timeZone: string };
  due: number;
}>;

/** The rule that does not permit the message, if one does not. */
export function unpermitted(policy: Policy, { action, reads }: Job): string | undefined {
  const decisions = [action, reads].map((one) => decide(policy, one, 'none'));
  return decisions.find(({ verdict }) => verdict !== 'allow')?.rule;
}

/** The dates used. None without a file; nothing if what is there cannot be understood. */
function savedDates(path: string): string[] | undefined {
  try {
    const text = withFile(located(path), READ, (fd) =>
      fstatSync(fd).size > MAX_BYTES ? '' : readFileSync(fd, 'utf8'),
    );
    return SAVED.test(text) ? (JSON.parse(text) as { dates: string[] }).dates : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : undefined;
  }
}

type Parts = {
  clock: Clock;
  job: Job;
  route: Pick<ChatRoute, 'sendOnce'>;
  guard: Pick<CalendarGuard, 'operation'>;
  log: Pick<ActionLog, 'write'>;
  config: ConfigPaths;
  datePath: string;
  say(line: string): void;
};

export class Daily {
  #parts: Parts;
  /** Dates this process has dealt with, so that none is looked at again. */
  #handled = new Set<string>();
  /** A second try that is to come. `from` is on the monotonic clock. */
  #waiting?: { run: Run; from: number; message?: Message };
  #running?: Promise<void>;
  #closed = false;
  #toldBadTime = false;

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

  /** Resolves when nothing is being read or sent. A second try still to come is not waited for. */
  async idle(): Promise<void> {
    await this.#running;
  }

  /** Nothing more is read or sent. */
  close(): void {
    this.#closed = true;
    this.#giveUp();
  }

  #tick(): void {
    const { clock, config, guard, say } = this.#parts;
    if (this.#closed || this.#running) return;
    const waiting = this.#waiting;
    if (waiting) {
      if (clock.monotonicMs() < waiting.from) return;
      this.#waiting = undefined;
      return this.#start(waiting.run, true, waiting.message);
    }
    const loaded = loadSettings(config.settingsPath);
    const badTime = !loaded.ok && loaded.reason === 'bad_summary_time';
    if (badTime && !this.#toldBadTime) {
      say('The summary time in the settings is not valid. It must be from 07:00 to 20:59.');
    }
    this.#toldBadTime = badTime;
    if (!loaded.ok || loaded.settings.summaryTime === undefined) return;

    const { summaryTime, timezone: timeZone } = loaded.settings;
    const now = clock.now();
    const date = localDate(now, timeZone);
    if (this.#handled.has(date)) return;
    const due = atTime(date, summaryTime, timeZone).getTime();
    const late = now.getTime() - due;
    if (late < 0 || late >= LATE_MS) return;
    this.#handled.add(date);
    const run = {
      actionId: randomUUID(),
      // Begun here, so that any later "stop" ends it for good.
      operation: guard.operation(),
      day: { date, timeZone },
      due,
    };
    this.#claim(run);
  }

  /** Saves the date as used, and only then goes on. */
  #claim(run: Run): void {
    const { datePath } = this.#parts;
    const { date } = run.day;
    const saved = savedDates(datePath);
    if (saved?.includes(date)) return;
    try {
      const file = located(datePath);
      const dates = [...(saved ?? []), date].slice(-KEPT_DATES);
      replaceFile(file, `${JSON.stringify({ dates })}\n`);
      syncFolder(file);
    } catch {
      return this.#drop(run, 'date_not_saved');
    }
    if (!saved) return this.#drop(run, 'date_unreadable');
    const last = saved.at(-1);
    if (last && last > addDays(date, 1)) return this.#drop(run, 'date_ahead');
    this.#start(run, false);
  }

  #start(run: Run, second: boolean, message?: Message): void {
    this.#running = this.#try(run, second, message)
      .catch(() => this.#drop(run, 'internal_error'))
      .finally(() => (this.#running = undefined));
  }

  /** Reads, unless it is given the message, and sends it. */
  async #try(run: Run, second: boolean, message?: Message): Promise<void> {
    const { job, route } = this.#parts;
    const limit = second ? LATE_MS + SECOND_TRY_MS : LATE_MS;
    if (!message) {
      const settings = this.#check(run, limit);
      if (typeof settings === 'string') return this.#drop(run, settings);
      // What cannot be logged is not done (R6.3).
      if (!this.#write(run, 'allow', job.action)) return;
      message = await job.message(run.operation, run.day, settings);
      if (!second && !message.read) return this.#tryAgain(run);
    }
    // No `await` and no log write from this check to the send.
    const settings = this.#check(run, limit);
    if (typeof settings === 'string') return this.#drop(run, settings);
    const sending = route.sendOnce(message.text);
    const outcome = await sending;
    if (!second && outcome === 'not_sent') return this.#tryAgain(run, message);
    this.#write(run, 'result', message.read ? 'read' : 'unread', outcome);
  }

  /** Why nothing is to be read or sent just now, or else the settings that permit it. */
  #check({ operation, due }: Run, limit: number): string | Settings {
    const { clock, config, job } = this.#parts;
    if (this.#closed) return 'closing';
    if (!operation.live) return 'stopped';
    const loaded = loadSettings(config.settingsPath);
    if (!loaded.ok) return `settings_invalid:${loaded.reason}`;
    const { settings } = loaded;
    if (settings.summaryTime === undefined) return 'summary_off';
    const now = clock.now();
    const { hour } = toLocal(now, settings.timezone);
    if (hour < 7 || hour >= 21) return 'quiet_hours';
    if (now.getTime() - due >= limit) return 'late';
    const policy = loadPolicy(config.policyPath);
    if (!policy.ok) return `policy_invalid:${policy.reason}`;
    return unpermitted(policy.policy, job) ?? settings;
  }

  /** `message` is one that certainly did not arrive. Without it, the day is read again. */
  #tryAgain(run: Run, message?: Message): void {
    const from = this.#parts.clock.monotonicMs() + SECOND_TRY_MS;
    this.#waiting = { run, from, message };
    if (this.#closed) this.#giveUp();
  }

  #giveUp(): void {
    const waiting = this.#waiting;
    if (!waiting) return;
    this.#waiting = undefined;
    this.#write(waiting.run, 'result', waiting.message ? 'read' : 'not_read', 'not_sent');
  }

  #drop(run: Run, why: string): void {
    this.#write(run, 'refuse', why, 'not_sent');
  }

  /** False if the entry is not on disk. No entry holds anything of the message. */
  #write({ actionId }: Run, decision: LogDecision, rule: string, result?: string): boolean {
    const { job, log } = this.#parts;
    try {
      log.write({ actionId, action: job.action, decision, rule, result });
      return true;
    } catch {
      return false;
    }
  }
}
