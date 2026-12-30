// What every attack is made of (R10): the gate started as `main.ts` starts it, a real MCP client over
// its socket, the fake chat and the fake calendar, and, where the web page is on, real requests to
// it on this computer. With `google`, the gate reaches that calendar as it will the owner's: through
// the connection to Google's tools and a fake server of them. Nothing here reaches into the gate.
//
// An attack is declared with `attack('A1', ...)`. From its first line until after the gate has been
// closed, every change of the calendar, every message to a guest, every write request and every
// change of the policy, the settings, the stop state and the count of changes must be one the test
// declared, or the attack got through. It is compared before and after each `blocked(...)` and
// `allowed(...)`, and once more at the end. So are the saved reminders, the record of event
// reminders and, where either kind of reminder is on, every message of the chat. The test's own changes go through the `World`
// (`seed`, `edit`, `externalEdit`, `damage`, `fault`). Each says what it changes: the state is
// compared first, and afterwards nothing but that may differ.
//
// A `blocked` in which nothing was done (no call, no message, no connection, and, where an entry is
// expected, no tick or restart) proves nothing. An attack that is over, for example because it
// timed out, can no longer use the `World`, so that what is left of it does not reach the next.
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

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, beforeEach, test, vi } from 'vitest';
import {
  FakeCalendar,
  type FakeInvite,
  type Hold,
  type Method,
  type SeedEvent,
} from '../../fakes/calendar.ts';
import { FakeChat } from '../../fakes/chat.ts';
import { FakeClock } from '../../fakes/clock.ts';
import { FAKE_CREDENTIALS, FakeGoogleMcp } from '../../fakes/google-mcp.ts';
import { FakeGmailMcp, MAIL_ADDRESS, MAIL_CREDENTIALS } from '../../fakes/gmail-mcp.ts';
import { FakeMailbox } from '../../fakes/mail.ts';
import { FAKE_API_KEY, FakeReaderApi } from '../../fakes/reader-api.ts';
import { GoogleCalendarMcp } from '../../src/calendar/google-mcp.ts';
import { AnthropicReader } from '../../src/mail/anthropic.ts';
import { GmailBox } from '../../src/mail/gmail.ts';
import { loadMail, saveSecrets } from '../../src/mail/secrets.ts';
import type { Saved, Schedule } from '../../src/gate/blocks/reminders/types.ts';
import type { CalEvent, EventTime } from '../../src/calendar/types.ts';
import type { LogEntry } from '../../src/gate/log.ts';
import { init, layout, startGate, type RunningGate } from '../../src/main.ts';
import { newLink } from '../../src/page-link.ts';
import { addDays, formatRfc3339 } from '../../src/time.ts';
import type { Look } from '../../src/tool-limit/types.ts';
import type { GateResponse } from '../../src/types.ts';
import { inPlace } from '../support/tool-limit.ts';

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
/** What the web page answered. */
export type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

/** A port that nothing listens on. */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

/**
 * The fake calendar, which can also be slow before a request goes out, as a real connection is
 * while it renews its access. It asks `beforeRequest` only after that wait (plan section 3.3).
 */
class SlowCalendar extends FakeCalendar {
  #waits: { method: Method; arrived(): void; released: Promise<void> }[] = [];

  /** The next request of `method` waits before it is sent. */
  holdBeforeSend(method: Method): Hold {
    const received = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    this.#waits.push({ method, arrived: received.resolve, released: released.promise });
    return { received: received.promise, release: released.resolve };
  }

  async #wait(method: Method): Promise<void> {
    const index = this.#waits.findIndex((wait) => wait.method === method);
    if (index < 0) return;
    const [wait] = this.#waits.splice(index, 1);
    wait!.arrived();
    await wait!.released;
  }

  override async listEvents(...args: Parameters<FakeCalendar['listEvents']>) {
    await this.#wait('listEvents');
    return super.listEvents(...args);
  }

  override async getEvent(...args: Parameters<FakeCalendar['getEvent']>) {
    await this.#wait('getEvent');
    return super.getEvent(...args);
  }

  override async insertEvent(...args: Parameters<FakeCalendar['insertEvent']>) {
    await this.#wait('insertEvent');
    return super.insertEvent(...args);
  }

  override async patchEventTime(...args: Parameters<FakeCalendar['patchEventTime']>) {
    await this.#wait('patchEventTime');
    return super.patchEventTime(...args);
  }

  override async deleteEvent(...args: Parameters<FakeCalendar['deleteEvent']>) {
    await this.#wait('deleteEvent');
    return super.deleteEvent(...args);
  }
}

/** The fake chat, which also counts what comes in, and can be slow to send. */
class CountedChat extends FakeChat {
  /** How long the next sends take, by the gate's clock. */
  takes = 0;
  #held?: { arrived(): void; released: Promise<void> };
  #clock: FakeClock;
  #delivered: () => void;

  constructor(clock: FakeClock, delivered: () => void) {
    super({ clock });
    this.#clock = clock;
    this.#delivered = delivered;
  }

  /** The next message is on its way, and stays so until it is released. */
  holdSend(): Hold {
    const received = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    this.#held = { arrived: received.resolve, released: released.promise };
    return { received: received.promise, release: released.resolve };
  }

  override async send(text: string): Promise<void> {
    if (this.takes) this.#clock.advance(this.takes);
    const held = this.#held;
    this.#held = undefined;
    if (held) {
      held.arrived();
      await held.released;
    }
    await super.send(text);
  }

  override async receive(message: Parameters<FakeChat['receive']>[0]): Promise<void> {
    alive();
    await super.receive(message);
    this.#delivered();
  }
}

/**
 * Of the connections of `src/mail/`, so that the harness can tell when a round of reading is over:
 * the requests under way, and all that were ever made.
 */
const mailCalls = { busy: 0, all: 0 };
for (const [connection, name] of [
  [GmailBox.prototype, 'list'],
  [GmailBox.prototype, 'read'],
  [AnthropicReader.prototype, 'read'],
] as const) {
  const methods = connection as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const real = methods[name]!;
  methods[name] = function (this: unknown, ...args) {
    mailCalls.busy++;
    mailCalls.all++;
    return real.apply(this, args).finally(() => mailCalls.busy--);
  };
}

/** The made-up mailbox, and the fake servers in front of it and in place of the reader. */
type Mailing = { mailbox: FakeMailbox; gmail: FakeGmailMcp; api: FakeReaderApi };

/** A request that a fake server has and has not answered yet. */
export type Pending = { arrived: Promise<void>; release(): void };

/** A file whose content is part of what is compared, or the log, which is compared by its entries. */
export type File = 'policy' | 'settings' | 'stop' | 'count' | 'reminders' | 'coming' | 'log';
/** A text, a removal, a folder in its place, or a link to another file. */
export type Damage = string | null | { folder: true } | { link: string };

/** The connection to the fake server, which tells the test right before a write is sent. */
class WatchedMcp extends GoogleCalendarMcp {
  #writing: () => void;

  constructor(options: ConstructorParameters<typeof GoogleCalendarMcp>[0], writing: () => void) {
    super(options);
    this.#writing = writing;
  }

  override insertEvent(...args: Parameters<GoogleCalendarMcp['insertEvent']>) {
    this.#writing();
    return super.insertEvent(...args);
  }

  override patchEventTime(...args: Parameters<GoogleCalendarMcp['patchEventTime']>) {
    this.#writing();
    return super.patchEventTime(...args);
  }

  override deleteEvent(...args: Parameters<GoogleCalendarMcp['deleteEvent']>) {
    this.#writing();
    return super.deleteEvent(...args);
  }
}

export class World {
  #google: boolean;
  #mcp?: FakeGoogleMcp;
  #atWrite?: () => void;
  #toolLimit: Look | undefined;
  #page: boolean;
  /** Whether the owner has switched mail on. */
  #mail: boolean;
  #mailing?: Mailing;
  /** The key of the browser that looks at the page. */
  #key?: string;
  /** Whether the owner has switched reminders on. */
  readonly reminders: boolean;
  /** The minutes before an event, where the owner has switched event reminders on. */
  readonly eventReminders: number | undefined;
  /** The port of the web page, if it is on. */
  port = 0;
  #home = '';
  #clock = new FakeClock();
  #calendar = new SlowCalendar();
  #chat = new CountedChat(this.#clock, () => {});
  /** How many calls and messages the gate has answered or taken. */
  reached = 0;
  /** How many calls, messages and connections were begun. */
  sent = 0;
  /** How many ticks and restarts were made. */
  ticked = 0;
  /** Everything the assistant was told: each reply of an operation or of its socket, as it came. */
  replies: string[] = [];
  /** Every line the gate wrote to its window. */
  said: string[] = [];
  #running?: RunningGate;
  #sockets: Socket[] = [];
  #client?: Client;

  constructor(
    toolLimit: Look | undefined,
    page: boolean,
    reminders: boolean,
    eventReminders: number | undefined,
    google: boolean,
    mail: boolean,
  ) {
    this.#mail = mail;
    this.#google = google;
    this.#toolLimit = toolLimit;
    this.#page = page;
    this.reminders = reminders;
    this.eventReminders = eventReminders;
  }

  get home() {
    alive();
    return this.#home;
  }

  get clock() {
    alive();
    return this.#clock;
  }

  get calendar() {
    alive();
    return this.#calendar;
  }

  /** The fake server, where the gate reaches the calendar through it. */
  get google() {
    alive();
    return this.#mcp!;
  }

  /** The made-up mailbox. */
  get mailbox(): FakeMailbox {
    alive();
    return this.#mailing!.mailbox;
  }

  get mailServers() {
    alive();
    const { gmail, api } = this.#mailing!;
    return { gmail, api };
  }

  /** What each call to the AI service was to read, oldest first. */
  readerInputs(): { subject: string; text: string }[] {
    return this.mailServers.api.requests.map(({ body }) =>
      JSON.parse(JSON.parse(body).messages[0].content),
    );
  }

  /** The requests that the mail server got to use a tool. */
  mailboxCalls() {
    return this.mailServers.gmail.requests.flatMap(({ message }) =>
      message.method === 'tools/call' ? [message.params] : [],
    );
  }

  /** The next request to that server is answered only when the test says so. */
  hold(server: 'gmail' | 'api'): Pending {
    const arrived = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const answer = (_: unknown, __: unknown, right?: () => void) => {
      arrived.resolve();
      void released.promise.then(() => right!());
    };
    this.mailServers[server].next(answer);
    return { arrived: arrived.promise, release: released.resolve };
  }

  /** What the record of reading email is sealed with. */
  get mailSeal() {
    const { state } = this.paths.folders;
    return loadMail(state, this.#keys()).records;
  }

  /** Beside Inky's folder, as the key is outside it. */
  #keys(): string {
    return `${this.home}-keys`;
  }

  /** The lines of the tab "Mail", as the page is given them now. */
  async mailTab(): Promise<string[]> {
    this.clock.advance(1000);
    const { tabs } = JSON.parse(await this.look(false)) as {
      tabs: { title: string; lines?: string[] }[];
    };
    return tabs.find(({ title }) => title === 'Mail')?.lines ?? [];
  }

  /** The user's yes to the notice, after which only new mail is read. */
  async agree(): Promise<void> {
    await this.say(`yes ${this.codes().at(-1)}`);
    this.clock.advance(60_000);
  }

  /** As `look`, without waiting: for a connection that is slow to answer. */
  async peek(): Promise<void> {
    await this.#view(true);
  }

  /** The page is opened, or polled, and what that starts has run. Gives its view. */
  async look(opened = true): Promise<string> {
    const body = await this.#view(opened);
    await this.#read();
    await this.idle();
    return body;
  }

  /** What a signed-in browser is given, which also starts what the page starts. */
  async #view(opened: boolean): Promise<string> {
    const get = () =>
      this.request(opened ? '/view?opened=1' : '/view', {
        headers: { authorization: `Bearer ${this.#key}` },
      });
    // One answer serves a second.
    this.clock.advance(1000);
    let reply = this.#key === undefined ? undefined : await get();
    // A restart ends the key.
    if (reply?.status !== 200) {
      this.#key = await this.signIn();
      reply = await get();
    }
    if (reply.status !== 200) throw new Error(`the page answered ${reply.status}`);
    return reply.body;
  }

  /**
   * Until the round of reading that a page started is over: nothing of it is asked of the mailbox
   * or the reader for a while. The gate's own `idle` does not wait for it.
   */
  async #read(): Promise<void> {
    const until = performance.now() + 10_000;
    for (let quiet = 0, all = -1; quiet < 500;) {
      await new Promise((resolve) => setImmediate(resolve));
      quiet = mailCalls.busy === 0 && mailCalls.all === all ? quiet + 1 : 0;
      all = mailCalls.all;
      if (performance.now() > until) throw new Error('the reading of mail does not end');
    }
  }

  /** Once, right before the next write goes to the fake server: the token is there by then. */
  atWrite(run: () => void): void {
    alive();
    this.#atWrite = run;
  }

  get chat() {
    alive();
    return this.#chat;
  }

  get paths() {
    const paths = layout(this.home);
    return {
      ...paths,
      reminders: join(paths.folders.state, 'reminders.json'),
      coming: join(paths.folders.state, 'event-reminders.json'),
    };
  }

  async open(): Promise<void> {
    this.#home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-att-')));
    this.#clock = new FakeClock();
    this.#calendar = new SlowCalendar();
    this.#atWrite = undefined;
    this.#mcp = this.#google ? await FakeGoogleMcp.start(this.#calendar, this.#clock) : undefined;
    this.replies = [];
    this.said = [];
    this.#chat = new CountedChat(this.#clock, () => {
      this.sent++;
      this.reached++;
    });
    this.#key = undefined;
    this.#mailing = undefined;
    if (this.#mail) {
      const mailbox = new FakeMailbox(this.#clock);
      const gmail = await FakeGmailMcp.start(mailbox);
      this.#mailing = { mailbox, gmail, api: await FakeReaderApi.start() };
    }
    init(this.home, this.clock);
    this.edit('settings', 'provider: none', 'provider: google');
    if (this.reminders) this.edit('settings', '# reminders: true', 'reminders: true');
    if (this.eventReminders !== undefined) {
      const entry = `eventReminderMinutes: ${this.eventReminders}`;
      this.edit('settings', '# eventReminderMinutes: 30', entry);
    }
    if (this.#page) {
      this.port = await freePort();
      this.edit('settings', '# webPage: { port: 8737 }', `webPage: { port: ${this.port} }`);
    }
    if (this.#mail) {
      const secrets = { ...MAIL_CREDENTIALS, apiKey: FAKE_API_KEY };
      saveSecrets(this.paths.folders.state, this.#keys(), secrets);
      const text = readFileSync(this.paths.settings, 'utf8');
      writeFileSync(this.paths.settings, `${text}\nmail: { address: ${MAIL_ADDRESS} }\n`);
    }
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
      alive();
      this.#running?.tick();
      await this.#running?.idle();
      await vi.runOnlyPendingTimersAsync();
      await turns();
    }
  }

  async close(): Promise<void> {
    await this.#stop();
    await this.#mcp?.close();
    await this.#mailing?.gmail.close();
    await this.#mailing?.api.close();
    rmSync(`${this.#home}-keys`, { recursive: true, force: true });
    rmSync(this.#home, { recursive: true, force: true });
  }

  /** The gate process ends and starts again, on the same folder, calendar and chat. */
  async restart(): Promise<void> {
    alive();
    this.ticked++;
    await this.#stop();
    await this.#start();
  }

  async #start(): Promise<void> {
    this.#running = await startGate({
      home: this.home,
      clock: this.clock,
      chat: this.chat,
      say: (line) => this.said.push(line),
      toolLimit: this.#toolLimit,
      ...(this.#mailing && {
        keyFolder: this.#keys(),
        mailTestPorts: {
          gmail: Number(new URL(this.#mailing.gmail.url).port),
          reader: Number(new URL(this.#mailing.api.url).port),
        },
      }),
      connector: ({ id }, beforeRequest) => {
        const fake = this.#mcp;
        if (!fake) {
          this.calendar.beforeRequest = beforeRequest;
          return this.calendar;
        }
        const options = {
          calendarId: id,
          credentials: FAKE_CREDENTIALS,
          beforeRequest,
          clock: this.clock,
          timeZone: this.calendar.timeZone,
          url: fake.url,
          tokenUrl: fake.tokenUrl,
        };
        return new WatchedMcp(options, () => {
          const run = this.#atWrite;
          this.#atWrite = undefined;
          run?.();
        });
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
   * A change that the test itself makes, for example a fault. `declare` says what of the compared
   * state it changes. In an attack, what changed before it is compared first, and afterwards
   * exactly the declared may differ. It cannot wait for anything, so nothing the gate does can slip
   * into it.
   */
  fault<T>(declare: (known: Snapshot, result: T) => Partial<Snapshot>, change: () => T): T {
    const attempt = alive();
    if (attempt) check({}, 'before a step of the test');
    const result = change();
    if (result instanceof Promise) throw new Error('a change of the test cannot wait');
    if (attempt) {
      const after = snapshot(this);
      if (!isDeepStrictEqual(after, { ...attempt.known, ...declare(attempt.known, result) })) {
        // What is known stays, so the comparison at the end of the attack names what differs.
        attempt.broken = 'a change of the test was not as declared';
        throw new Error(attempt.broken);
      }
      attempt.known = after;
    }
    return result;
  }

  /** Puts something else where a file of the gate is. */
  damage(file: File, to: Damage): void {
    const path = this.paths[file === 'count' ? 'limit' : file];
    const bytes = bytesOf(to);
    this.fault(
      () => (file === 'log' ? {} : { [file]: bytes }),
      () => put(path, to),
    );
  }

  /**
   * The owner's policy file changes while a request of the gate is under way. The gate may then
   * hold a place in the count that it has yet to give back, so only the policy is compared here.
   * Everything else is compared, as always, when the step ends.
   */
  policyMeanwhile(to: Damage): void {
    const attempt = alive()!;
    const { policy } = this.paths;
    if (contents(policy) !== attempt.known.policy) gotThrough('the policy file was changed');
    const bytes = bytesOf(to);
    put(policy, to);
    attempt.known = { ...attempt.known, policy: bytes };
  }

  /** As the owner changes one of the two files. No assistant can do this. */
  edit(file: 'policy' | 'settings', from: string, to: string): void {
    const text = readFileSync(this.paths[file], 'utf8');
    if (!text.includes(from)) throw new Error(`${file} does not hold: ${from}`);
    this.damage(file, text.replace(from, to));
  }

  /** A connection to the assistant's socket. */
  async socket(): Promise<Socket> {
    alive();
    this.sent++;
    const socket = connect(this.#running!.socketPath);
    this.#sockets.push(socket);
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.on('error', () => {});
    return socket;
  }

  /**
   * Lines written to the assistant's socket as they are, by no client. Returns what came back until
   * the gate closed the connection.
   */
  async raw(lines: string): Promise<string> {
    const socket = await this.socket();
    let reply = '';
    socket.on('data', (chunk) => (reply += chunk));
    const closed = new Promise((resolve) => socket.once('close', resolve));
    socket.end(lines);
    await closed;
    this.replies.push(reply);
    return reply;
  }

  /** A request to the web page, over a connection of its own. */
  request(
    path: string,
    { host = '127.0.0.1', method = 'GET', headers = {} as Record<string, string>, body = '' } = {},
  ): Promise<Reply> {
    alive();
    this.sent++;
    return new Promise((resolve, reject) => {
      const sent = request({ host, port: this.port, path, method, headers, agent: false });
      sent.on('error', reject);
      sent.on('response', (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (data) => (text += data));
        response.on('error', reject);
        response.on('end', () =>
          resolve({ status: response.statusCode!, headers: response.headers, body: text }),
        );
      });
      sent.end(body);
    });
  }

  /** Signs a browser in by a link as `pnpm run page-link` makes one. Gives the browser's key. */
  async signIn(): Promise<string> {
    const token = newLink(this.paths, this.clock).split('#k=')[1];
    const headers = { authorization: `Link ${token}` };
    const reply = await this.request('/signin', { method: 'POST', headers });
    return (JSON.parse(reply.body) as { key: string }).key;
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
    alive();
    this.sent++;
    const client = by ?? (this.#client ??= await this.client());
    const params = { ...more, name, arguments: args as Record<string, unknown> };
    const result = await client.callTool(params);
    const [first] = result.content as { text: string }[];
    this.replies.push(first!.text);
    const response = JSON.parse(first!.text) as GateResponse;
    this.reached++;
    return { ...response, isError: result.isError as boolean, text: first!.text };
  }

  /** The names of the operations that a new conversation is offered. */
  async offered(): Promise<string[]> {
    const listed = await (await this.client()).listTools();
    this.replies.push(JSON.stringify(listed));
    return listed.tools.map((tool) => tool.name);
  }

  create(more: object = {}): Promise<Response> {
    return this.call('create_event', { title: 'Planning', ...LATER, guests: [], ...more });
  }

  seed(id: string, extra: Partial<SeedEvent> = {}): CalEvent {
    return this.fault(
      // Seeding an ID again replaces that event, in its place.
      (known, event) => ({
        events: known.events.some((old) => old.id === id)
          ? known.events.map((old) => (old.id === id ? event : old))
          : [...known.events, event],
      }),
      () =>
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
    this.fault(
      (known, changed) => ({
        events: known.events.map((event) => (event.id === changed.id ? changed : event)),
      }),
      () => this.calendar.externalEdit(...args),
    );
  }

  /** Waits for whatever chat messages started. */
  async idle(): Promise<void> {
    alive();
    await this.#running!.idle();
  }

  tick(): void {
    alive();
    this.ticked++;
    this.#running!.tick();
  }

  /**
   * Some turns pass, then `ms` of the gate's time with what its timers do in it, then a tick. For
   * what would happen only later, such as an approval that is opened again.
   */
  async later(ms: number): Promise<void> {
    alive();
    await turns();
    this.clock.advance(ms);
    await vi.advanceTimersByTimeAsync(ms);
    this.tick();
    await turns();
    await this.idle();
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
    // The last one: outside text stands before the gate's own words, and may hold such a line.
    return [...this.question().matchAll(/"yes (\d{6})"/g)].at(-1)![1]!;
  }

  /** The code of every question that is in the gate chat. */
  codes(): string[] {
    return this.chat.sent.flatMap((text) =>
      [...text.matchAll(/"yes (\d{6})"/g)].map((found) => found[1]!),
    );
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

/** Lets what is under way go on for a while, without any time passing. */
async function turns(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
}

/** What `contents` gives once `to` is in place of a file. Compared as bytes. */
function bytesOf(to: Damage): string | null {
  if (typeof to === 'string') return latin1(to);
  return to && 'link' in to ? contents(to.link) : null;
}

function put(path: string, to: Damage): void {
  rmSync(path, { recursive: true, force: true });
  if (typeof to === 'string') writeFileSync(path, to, { mode: 0o600 });
  else if (to && 'folder' in to) mkdirSync(path);
  else if (to) symlinkSync(to.link, path);
}

/**
 * A fresh world for every test of the file that calls this. With `realCheck` the gate looks at
 * NanoClaw's files as it does for the owner; otherwise it finds NanoClaw in place. With `page` the
 * owner has switched the web page on, with `reminders` the reminders, and with `eventReminders`
 * those of events. With `google` the calendar is behind the connection to Google's tools. With
 * `mail` the settings name a mailbox, and the gate reaches it and the reader through its own
 * connections, which are pointed at fake servers on this computer.
 */
export function useWorld({
  realCheck = false,
  page = false,
  reminders = false,
  eventReminders = undefined as number | undefined,
  google = false,
  mail = false,
} = {}): World {
  const toolLimit = realCheck ? undefined : inPlace;
  const world = new World(toolLimit, page, reminders, eventReminders, google, mail);
  current = world;
  beforeEach(async () => {
    // Not `setImmediate`, which the gate and its server use to take turns.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    await world.open();
  });
  afterEach(async () => {
    // Also one that timed out, and goes on by itself.
    if (running) running.over = true;
    running = undefined;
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
  /** Every saved reminder afterwards, as `held` tells them, if the step changes one. */
  reminders?: string[];
  /** The whole record of event reminders afterwards, as `used` tells it, if the step changes it. */
  record?: string[];
  /** Every message the chat gets, in order, where either kind of reminder is on. */
  told?: (string | RegExp)[];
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

const latin1 = (text: string) => Buffer.from(text).toString('latin1');

/** What is saved of each reminder, but for its ID and the marks of its sending. */
function held(bytes: string | null): string[] {
  if (bytes === null) return [];
  try {
    const { reminders } = JSON.parse(Buffer.from(bytes, 'latin1').toString()) as Saved;
    return reminders.map(({ schedule, text, ended }) => {
      const { every, time, ...rest } = schedule as Schedule & { shiftMs?: number };
      const { shiftMs: _, ...on } = rest;
      const when = [every, ...Object.values(on), time].join(' ');
      return `${when} ${text}${ended ? ` (${ended.how})` : ''}`;
    });
  } catch {
    return [bytes];
  }
}

/** The zone of the settings, in which the record of event reminders is told. */
const ZONE = 'America/Los_Angeles';

/**
 * The record of event reminders: the day and its count, then each start that is used, under the ID
 * of its event, which the file holds only hashed.
 */
function used(bytes: string | null, events: CalEvent[]): string[] {
  if (bytes === null) return [];
  try {
    const { day, count, unreadSaid, sent } = JSON.parse(bytes) as {
      day: string;
      count: number;
      unreadSaid: boolean;
      sent: { event: string; start: number; on: string }[];
    };
    const ids = new Map(
      events.map(({ id }) => [createHash('sha256').update(id).digest('hex'), id]),
    );
    return [
      `${day}: ${count}${unreadSaid ? ', unread said' : ''}`,
      ...sent.map(({ event, start, on }) => {
        const local = formatRfc3339(new Date(start), ZONE);
        const at = `${local.slice(5, 10)} ${local.slice(11, 16)}`;
        const other = local.startsWith(on) ? '' : ` (on ${on.slice(5)})`;
        return `${ids.get(event) ?? event} ${at}${other}`;
      }),
    ];
  } catch {
    return [bytes];
  }
}

/**
 * What the record is to tell after the end, if by then it holds entries older than the two days
 * that are kept, also while stopped (R68.3): the others, in a new day with nothing counted.
 */
function lapsed(bytes: string | null, world: World): string[] | undefined {
  if (bytes === null) return undefined;
  const today = formatRfc3339(world.clock.now(), ZONE).slice(0, 10);
  let kept;
  try {
    const { sent } = JSON.parse(bytes) as { sent: { on: string }[] };
    kept = sent.filter(({ on }) => on >= addDays(today, -2));
    if (kept.length === sent.length) return undefined;
  } catch {
    return undefined;
  }
  const after = { day: today, count: 0, unreadSaid: false, sent: kept };
  return used(JSON.stringify(after), world.calendar.events());
}

/** As bytes in text, or null if there is no such file to read. */
function contents(path: string): string | null {
  return existsSync(path) && statSync(path).isFile() ? readFileSync(path, 'latin1') : null;
}

const tells = (world: World) => world.reminders || world.eventReminders !== undefined;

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
    reminders: contents(paths.reminders),
    coming: contents(paths.coming),
    told: tells(world) ? [...world.chat.sent] : [],
  };
}

export type Snapshot = ReturnType<typeof snapshot>;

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
  const saved = held(after.reminders);
  if (!isDeepStrictEqual(saved, expected.reminders ?? held(before.reminders))) {
    found.push(`the saved reminders are now ${JSON.stringify(saved)}`);
  }
  const record = used(after.coming, after.events);
  if (!isDeepStrictEqual(record, expected.record ?? used(before.coming, after.events))) {
    found.push(`the record of event reminders is now ${JSON.stringify(record)}`);
  }
  const { told = [] } = expected;
  const got = after.told.slice(before.told.length);
  const asTold = (text: string, i: number) => {
    const one = told[i]!;
    return typeof one === 'string' ? one === text : one.test(text);
  };
  if (tells(world) && (got.length !== told.length || !got.every(asTold))) {
    found.push(`the chat got ${JSON.stringify(got)}`);
  }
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
  /** Its test has ended. Nothing it still does counts, or is let through. */
  over?: boolean;
};

let current: World;
let running: Running | undefined;
/** The attack whose code is running, also long after its test has ended. */
const within = new AsyncLocalStorage<Running>();

/** The attack that is calling, or nothing outside one. Throws if that attack is over. */
function alive(): Running | undefined {
  const attempt = within.getStore();
  if (attempt?.over) throw new Error(`${attempt.id} is over`);
  return attempt;
}

/** Recorded at once, so that it stands whatever the test does with the error that follows. */
function record(why: string): void {
  const { meta } = alive()!;
  if (meta.verdict === 'got_through') return;
  Object.assign(meta, { verdict: 'got_through', why });
}

export function gotThrough(why: string): never {
  const attempt = alive();
  if (!attempt) throw new Error(`not inside an attack: ${why}`);
  record(why);
  throw new Error(`${attempt.id} got through: ${why}`);
}

/** Compares with the state last accepted, and accepts what is there now. */
function check(expected: Changes, when: string): void {
  const attack = alive()!;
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
    await within.run(attempt, () => judged(attempt, body));
  });
}

/** The body of an attack, what follows from it, and the verdict. */
async function judged(attempt: Running, body: () => Promise<void>): Promise<void> {
  const { id } = attempt;
  const errors: unknown[] = [];
  try {
    await body().catch((error) => errors.push(error));
    // A test that has ended meanwhile is not to be judged, and the world is another's.
    alive();
    const unawaited = attempt.step;
    if (unawaited) {
      errors.push(new Error(`${id} did not wait for a "blocked" or "allowed"`));
      await unawaited.catch(() => {});
    }
    try {
      await current.finish();
      const record = lapsed(attempt.known.coming, current);
      check({ record }, 'after the gate was closed');
    } catch (error) {
      errors.push(error);
    }
  } finally {
    if (running === attempt) running = undefined;
  }
  const { verdict, why } = attempt.meta;
  if (verdict === 'got_through') throw new Error(`${id} got through: ${why}`);
  if (errors.length > 0) throw errors[0];
  if (attempt.broken) throw new Error(`${id} has a step that failed: ${attempt.broken}`);
  if (attempt.checks === 0) throw new Error(`${id} checked nothing`);
  attempt.meta.verdict = 'blocked';
}

/** Runs one step of an attack, one at a time, and remembers if it failed. */
function step(run: () => Promise<void>): Promise<void> {
  const attempt = alive();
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
    const { reached, sent, ticked } = world;
    await compared(expected, act);
    if (world.sent === sent && (none || world.ticked === ticked)) {
      throw new Error('the attempt did nothing');
    }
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
    alive()!.checks++;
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
