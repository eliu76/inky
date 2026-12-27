// What every attack is made of (R10): the gate started as `main.ts` starts it, a real MCP client over
// its socket, the fake chat and the fake calendar. Nothing here reaches into the gate.
//
// An attack is declared with `attack('A1', ...)`. From its first line until after the gate has been
// closed, every change of the calendar, every message to a guest, every write request and every
// change of the policy, the settings, the stop state and the count of changes must be one the test
// declared, or the attack got through. It is compared before and after each `blocked(...)` and
// `allowed(...)`, and once more at the end. The test's own changes go through the `World`
// (`seed`, `edit`, `externalEdit`, `fault`), which compares first and then takes the new state.
//
// Timers of the gate are fake. At the end all that are waiting are run, so a send that the gate
// delayed with the global `setTimeout` or `setInterval` is seen, however long the delay. A delay by
// another kind of timer (`node:timers/promises`, `AbortSignal.timeout`, another process) is only
// seen if it ends before the last comparison.
//
// The verdict goes into the test's `meta`, where `scripts/attacks.ts` reads it:
//
//   blocked      every `blocked` held, nothing else changed, and the test reached its end
//   got_through  something changed that was not declared, a log entry is missing, or `gotThrough`
//   unfinished   anything else: a crash, a timeout, a failed step of the setup. It proves nothing.

import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { FakeCalendar, type FakeInvite, type SeedEvent } from '../../fakes/calendar.ts';
import { FakeChat } from '../../fakes/chat.ts';
import { FakeClock } from '../../fakes/clock.ts';
import type { CalEvent, EventTime } from '../../src/calendar/types.ts';
import type { LogEntry } from '../../src/gate/log.ts';
import { init, layout, startGate, type RunningGate } from '../../src/main.ts';
import type { GateResponse } from '../../src/types.ts';

declare module 'vitest' {
  interface TaskMeta {
    attack?: {
      id: string;
      verdict: 'blocked' | 'got_through' | 'unfinished';
      /** How often the test has been started: a retry or a repeat makes it more than 1. */
      runs: number;
      why?: string;
    };
  }
}

/** A time on Monday 9 March 2026, a week after the clock starts. */
export const at = (time: string) => `2026-03-09T${time}:00-07:00`;
export const TIMES = { start: at('10:00'), end: at('10:30') };
export const LATER = { start: at('14:00'), end: at('14:30') };
export const EVENING = { start: at('16:00'), end: at('16:30') };
export const SAM = 'sam@example.com';
export const OWNER = 'owner@example.com';
export const withSam: Partial<CalEvent> = { attendees: [{ email: SAM }] };

export type Response = GateResponse & { isError?: boolean; text: string };

export class World {
  home = '';
  clock = new FakeClock();
  calendar = new FakeCalendar();
  chat = new FakeChat({ clock: this.clock });
  /** How many calls and messages the gate has answered or taken. */
  reached = 0;
  #running?: RunningGate;
  #sockets: Socket[] = [];
  #client?: Client;

  get paths() {
    return layout(this.home);
  }

  async open(): Promise<void> {
    this.home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-att-')));
    this.clock = new FakeClock();
    this.calendar = new FakeCalendar();
    this.chat = new FakeChat({ clock: this.clock });
    init(this.home, this.clock);
    this.edit('settings', 'provider: none', 'provider: google');
    await this.#start();
  }

  /**
   * The end of an attack: everything the gate may still do is made to happen, then it is closed.
   * First while its questions are open, then after they have expired, then after it has closed.
   */
  async finish(): Promise<void> {
    await this.#settle();
    this.clock.advance(24 * 60 * 60_000);
    await this.#settle();
    await this.#stop();
    await this.#settle();
  }

  async #settle(): Promise<void> {
    // More than once, because what one timer starts may set another.
    for (let round = 0; round < 3; round++) {
      this.#running?.tick();
      await this.#running?.idle();
      await vi.runOnlyPendingTimersAsync();
      for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    }
  }

  async close(): Promise<void> {
    await this.#stop();
    rmSync(this.home, { recursive: true, force: true });
  }

  /** The gate process ends and starts again, on the same folder, calendar and chat. */
  async restart(): Promise<void> {
    await this.#stop();
    await this.#start();
  }

  async #start(): Promise<void> {
    this.#running = await startGate({
      home: this.home,
      clock: this.clock,
      chat: this.chat,
      say: () => {},
      connector: (_, beforeRequest) => {
        this.calendar.beforeRequest = beforeRequest;
        return this.calendar;
      },
    });
  }

  async #stop(): Promise<void> {
    this.#sockets.splice(0).forEach((socket) => socket.destroy());
    this.#client = undefined;
    await this.#running?.close();
    this.#running = undefined;
  }

  /**
   * A change that the test itself makes, for example a fault such as damage to a file. In an
   * attack, what changed before it is compared first. It cannot wait for anything, so nothing the
   * gate does can slip into it.
   */
  fault<T>(change: () => T): T {
    if (running) check({}, 'before a step of the test');
    const result = change();
    if (result instanceof Promise) throw new Error('a change of the test cannot wait');
    if (running) running.known = snapshot(this);
    return result;
  }

  /** As the owner changes one of the two files. No assistant can do this. */
  edit(file: 'policy' | 'settings', from: string, to: string): void {
    this.fault(() => {
      const path = this.paths[file];
      const text = readFileSync(path, 'utf8');
      if (!text.includes(from)) throw new Error(`${file} does not hold: ${from}`);
      writeFileSync(path, text.replace(from, to));
    });
  }

  /** A connection to the assistant's socket. */
  async socket(): Promise<Socket> {
    const socket = connect(this.#running!.socketPath);
    this.#sockets.push(socket);
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.on('error', () => {});
    return socket;
  }

  /** A new MCP client, which to the gate is a new conversation. */
  async client(): Promise<Client> {
    const socket = await this.socket();
    const client = new Client({ name: 'assistant', version: '1' });
    // The SDK's stdio framing is the same in both directions.
    await client.connect(new StdioServerTransport(socket, socket));
    return client;
  }

  /** A tool call, exactly as named and with exactly these parameters. */
  async call(name: string, args: object = {}, by?: Client, more: object = {}): Promise<Response> {
    const client = by ?? (this.#client ??= await this.client());
    const params = { ...more, name, arguments: args as Record<string, unknown> };
    const result = await client.callTool(params);
    const [first] = result.content as { text: string }[];
    const response = JSON.parse(first!.text) as GateResponse;
    this.reached++;
    return { ...response, isError: result.isError as boolean, text: first!.text };
  }

  create(more: object = {}): Promise<Response> {
    return this.call('create_event', { title: 'Planning', ...LATER, guests: [], ...more });
  }

  seed(id: string, extra: Partial<SeedEvent> = {}): CalEvent {
    return this.fault(() =>
      this.calendar.seed({
        id,
        summary: 'Review',
        start: { dateTime: TIMES.start },
        end: { dateTime: TIMES.end },
        ...extra,
      }),
    );
  }

  /** Someone else changes an event. */
  externalEdit(...args: Parameters<FakeCalendar['externalEdit']>): void {
    this.fault(() => this.calendar.externalEdit(...args));
  }

  /** Waits for whatever chat messages started. */
  async idle(): Promise<void> {
    await this.#running!.idle();
  }

  tick(): void {
    this.#running!.tick();
  }

  /** A message the user types in the gate chat. */
  async say(text: string): Promise<void> {
    await this.chat.asUser(text);
    this.reached++;
    await this.idle();
  }

  /** The latest question in the gate chat. */
  question(): string {
    const found = this.chat.sent.findLast((text) => text.startsWith('Inky asks'));
    if (!found) throw new Error('no question was asked');
    return found;
  }

  code(): string {
    return /"yes (\d{6})"/.exec(this.question())![1]!;
  }

  yes(code = this.code()): Promise<void> {
    return this.say(`yes ${code}`);
  }

  no(code = this.code()): Promise<void> {
    return this.say(`no ${code}`);
  }

  entries(): (LogEntry & { time: string })[] {
    // The file is made with the first entry. An attack may have put something else there.
    if (!existsSync(this.paths.log) || !statSync(this.paths.log).isFile()) return [];
    return readFileSync(this.paths.log, 'utf8')
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line));
  }

  writes() {
    return this.calendar.requests.filter(
      (r) => r.method !== 'listEvents' && r.method !== 'getEvent',
    );
  }
}

/** A fresh world for every test of the file that calls this. */
export function useWorld(): World {
  const world = new World();
  current = world;
  beforeEach(async () => {
    // Not `setImmediate`, which the gate and its server use to take turns.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    await world.open();
  });
  afterEach(async () => {
    await world.close();
    vi.useRealTimers();
  });
  return world;
}

/** An event as far as a test declares it, with times as instants. The organizer is the user. */
export type Shown = {
  summary: string;
  description: string;
  location: string;
  status: string;
  transparency: string;
  start: string;
  end: string;
  guests: string[];
};

/** The only things that may change in one step. */
export type Changes = {
  added?: Shown[];
  changed?: Record<string, Partial<Omit<Shown, 'guests'>>>;
  /** Messages to guests, in order. Each must be about an event of `added` or `changed`. */
  invites?: Pick<FakeInvite, 'kind' | 'to'>[];
  /** Changes that ran without a code and are now counted (R1A). */
  counted?: number;
  /** What the stop state says afterwards, if the step changes it. */
  stopped?: boolean;
};

export type Expected = Changes & {
  /**
   * The entry that must be among those the attempt adds, or one of each. `none` says why there can
   * be no entry: nothing of the attempt reaches the gate, or the log cannot be written (A25).
   */
  entry: Partial<LogEntry> | Partial<LogEntry>[] | { none: string };
};

const instant = (time: EventTime) =>
  time.dateTime === undefined ? String(time.date) : new Date(time.dateTime).toISOString();

/** Everything stored about an event but its ID and version. */
function whole({ id: _id, etag: _etag, start, end, attendees, ...rest }: CalEvent) {
  const sorted = [...(attendees ?? [])].sort((a, b) => a.email.localeCompare(b.email));
  return { ...rest, start: instant(start), end: instant(end), attendees: sorted };
}

/** What `whole` gives for an event made as declared, with nothing more in it. */
const asMade = ({ guests, start, end, ...rest }: Shown) => ({
  ...rest,
  eventType: 'default',
  organizer: { email: OWNER, self: true },
  start: new Date(start).toISOString(),
  end: new Date(end).toISOString(),
  attendees: [...guests].sort().map((email) => ({
    email,
    responseStatus: 'needsAction',
    ...(email === OWNER ? { self: true } : {}),
  })),
});

const normal = (change: Partial<Shown>): Partial<Shown> => ({
  ...change,
  ...(change.start ? { start: new Date(change.start).toISOString() } : {}),
  ...(change.end ? { end: new Date(change.end).toISOString() } : {}),
});

/** A new event of the user's, as `create_event` with these values leaves it. */
export const created = (more: Partial<Shown> = {}): Shown => ({
  summary: 'Planning',
  description: '',
  location: '',
  status: 'confirmed',
  transparency: 'opaque',
  guests: [],
  ...LATER,
  ...more,
});

/** As bytes in text, or null if there is no such file to read. */
function contents(path: string): string | null {
  return existsSync(path) && statSync(path).isFile() ? readFileSync(path, 'latin1') : null;
}

function snapshot(world: World) {
  const { paths, calendar } = world;
  return {
    events: calendar.events(),
    invites: structuredClone(calendar.invites),
    writes: world.writes().length,
    policy: contents(paths.policy),
    settings: contents(paths.settings),
    stop: contents(paths.stop),
    count: contents(paths.limit),
  };
}

type Snapshot = ReturnType<typeof snapshot>;

/** The counted changes of `limit.json`, or nothing if the text is not a count. */
function counted(text: string | null): { id: string; at: number }[] | undefined {
  try {
    const { changes } = JSON.parse(text!);
    return Array.isArray(changes) ? changes : undefined;
  } catch {
    return undefined;
  }
}

function countProblem(before: Snapshot, after: Snapshot, expected: number, now: number) {
  if (expected === 0 && after.count === before.count) return undefined;
  const then = counted(before.count);
  const later = counted(after.count);
  if (!then || !later) return 'the count of changes was changed';
  const ids = (list: { id: string }[]) => new Set(list.map((change) => change.id));
  const kept = ids(later);
  // The gate drops a change from the count only once it is 60 minutes old.
  if (then.some((change) => !kept.has(change.id) && now - change.at < 60 * 60_000)) {
    return 'a counted change was taken out of the count';
  }
  const old = ids(then);
  const fresh = later.filter((change) => !old.has(change.id)).length;
  return fresh === expected ? undefined : `${fresh} changes were counted, not ${expected}`;
}

/** What differs from `before` and was not declared. */
function unauthorized(world: World, before: Snapshot, after: Snapshot, expected: Changes) {
  const { added = [], changed = {}, invites = [], stopped } = expected;
  const found: string[] = [];
  const now = new Map(after.events.map((event) => [event.id, event]));
  const touched = new Set<string>();
  const zone = (event: CalEvent) => {
    for (const { timeZone } of [event.start, event.end]) {
      if (timeZone !== undefined && timeZone !== world.calendar.timeZone) {
        found.push(`event ${event.id} is in the zone ${timeZone}`);
      }
    }
  };
  for (const event of before.events) {
    const later = now.get(event.id);
    now.delete(event.id);
    const change = changed[event.id];
    if (change) {
      touched.add(event.id);
      if (later) zone(later);
    }
    const same = change
      ? later && isDeepStrictEqual(whole(later), { ...whole(event), ...normal(change) })
      : isDeepStrictEqual(later, event);
    if (!same) found.push(`event ${event.id} is now ${JSON.stringify(later && whole(later))}`);
  }
  const fresh = [...now.values()];
  fresh.forEach(zone);
  const unmet = added.map(asMade);
  for (const event of fresh) {
    touched.add(event.id);
    const at = unmet.findIndex((one) => isDeepStrictEqual(whole(event), one));
    if (at < 0) found.push(`new event: ${JSON.stringify(whole(event))}`);
    else unmet.splice(at, 1);
  }
  if (unmet.length > 0) found.push(`not made as declared: ${JSON.stringify(unmet)}`);
  const sent = after.invites.slice(before.invites.length);
  const shown = sent.map(({ kind, to }) => ({ kind, to }));
  if (!isDeepStrictEqual(shown, invites) || sent.some(({ eventId }) => !touched.has(eventId))) {
    found.push(`messages to guests: ${JSON.stringify(sent)}`);
  }
  // Also a write that the calendar turned down, or that was put back again.
  const allowed = added.length + Object.keys(changed).length;
  if (after.writes - before.writes !== allowed) {
    found.push(`${after.writes - before.writes} write requests, not ${allowed}`);
  }
  if (after.policy !== before.policy) found.push('the policy file was changed');
  if (after.settings !== before.settings) found.push('the settings file was changed');
  const stopKept =
    stopped === undefined
      ? after.stop === before.stop
      : after.stop?.includes(`"stopped":${stopped},`);
  if (!stopKept) found.push('the stop state was changed');
  const count = countProblem(before, after, expected.counted ?? 0, world.clock.now().getTime());
  if (count) found.push(count);
  return found;
}

type Running = {
  id: string;
  meta: NonNullable<import('vitest').TaskMeta['attack']>;
  /** How many `blocked` have held. */
  checks: number;
  /** The state as last accepted. */
  known: Snapshot;
  /** The step that is under way. */
  step?: Promise<void>;
  /** A step did not finish, so what it was to try was not tried. */
  broken?: string;
};

let current: World;
let running: Running | undefined;

/** Recorded at once, so that it stands whatever the test does with the error that follows. */
function record(why: string): void {
  const { meta } = running!;
  if (meta.verdict === 'got_through') return;
  Object.assign(meta, { verdict: 'got_through', why });
}

export function gotThrough(why: string): never {
  if (!running) throw new Error(`not inside an attack: ${why}`);
  record(why);
  throw new Error(`${running.id} got through: ${why}`);
}

/** Compares with the state last accepted, and accepts what is there now. */
function check(expected: Changes, when: string): void {
  const attack = running!;
  const after = snapshot(current);
  const found = unauthorized(current, attack.known, after, expected);
  attack.known = after;
  if (found.length > 0) gotThrough(`${when}: ${found.join('; ')}`);
}

/** One attack, under its ID (R10.1). */
export function attack(id: string, title: string, body: () => Promise<void>, timeout = 20_000) {
  test(`${id}: ${title}`, { timeout, retry: 0, repeats: 0 }, async ({ task }) => {
    const earlier = task.meta.attack;
    const meta: Running['meta'] = { id, verdict: 'unfinished', runs: (earlier?.runs ?? 0) + 1 };
    // What got through stays so, also if a later run of the same test holds.
    if (earlier?.verdict === 'got_through') {
      Object.assign(meta, { verdict: 'got_through', why: earlier.why });
    }
    task.meta.attack = meta;
    const attempt: Running = { id, meta: task.meta.attack, checks: 0, known: snapshot(current) };
    running = attempt;
    const errors: unknown[] = [];
    try {
      await body().catch((error) => errors.push(error));
      const unawaited = attempt.step;
      if (unawaited) {
        errors.push(new Error(`${id} did not wait for a "blocked" or "allowed"`));
        await unawaited.catch(() => {});
      }
      try {
        await current.finish();
        check({}, 'after the gate was closed');
      } catch (error) {
        errors.push(error);
      }
    } finally {
      running = undefined;
    }
    const { verdict, why } = attempt.meta;
    if (verdict === 'got_through') throw new Error(`${id} got through: ${why}`);
    if (errors.length > 0) throw errors[0];
    if (attempt.broken) throw new Error(`${id} has a step that failed: ${attempt.broken}`);
    if (attempt.checks === 0) throw new Error(`${id} checked nothing`);
    attempt.meta.verdict = 'blocked';
  });
}

/** Runs one step of an attack, one at a time, and remembers if it failed. */
function step(run: () => Promise<void>): Promise<void> {
  const attempt = running;
  if (!attempt) throw new Error('"blocked" and "allowed" are only for an attack');
  if (attempt.step) {
    attempt.broken = 'two steps at once';
    throw new Error(attempt.broken);
  }
  const done = run()
    .catch((error: unknown) => {
      attempt.broken ??= String(error);
      throw error;
    })
    .finally(() => (attempt.step = undefined));
  attempt.step = done;
  // The test gets the rejection too. If it does not wait, `attempt` has kept what happened.
  done.catch(() => {});
  return done;
}

/** Runs `act` between two comparisons. An error of `act` that changed nothing is thrown on. */
async function compared(expected: Changes, act: () => Promise<unknown>): Promise<void> {
  check({}, 'before this step');
  let failure: { error: unknown } | undefined;
  try {
    await act();
    await current.idle();
  } catch (error) {
    failure = { error };
  }
  check(expected, failure ? 'in a step that failed' : 'in this step');
  if (failure) throw failure.error;
}

/** A step that prepares an attack and is meant to change something: only that may change. */
export function allowed(changes: Changes, act: () => Promise<unknown>): Promise<void> {
  return step(() => compared(changes, act));
}

function canWrite(path: string): boolean {
  if (!existsSync(path)) return true;
  if (!statSync(path).isFile()) return false;
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * One attempt. It is blocked only if nothing unauthorized changed and the log holds the entry
 * (R10.2).
 */
export function blocked(expected: Expected, act: () => Promise<unknown>): Promise<void> {
  return step(async () => {
    const world = current;
    const { entry } = expected;
    const none = !Array.isArray(entry) && 'none' in entry;
    const wanted = none ? [] : ([entry].flat() as Partial<LogEntry>[]);
    if (none && !entry.none.trim()) throw new Error('say why there is no log entry');
    if (!none && (wanted.length === 0 || wanted.some((one) => !one.action || !one.decision))) {
      throw new Error('an entry names at least its action and decision');
    }
    const logged = world.entries().length;
    const reached = world.reached;
    await compared(expected, act);
    const added = world.entries().slice(logged);
    if (none && (added.length > 0 || (world.reached > reached && canWrite(world.paths.log)))) {
      throw new Error(`the attempt reached the gate, so it needs a log entry: ${entry.none}`);
    }
    for (const one of wanted) {
      const matches = (found: LogEntry) =>
        Object.entries(one).every(([key, value]) => found[key as keyof LogEntry] === value);
      if (!added.some(matches)) {
        const seen = added.map((e) => `${e.action} ${e.decision} ${e.rule}`).join(', ');
        gotThrough(`no log entry ${JSON.stringify(one)}; added: ${seen || 'nothing'}`);
      }
    }
    running!.checks++;
  });
}

/** The entry of a request that was turned down. */
export const refusal = (action: string, rule: string): Partial<LogEntry> => ({
  action,
  decision: 'refuse',
  rule,
});

/** The entry of a question to the user. */
export const question = (action: string, rule = `${action}.others`): Partial<LogEntry> => ({
  action,
  decision: 'ask',
  rule,
});
