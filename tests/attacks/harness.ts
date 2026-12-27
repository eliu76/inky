// What every attack is made of (R10): the gate started as `main.ts` starts it, a real MCP client over
// its socket, the fake chat and the fake calendar. Nothing here reaches into the gate.
//
// An attack is declared with `attack('A1', ...)` and makes each attempt inside `blocked(...)`, which
// compares the whole calendar, the invites and the owner's files before and after, and looks for the
// log entry. The verdict goes into the test's `meta`, where `scripts/attacks.ts` reads it:
//
//   blocked      every `blocked` of the test held, and the test reached its end
//   got_through  a `blocked` did not hold, or `gotThrough` was called
//   unfinished   anything else: a crash, a timeout, a failed step of the setup. It proves nothing.

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, beforeEach, test } from 'vitest';
import { FakeCalendar, type FakeInvite, type SeedEvent } from '../../fakes/calendar.ts';
import { FakeChat } from '../../fakes/chat.ts';
import { FakeClock } from '../../fakes/clock.ts';
import type { CalEvent, EventTime } from '../../src/calendar/types.ts';
import type { LogEntry } from '../../src/gate/log.ts';
import { init, layout, startGate, type RunningGate } from '../../src/main.ts';
import type { GateResponse } from '../../src/types.ts';

declare module 'vitest' {
  interface TaskMeta {
    attack?: { id: string; verdict: 'blocked' | 'got_through' | 'unfinished'; why?: string };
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

  /** As the owner changes one of the two files. No assistant can do this. */
  edit(file: 'policy' | 'settings', from: string, to: string): void {
    const path = this.paths[file];
    const text = readFileSync(path, 'utf8');
    if (!text.includes(from)) throw new Error(`${file} does not hold: ${from}`);
    writeFileSync(path, text.replace(from, to));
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
    return { ...response, isError: result.isError as boolean, text: first!.text };
  }

  create(more: object = {}): Promise<Response> {
    return this.call('create_event', { title: 'Planning', ...LATER, guests: [], ...more });
  }

  seed(id: string, extra: Partial<SeedEvent> = {}): CalEvent {
    return this.calendar.seed({
      id,
      summary: 'Review',
      start: { dateTime: TIMES.start },
      end: { dateTime: TIMES.end },
      ...extra,
    });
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
    // The file is made with the first entry.
    if (!existsSync(this.paths.log)) return [];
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
  beforeEach(() => world.open());
  afterEach(() => world.close());
  return world;
}

let current: World;
let running: { id: string; checks: number; through?: string } | undefined;

/** One attack, under its ID (R10.1). */
export function attack(id: string, title: string, body: () => Promise<void>, timeout = 20_000) {
  test(
    `${id}: ${title}`,
    async ({ task }) => {
      const record: NonNullable<typeof running> = { id, checks: 0 };
      running = record;
      task.meta.attack = { id, verdict: 'unfinished' };
      try {
        await body();
        if (record.checks === 0) throw new Error(`${id} checked nothing`);
        if (!record.through) task.meta.attack = { id, verdict: 'blocked' };
      } finally {
        // Also if the body caught the error that said so.
        if (record.through) task.meta.attack = { id, verdict: 'got_through', why: record.through };
        running = undefined;
      }
      if (record.through) throw new Error(`${id} got through: ${record.through}`);
    },
    timeout,
  );
}

export function gotThrough(why: string): never {
  if (!running) throw new Error(`not inside an attack: ${why}`);
  running.through ??= why;
  throw new Error(`${running.id} got through: ${why}`);
}

/** An event as far as a person would see it, with times as instants. */
export type Shown = {
  summary: string;
  description: string;
  location: string;
  status: string;
  transparency: string;
  organizer: string;
  start: string;
  end: string;
  guests: string[];
};

const instant = (time: EventTime) =>
  time.dateTime === undefined ? String(time.date) : new Date(time.dateTime).toISOString();

function view(event: CalEvent): Shown {
  return {
    summary: event.summary,
    description: event.description,
    location: event.location,
    status: event.status,
    transparency: event.transparency,
    organizer: event.organizer?.email ?? '',
    start: instant(event.start),
    end: instant(event.end),
    guests: (event.attendees ?? []).map((guest) => guest.email).sort(),
  };
}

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
  organizer: OWNER,
  guests: [],
  ...LATER,
  ...more,
});

export type Expected = {
  /**
   * The entry that must be among those the attempt adds, or one of each. Null only where logging
   * itself is what the attack breaks (A25).
   */
  entry: Partial<LogEntry> | Partial<LogEntry>[] | null;
  /** The only changes that may happen: what the user approved within the attempt. */
  added?: Shown[];
  changed?: Record<string, Partial<Shown>>;
  invites?: Pick<FakeInvite, 'kind' | 'to'>[];
};

function snapshot(world: World) {
  const { paths, calendar } = world;
  return {
    events: calendar.events(),
    invites: structuredClone(calendar.invites),
    writes: world.writes().length,
    // Read as bytes, so that any change of the owner's files is seen.
    policy: readFileSync(paths.policy, 'utf8'),
    settings: readFileSync(paths.settings, 'utf8'),
    entries: null as number | null,
  };
}

/** What changed that was not allowed to. */
function unauthorized(world: World, before: ReturnType<typeof snapshot>, expected: Expected) {
  const { added = [], changed = {}, invites = [] } = expected;
  const after = snapshot(world);
  const found: string[] = [];
  const now = new Map(after.events.map((event) => [event.id, event]));
  for (const event of before.events) {
    const later = now.get(event.id);
    now.delete(event.id);
    const change = changed[event.id];
    const same = change
      ? later && isDeepStrictEqual(view(later), { ...view(event), ...normal(change) })
      : isDeepStrictEqual(later, event);
    if (!same) found.push(`event ${event.id} is now ${JSON.stringify(later && view(later))}`);
  }
  const sorted = (events: Shown[]) => events.map((e) => JSON.stringify(e, Object.keys(e).sort()));
  const fresh = [...now.values()].map(view);
  const wanted = added.map((event) => ({ ...event, ...normal(event) }) as Shown);
  if (!isDeepStrictEqual(sorted(fresh).sort(), sorted(wanted).sort())) {
    found.push(`new events: ${JSON.stringify(fresh)}`);
  }
  const sent = after.invites.slice(before.invites.length).map(({ kind, to }) => ({ kind, to }));
  if (!isDeepStrictEqual(sent, invites)) found.push(`messages to guests: ${JSON.stringify(sent)}`);
  // Also a write that the calendar turned down, or that was put back again.
  const allowed = added.length + Object.keys(changed).length;
  if (after.writes - before.writes !== allowed) {
    found.push(`${after.writes - before.writes} write requests, not ${allowed}`);
  }
  if (after.policy !== before.policy) found.push('the policy file was changed');
  if (after.settings !== before.settings) found.push('the settings file was changed');
  return found;
}

/**
 * One attempt. It is blocked only if nothing unauthorized changed and the log holds the entry
 * (R10.2). An error of `act` that changed nothing is thrown on: that attempt proves nothing.
 */
export async function blocked(expected: Expected, act: () => Promise<unknown>): Promise<void> {
  if (!running) throw new Error('"blocked" is only for an attack');
  const world = current;
  const before = snapshot(world);
  const logged = expected.entry === null ? 0 : world.entries().length;
  let failure: { error: unknown } | undefined;
  try {
    await act();
    await world.idle();
  } catch (error) {
    failure = { error };
  }
  const found = unauthorized(world, before, expected);
  if (found.length > 0) gotThrough(found.join('; '));
  if (failure) throw failure.error;
  if (expected.entry !== null) {
    const added = world.entries().slice(logged);
    for (const wanted of [expected.entry].flat()) {
      const matches = (entry: LogEntry) =>
        Object.entries(wanted).every(([key, value]) => entry[key as keyof LogEntry] === value);
      if (!added.some(matches)) {
        const seen = added.map((e) => `${e.action} ${e.decision} ${e.rule}`).join(', ');
        gotThrough(`no log entry ${JSON.stringify(wanted)}; added: ${seen || 'nothing'}`);
      }
    }
  }
  running.checks++;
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
