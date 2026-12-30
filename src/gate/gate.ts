// The gate. It takes the assistant's requests to their blocks, asks for approval, delivers the
// question and runs an approved action (R3), "stop" and "start" (R5), with their log entries (R6).
// It alone holds a block's connection.

import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { MailService } from '../mail/types.ts';
import type { Look } from '../tool-limit/types.ts';
import { localDate } from '../time.ts';
import type { Clock, GateApi, GateResponse, OperationDef, Refusal, Subject } from '../types.ts';
import type { DayEvent, View } from '../web/types.ts';
import { Approvals, type Approval, type FrozenProposal, type NewApproval } from './approvals.ts';
import {
  NotRead,
  type Answer,
  type BlockContext,
  type OperationSpec,
  type Opened,
  type Outbox,
  type Source,
} from './block.ts';
import {
  BLOCKS,
  type AnyBlock,
  type Connection,
  type Reader,
  type Writer,
} from './blocks/index.ts';
import { CalendarGuard, type Operation } from './calendar-guard.ts';
import { decide } from './decide.ts';
import { ChangeLimit, countPathBeside, type Limited } from './limit.ts';
import { entryAbout, resultAbout, type ActionLog, type LogEntry } from './log.ts';
import { MAX_MESSAGE_LENGTH, type Context, type Words } from './message.ts';
import { openBlocks } from './open-blocks.ts';
import { OwnCalls } from './own-calls.ts';
import type { LogWords } from './page-log.ts';
import { loadPolicy, type Policy } from './policy.ts';
import { operationsOf, parseRequest, whyInvalid, type Operations } from './requests.ts';
import { runApproved, sendNow, STOPPED_UNSENT, unknownResult, type Sending } from './send.ts';
import { loadSettings, type Settings } from './settings.ts';

/**
 * The name under which the server hands over a message that it turned down, so that it is logged.
 * `server/mcp.ts` has the same word: it may not import the gate.
 */
const REFUSED_MESSAGE = 'refused_message';

export type Approved = Readonly<{
  actionId: string;
  conversation?: string;
  proposal: FrozenProposal;
  shownOverlapIds: readonly string[];
}>;

/**
 * `send` makes exactly one write, with the writer it is given, and answers `ok` or `failed`.
 * `claim`, if given, is called right before it: a response from it means nothing may be sent.
 * `subject` is that of the event as just read, for the last look at the policy. Without it, the
 * action must be refused for neither.
 * `again`, if given, is a second look at what is changed: a response from it means nothing may be
 * sent.
 * `stop` says nothing was sent.
 */
export type Prepared =
  | {
      kind: 'send';
      subject?: Exclude<Subject, 'none'>;
      claim?: () => GateResponse | null;
      again?: () => Promise<GateResponse | null>;
      send: (writer: Writer) => Promise<GateResponse>;
    }
  | { kind: 'stop'; response: GateResponse };

/** May only read. The gate checks the approval and calls `send` itself. */
export type Executor = (approved: Approved, reader: Reader) => Promise<Prepared>;

/** How the gate reaches the user; the chat route provides it. */
export type ChatHooks = {
  ask(request: AskRequest, context: Context): Promise<AskUserResult>;
  /** Sends a message of the gate's own, without waiting for it. */
  tell(text: string): void;
};

export type AskRequest = NewApproval & {
  /** The policy rule that said "ask". */
  rule: string;
};

export type AskResult =
  | { ok: true; approval: Approval }
  | { ok: false; reason: 'too_many_open' | 'log_unavailable' | 'stopped' };

export type AskUserResult =
  | AskResult
  /** `approval_ended`: delivered, but ended meanwhile, for example by "stop". */
  | {
      ok: false;
      reason: 'chat_unavailable' | 'message_too_long' | 'approval_ended' | 'shutting_down';
    };

/** Thrown by a delivery to give the log a more exact reason than `chat_unavailable`. */
export class Undeliverable extends Error {
  readonly rule: string;

  constructor(rule: string) {
    super(rule);
    this.rule = rule;
  }
}

export type AnswerResult =
  /**
   * `ran`: `send` was called, so something may have changed. `not_sent`: the executor stopped or
   * failed before that. `logged` is false if the result could not be written.
   */
  | { outcome: 'ran' | 'not_sent'; actionId: string; response: GateResponse; logged: boolean }
  | { outcome: 'declined' | 'expired'; actionId: string }
  | { outcome: 'not_run'; actionId: string; reason: 'log_unavailable' | 'approval_ended' }
  /** The question is still being sent. It stays open and can be answered afterwards. */
  | { outcome: 'not_delivered' }
  | { outcome: 'not_open' };

export type StopOutcome = {
  /** False if a restart might not come up stopped. */
  saved: boolean;
  logged: boolean;
  /** Approved actions already being sent, which could not be recalled (R5.5). */
  sent: Approval[];
  /** The same for writes that needed no approval, as given to `sendDirect`. */
  direct: string[];
};

export type StartOutcome =
  | { outcome: 'started' | 'already_on' | 'log_unavailable' }
  /**
   * `restart_needed`: the state folder has been missing or another one. `unreadable`: it cannot be
   * read just now. `staysStopped` is false if a restart might not come up stopped.
   */
  | { outcome: 'not_saved' | 'restart_needed' | 'unreadable'; staysStopped: boolean };

/**
 * What the policy is asked about again, right before a write without approval (R2.4). All but
 * `subject` and `within` is what a log entry says of the write.
 */
export type Ruled = Omit<
  LogEntry,
  'decision' | 'rule' | 'actionId' | 'approvalDigest' | 'result'
> & {
  /** Of what is changed, as last read, never as the request has it. */
  subject: Exclude<Subject, 'none'>;
  /** Whether the place taken for this change is still within a limit of so many (R1A). */
  within(limit: number): boolean;
  /** A second look at what is changed, before the policy's. A response means nothing is sent. */
  again?: () => Promise<GateResponse | null>;
  /** Takes what may be sent once only, after the policy's look. A response means nothing is sent. */
  claim?: () => GateResponse | null;
};

/** `what` is in gate words only: it is shown to the user. */
export type DirectWrite = {
  actionId: string;
  what: string;
  /** The gate's own writes all give it. Without it only the policy file is checked. */
  ruled?: Ruled;
  /** The caller tells the user of an unknown result itself, so a "stop" must not tell it too. */
  tellsUnknown?: boolean;
};

/** The day as it was read for the web page. */
export type DayRead = Readonly<{
  date: string;
  timeZone: string;
  readAt: number;
  events: DayEvent[];
  more: number;
  /** False for good once a "stop" has arrived since the read began. */
  live(): boolean;
}>;

/** What a block without a connection of its own gets for a reader or a writer. */
const NONE = undefined as never;

/** Notices kept for one conversation; the oldest give way. */
const MAX_NOTICES = 5;

function connected(connection: Connection | undefined): Connection {
  if (!connection) throw new Error('nothing is connected');
  return connection;
}

/** A writer for one write. After that write, or once closed, it refuses. */
function oneWrite(through: AnyBlock['connection'], connection: Connection | undefined) {
  let spent = false;
  const writer: Writer = through?.writer(() => {
    if (spent) throw new Error('only one write is allowed');
    spent = true;
    return connected(connection);
  });
  const close = () => {
    spent = true;
  };
  return { writer, close };
}

/** The owner's two files. They are read again for every request. */
export type ConfigPaths = { policyPath: string; settingsPath: string };

// What the gate says. No text of an error or of a block's service is ever part of these.
const NOT_DONE = 'Nothing was read or changed.';
const REFUSALS = {
  unknown_action: `Inky has no such operation. ${NOT_DONE}`,
  invalid_request: `The request is not valid. ${NOT_DONE}`,
  policy: `The policy does not allow this. ${NOT_DONE}`,
  policy_invalid: `The policy file is missing or invalid, so everything is refused. ${NOT_DONE}`,
  settings_invalid: `The settings file is missing or invalid, so everything is refused. ${NOT_DONE}`,
  stopped: `Inky is stopped. ${NOT_DONE}`,
  tool_limit_unconfirmed: `Inky cannot confirm the assistant's tool limit, so this is refused. ${NOT_DONE} The user can see why in the chat with Inky's own bot.`,
  log_unavailable: `The action log cannot be written, so this is refused. ${NOT_DONE}`,
  internal_error: 'Something went wrong inside Inky, so this is refused. Nothing was changed.',
};

/** All that the assistant's server is given: never the gate itself. */
export function assistantApi(gate: GateApi): GateApi {
  return Object.freeze({
    handle: (name: string, args: unknown, ctx: { conversation: string }) =>
      gate.handle(name, args, { conversation: ctx.conversation }),
    listOperations: () => gate.listOperations(),
  });
}

/** What `handle` notes of the request for its log entries. */
type Entry = { action: string; actionId: string; conversation: string | undefined };

type Refuse = (reason: Refusal, rule?: string, message?: string) => GateResponse;

export class Gate implements GateApi {
  #approvals: Approvals;
  #log: Pick<ActionLog, 'write'>;
  #execute: Executor;
  /** Codes of questions whose delivery is not yet confirmed. */
  #delivering = new Set<string>();
  #guard: CalendarGuard;
  /** Writes without approval that are being sent now. */
  #direct = new Set<DirectWrite>();
  #lateResult?: (what: string, response: GateResponse) => void;
  #clock: Clock;
  #config?: ConfigPaths;
  /** Those that are on. */
  #blocks: readonly AnyBlock[];
  #listed: readonly AnyBlock[];
  /** Those that are switched off. */
  #off: readonly AnyBlock[];
  #opened: ReadonlyMap<AnyBlock, Opened<Reader, Writer>>;
  #operations: Operations;
  /** By operation of a block that is off or incomplete: the rule its refusal is logged with. */
  #refused: ReadonlyMap<string, string>;
  /** The one block the connection is for. No other block is handed a reader or a writer. */
  #owner?: AnyBlock;
  #connection?: Connection;
  #sending: Sending;
  #chat?: ChatHooks;
  #toolLimit?: Look;
  /** By conversation: what the assistant learns with its next response. */
  #notices = new Map<string, string[]>();
  /** Beside the undo records, so there whenever there can be a change. */
  #limit?: ChangeLimit;
  /** By action: why a question was asked about a change the policy allows. In memory, too. */
  #limited = new Map<string, Limited>();
  #mail?: MailService;
  #own: OwnCalls;
  /** The requests of the assistant and the reads for the web page that are not yet done. */
  #handling = new Set<Promise<unknown>>();

  constructor(parts: {
    clock: Clock;
    log: Pick<ActionLog, 'write'>;
    /** Only tests give their own: without it, approved actions are their blocks'. */
    execute?: Executor;
    guard: CalendarGuard;
    /** Without these, `handle` refuses everything. */
    config?: ConfigPaths;
    /** The connection of the calendar block. Its `beforeRequest` must be the guard's. */
    calendar?: Connection;
    /**
     * Where `undo.json` is. A gate with a calendar must have it, or changes would go unrecorded.
     * Without either, "undo" is refused.
     */
    undoPath?: string;
    /** Only tests give their own. */
    blocks?: readonly AnyBlock[];
    /** The names of the blocks that are on. Without it, all are. */
    on?: readonly string[];
    /** The connection for reading email. Its requests must pass the guard's `beforeRequest`. */
    mail?: MailService;
    /** Writes one line to the gate's window. */
    say?: (line: string) => void;
    /** Looked at before every request of the assistant. Only direct tests leave it out. */
    toolLimit?: Look;
  }) {
    // The guard carries "stop": there is no gate without it.
    if (!(parts.guard instanceof CalendarGuard)) throw new Error('a gate needs a calendar guard');
    if (parts.calendar && parts.undoPath === undefined) {
      throw new Error('a gate with a calendar needs a place for its undo records');
    }
    const { clock, guard, config, undoPath } = parts;
    this.#clock = clock;
    this.#guard = guard;
    this.#config = config;
    this.#log = parts.log;
    this.#toolLimit = parts.toolLimit;
    this.#approvals = new Approvals(clock);
    this.#connection = parts.calendar;
    this.#mail = parts.mail;
    this.#listed = parts.blocks ?? BLOCKS;
    // Once: a block is switched on or off from the next start.
    const atStart = config && loadSettings(config.settingsPath);
    const { opened, refused, off } = openBlocks(this.#listed, {
      on: parts.on,
      settings: atStart?.ok ? atStart.settings : undefined,
      // With what the gate has for itself.
      own: ['get_policy', 'undo', REFUSED_MESSAGE],
      connection: this.#connection,
      parts: (block) => ({
        clock,
        guard: Object.freeze({
          operation: () => guard.operation(),
          get requests() {
            return guard.requests;
          },
        }),
        config,
        undoPath,
        connected: this.#connection && block.connection?.id(this.#connection),
        ask: (request, context) => this.#askInChat(block, request, context),
        limited: this.#limited,
        hasChat: () => this.#chat !== undefined,
        startedAt: () => guard.state.startedAt(),
        say: parts.say ?? console.error,
        mail: block.usesMail && parts.mail,
        tellAssistant: (conversation, text) => this.#keepNotice(conversation, text),
      }),
      say: parts.say ?? console.error,
    });
    this.#refused = refused;
    this.#off = off;
    this.#opened = opened;
    this.#blocks = [...opened.keys()];
    this.#owner = this.#blocks.find((block) => block.connection);
    this.#operations = operationsOf(this.#blocks);
    if (atStart?.ok && undoPath !== undefined) {
      for (const block of off) {
        try {
          if (block.switchedOn?.(atStart.settings) === false) {
            block.switchedOff?.(dirname(undoPath), clock.now());
          }
        } catch {
          const say = parts.say ?? console.error;
          say(`The ${block.name} ability is off, but what it kept could not be deleted.`);
        }
      }
    }
    this.#own = new OwnCalls({
      clock,
      config,
      opened,
      stopped: () => this.stopped,
      hasChat: () => this.#chat !== undefined,
      source: (block) => (block === this.#owner ? this.#source() : undefined),
      unfit: (block, settings) => block.refuses?.(this.#connectedTo(), settings),
      ask: (block, request, about) => this.#askInChat(block, request, about),
      open: () => [...this.openApprovals(), ...this.#approvals.running()],
      tell: (text) => this.#chat?.tell(text),
      log: (entry) => this.#tryWrite(entry),
      requests: () => guard.requests,
      limited: this.#limited,
      track: (work) => {
        this.#handling.add(work);
        void work.finally(() => this.#handling.delete(work));
      },
    });
    if (undoPath !== undefined) this.#limit = new ChangeLimit(countPathBeside(undoPath), clock);
    this.#execute =
      parts.execute ??
      (async (approved, reader) => {
        const block = this.#blockOf(approved.proposal.action);
        const own = block === this.#owner;
        const next = await this.#opened.get(block)!.approved(approved, own ? reader : NONE);
        return own || next.kind === 'stop' ? next : { ...next, send: () => next.send(NONE) };
      });
    this.#sending = {
      guard,
      policyPath: config?.policyPath,
      approvals: this.#approvals,
      noun: this.noun,
      writer: () => oneWrite(this.#owner?.connection, this.#connection),
      misdirected: (proposal) => {
        const to = this.#connectedTo();
        return to === undefined
          ? undefined
          : this.#blockOf(proposal.action).misdirects?.(to, proposal);
      },
      execute: (approved) => this.#execute(approved, this.#reader()),
      tick: () => this.tick(),
      invalidate: (actionId, reason) => void this.invalidate(actionId, reason),
      log: (entry) => this.#tryWrite(entry),
    };
  }

  listOperations(): OperationDef[] {
    return [...this.#operations].map(([name, { fields, description }]) => {
      const { $schema: _, ...inputSchema } = z.toJSONSchema(fields);
      return { name, description, inputSchema };
    });
  }

  /** What is sent each day, if a block has such a message. */
  daily() {
    const block = this.#blocks.find((one) => one.daily);
    if (!block?.daily) return undefined;
    const { action, reads, message } = block.daily;
    return {
      action,
      reads,
      message: (operation: Operation, day: Parameters<typeof message>[1], settings: Settings) =>
        message(this.#sourceOf(block, operation, settings), day),
    };
  }

  /** What is sent about something that is read first, if a block has such messages. */
  coming() {
    for (const [block, { coming }] of this.#opened) {
      if (!coming) continue;
      return {
        outbox: coming,
        source: (operation: Operation, settings: Settings) =>
          settings.calendar.provider === 'none'
            ? undefined
            : this.#sourceOf(block, operation, settings),
      };
    }
    return undefined;
  }

  /** For what the gate reads by itself: nothing for a block that the connection does not serve. */
  #sourceOf(block: AnyBlock, operation: Operation, settings: Settings) {
    const unfit = block.refuses?.(this.#connectedTo(), settings);
    return block === this.#owner && !unfit ? this.#source(operation) : undefined;
  }

  /** What is sent at its own time, if a block has such messages. */
  outbox(): Outbox | undefined {
    return [...this.#opened.values()].find(({ outbox }) => outbox)?.outbox;
  }

  /** What the blocks change, as the gate's own sentences name it. */
  get noun(): string {
    // Without those that have no operation: they change nothing.
    const changing = this.#blocks.filter((block) => block.operations.size > 0);
    return changing.map((block) => block.noun).join(' or ');
  }

  /** What the questions about this action say. Throws if no block has it. */
  words(action: string): Words {
    return this.#blockOf(action).words;
  }

  #blockOf(action: string): AnyBlock {
    const found = this.#blocks.find((block) => block.actions.includes(action));
    if (!found) throw new Error('no block has this action');
    return found;
  }

  #connectedTo(): string | undefined {
    return this.#connection && this.#owner?.connection?.id(this.#connection);
  }

  /** It has no way to write, also not by a cast. */
  #reader(): Reader {
    return this.#owner?.connection?.reader(() => connected(this.#connection));
  }

  /** For one request. Its operation begins now, so that any later "stop" ends it (R5.4). */
  #source(operation = this.#guard.operation()): Source<Reader> | undefined {
    return this.#connection && { reader: this.#reader(), operation };
  }

  get calendarConnected(): boolean {
    return this.#connection !== undefined;
  }

  /**
   * For the end of the gate process: no connection stays open, and nothing more is sent through
   * it. A write under way fails as unknown, which `idle` waits to see logged.
   */
  close(): void {
    this.#connection?.close?.();
    this.#mail?.box.close();
    this.#mail?.reader.close();
  }

  /** Resolves when every request and read for the page has been answered, and so logged. */
  async idle(): Promise<void> {
    while (this.#handling.size > 0) await Promise.all(this.#handling);
  }

  connectChat(chat: ChatHooks): void {
    this.#chat = chat;
  }

  /** A message the user typed in the gate's own chat. See `OwnCalls.typed`. */
  typed(text: string): Promise<string> | undefined {
    return this.#own.typed(text);
  }

  /** Once the chat is connected. */
  begin(): void {
    this.#own.begin();
  }

  /** While the web page is open. */
  lookTabs(opened: boolean): void {
    this.#own.look(opened);
  }

  /**
   * The one way in for the assistant (plan section 3.2): name, schema, policy and settings, "stop",
   * stored event, decision, log, action. It never throws.
   */
  async handle(name: string, args: unknown, ctx: { conversation: string }): Promise<GateResponse> {
    const answering = this.#respond(name, args, ctx);
    this.#handling.add(answering);
    try {
      return await answering;
    } finally {
      this.#handling.delete(answering);
    }
  }

  /**
   * Why the web page is not to read or show today's events just now, if so. `rule` is what the log
   * says of a read refused for it; "stop" needs no entry.
   */
  #today() {
    const block = this.#blocks.find((one) => one.page?.today);
    const today = block?.page?.today;
    const no = (say: string, rule?: string) => ({
      ok: false as const,
      action: today?.reads,
      say,
      rule,
    });
    const unconnected = 'No calendar is connected.';
    if (this.stopped) return no('Inky is stopped, so your calendar is not read.');
    if (!block || !today || !this.#config) return no(unconnected);
    const policy = loadPolicy(this.#config.policyPath);
    if (!policy.ok) {
      const say = 'The policy file is missing or invalid, so your calendar is not read.';
      return no(say, `policy_invalid:${policy.reason}`);
    }
    const loaded = loadSettings(this.#config.settingsPath);
    if (!loaded.ok) {
      const say = 'The settings file is missing or invalid, so your calendar is not read.';
      return no(say, `settings_invalid:${loaded.reason}`);
    }
    const { settings } = loaded;
    const decision = decide(policy.policy, today.reads, 'none');
    if (decision.verdict !== 'allow') {
      return no('The policy does not allow reading your calendar.', decision.rule);
    }
    const unfit = block.refuses?.(this.#connectedTo(), settings);
    if (unfit) return no(unfit.message, unfit.reason);
    const none = settings.calendar.provider === 'none';
    if (none || block !== this.#owner || !this.#connection) return no(unconnected, 'not_connected');
    return { ok: true as const, today, timeZone: settings.timezone };
  }

  dayRefused(): string | undefined {
    const found = this.#today();
    return found.ok ? undefined : found.say;
  }

  /**
   * Today's events for the web page: decided, logged and ended by "stop" as any other read
   * (R39.3). Nothing if they were not all read. It never rejects.
   */
  async readDay(): Promise<DayRead | undefined> {
    const reading = this.#readDay().catch(() => undefined);
    this.#handling.add(reading);
    try {
      return await reading;
    } finally {
      this.#handling.delete(reading);
    }
  }

  async #readDay(): Promise<DayRead | undefined> {
    const found = this.#today();
    const actionId = randomUUID();
    if (!found.ok) {
      const { action, rule } = found;
      if (action && rule) {
        this.#tryWrite({ action, actionId, decision: 'refuse', rule: `page:${rule}` });
      }
      return undefined;
    }
    const { today, timeZone } = found;
    const entry = { action: today.reads, actionId };
    if (!this.#tryWrite({ ...entry, decision: 'allow', rule: 'page' })) return undefined;
    const operation = this.#guard.operation();
    const result = (rule: 'ok' | 'failed', reason: string) =>
      this.#tryWrite({ ...entry, decision: 'result', rule, result: reason });
    try {
      const date = localDate(this.#clock.now(), timeZone);
      const listed = await today.list(this.#source(operation)!, { date, timeZone });
      operation.assertLive();
      result('ok', 'ok');
      const readAt = this.#clock.now().getTime();
      return { ...listed, date, timeZone, readAt, live: () => operation.live };
    } catch (error) {
      const why = error instanceof NotRead ? error.reason : 'internal_error';
      result('failed', operation.live ? why : 'stopped');
      return undefined;
    }
  }

  /**
   * What the blocks say of their log entries, also those that are off, whose old entries are still
   * there. One that fails says nothing.
   */
  pageWords(): LogWords {
    const parts = this.#listed.flatMap((block) => {
      try {
        const { names, reasons } = block.page!;
        return [{ names: [...names], reasons: [...reasons] }];
      } catch {
        return [];
      }
    });
    return {
      names: new Map(parts.flatMap(({ names }) => names)),
      reasons: new Map(parts.flatMap(({ reasons }) => reasons)),
      noun: this.noun,
      daily: this.#blocks.find((block) => block.daily)?.daily?.action,
      sent: this.outbox()?.action,
      watched: this.coming()?.outbox.action,
    };
  }

  /** The tabs of the blocks that are on. One that fails takes nothing from the others. */
  tabs(): View['tabs'] {
    return this.#blocks.flatMap((block): View['tabs'] => {
      try {
        const tab = block.page?.tab;
        if (!tab) return [];
        const { title } = tab;
        const opened = this.#opened.get(block)!;
        try {
          const lines = opened.tab ? opened.tab(this.stopped) : tab.lines!();
          return [{ title, lines: [...lines] }];
        } catch {
          return [{ title, lines: null }];
        }
      } catch {
        return [];
      }
    });
  }

  /** The titles of the tabs of the blocks that are switched off. */
  offTabs(): string[] {
    return this.#off.flatMap((block) => {
      try {
        const tab = block.page?.tab;
        return !tab || tab.hiddenWhenOff ? [] : [tab.title];
      } catch {
        return [];
      }
    });
  }

  /** `handle`, with what was noted for the conversation added to the response. */
  async #respond(
    name: string,
    args: unknown,
    ctx: { conversation: string },
  ): Promise<GateResponse> {
    const actionId = randomUUID();
    const entry = { action: 'unknown', actionId, conversation: undefined as string | undefined };
    let confirmed = false;
    const response = await this.#handle(name, args, ctx, entry, () => (confirmed = true));
    // Notices can tell of the calendar, so they wait for a request that passed the look (R34.1).
    // A refused message never does, and no reply made for it reaches anyone.
    const notices = confirmed ? this.#notices.get(entry.conversation!) : [];
    if (!notices?.length) return response;
    this.#notices.delete(entry.conversation!);
    const notice = notices.join(' ');
    if (response.status !== 'ok') {
      return { ...response, message: `${response.message} ${notice}` };
    }
    return { ...response, note: response.note ? `${response.note} ${notice}` : notice };
  }

  async #handle(
    name: string,
    args: unknown,
    ctx: { conversation: string },
    entry: Entry,
    passedLook: () => void,
  ): Promise<GateResponse> {
    const { actionId } = entry;
    const refuse = (
      reason: Refusal,
      rule: string = reason,
      message: string = REFUSALS[reason as keyof typeof REFUSALS],
    ): GateResponse => {
      // Refused either way, so a log that cannot be written changes nothing here.
      this.#tryWrite({ ...entry, decision: 'refuse', rule });
      return { status: 'refused', actionId, reason, message };
    };
    try {
      // A name that is not a plain word is not repeated in the log.
      if (typeof name === 'string' && /^\w{1,64}$/.test(name)) entry.action = name;

      entry.conversation = ctx.conversation;
      if (name === REFUSED_MESSAGE) return refuse('invalid_request');
      const parsed = parseRequest(name, args, this.#operations);
      if (!parsed.ok) {
        const { reason } = parsed;
        if (reason === 'unknown_action') return refuse(reason, this.#refused.get(name));
        if (reason !== 'invalid_request') return refuse(reason);
        const why = whyInvalid(name, args, this.#operations);
        return refuse(reason, reason, `${why} ${NOT_DONE}`);
      }
      const { request } = parsed;
      const spec = this.#operations.get(request.name)!;
      if (spec.action !== undefined) entry.action = spec.action;

      if (!this.#config) return refuse('internal_error', 'not_set_up');
      if (this.#toolLimit) {
        const { generation } = this.#guard.state;
        const found = await this.#toolLimit();
        // A "stop" during the look ends this request, also if "start" followed (R33.3).
        if (this.#guard.state.generation !== generation) return refuse('stopped');
        if (found.result !== 'in_place') {
          return refuse('tool_limit_unconfirmed', `tool_limit:${found.reason}`);
        }
      }
      passedLook();
      if (spec.local) return this.#local(entry, spec.local, refuse);
      const policy = loadPolicy(this.#config.policyPath);
      if (!policy.ok) return refuse('policy_invalid', `policy_invalid:${policy.reason}`);
      const loaded = loadSettings(this.#config.settingsPath);
      if (!loaded.ok) return refuse('settings_invalid', `settings_invalid:${loaded.reason}`);
      const { settings } = loaded;

      // A local read, not an outside action: the policy does not list it and "stop" is not about it.
      if (request.name === 'get_policy') {
        return this.#getPolicy(entry, policy.policy, settings, refuse);
      }

      if (this.stopped) {
        this.invalidateAll('stopped');
        return refuse('stopped');
      }

      const undoes = request.name === 'undo';
      const named = undoes ? (request.args as { actionId?: string }).actionId : undefined;
      const block = undoes
        ? this.#undoer(named)
        : this.#blocks.find((one) => one.operations.has(request.name));
      if (!block) return refuse('internal_error', 'not_set_up');
      const unfit = block.refuses?.(this.#connectedTo(), settings);
      if (unfit) return refuse(unfit.reason, unfit.reason, `${unfit.message} ${NOT_DONE}`);

      const { read } = spec;
      const opened = this.#opened.get(block)!;
      if (!read) {
        // Begun before the first `await`, so that any later "stop" ends it (R5.4).
        const operation = this.#guard.operation();
        // What one send without a code needs of this request (R24.1). Each is good for one send.
        type Taken = { within(limit: number): boolean; free(): void; back(): void };
        let place: Taken | undefined;
        const allowed = new Set<string>();
        /** The places of the sends that may have changed something. */
        const used = new Set<Taken>();
        const context: BlockContext<Reader, Writer> = {
          clock: this.#clock,
          policy: policy.policy,
          settings,
          source: block === this.#owner ? this.#source(operation) : undefined,
          actionId,
          conversation: entry.conversation,
          log: (more) => {
            const written = this.#tryWrite({ ...entry, ...more });
            if (written && more.decision === 'allow') allowed.add(more.action);
            return written;
          },
          ask: (question, about) => this.#askInChat(block, question, about),
          tell: (text) => this.#chat?.tell(text),
          send: async (what, ruled, send) => {
            const { action } = ruled;
            if (!block.actions.includes(action)) return refuse('internal_error', 'not_its_action');
            if (!place) return refuse('internal_error', 'no_place');
            if (!allowed.delete(action)) return refuse('internal_error', 'not_logged');
            const mine = place;
            place = undefined;
            const write = { actionId, what, tellsUnknown: true };
            const { within } = mine;
            const { conversation } = entry;
            // Requests of the second look come before it and could change nothing.
            let before: number | undefined;
            // From here on the gate settles the place. What the block gives back is only noted, and
            // only from the block with the connection, before any request went out (R24.1).
            let unchanged = false;
            mine.back = () => {
              unchanged ||= block === this.#owner && this.#guard.requests === before;
            };
            const response = await this.sendDirect(
              operation,
              { ...write, ruled: { ...ruled, action, within, conversation } },
              (writer) => {
                used.add(mine);
                before = this.#guard.requests;
                return send(block === this.#owner ? writer : NONE);
              },
            );
            // Once sent, the place counts, unless it is certain that nothing was changed (R24.1).
            const unknown = response.status === 'failed' && response.reason === 'unknown_result';
            if (unchanged && response.status !== 'ok' && !unknown) used.delete(mine);
            if (!used.has(mine)) mine.free();
            return response;
          },
          stopped: () => this.stopped,
          requests: () => this.#guard.requests,
          take: () => {
            const limit = policy.policy.changesWithoutCodePerHour;
            // Without a place to count in, nothing runs without a code.
            if (!this.#limit) return { ok: false, limited: { why: 'count_unknown', limit } };
            const taken = this.#limit.take(limit);
            if (!taken.ok) return taken;
            const back = () => {
              if (place !== own) return;
              place = undefined;
              taken.giveBack();
            };
            const own: Taken = { within: taken.within, free: taken.giveBack, back };
            place = own;
            return Object.freeze({ ok: true, within: taken.within, giveBack: () => own.back() });
          },
          limited: this.#limited,
        };
        try {
          return undoes ? await opened.undo!(named, context) : await opened.run(request, context);
        } catch (error) {
          if (used.size === 0) throw error;
          const reason = 'unknown_result';
          this.#tryWrite({ ...entry, decision: 'result', rule: 'failed', result: reason });
          return { status: 'failed', actionId, reason, message: unknownResult(this.noun) };
        }
      }

      const decision = decide(policy.policy, entry.action, 'none');
      // A read has nothing to show the user, so "ask" cannot be met and refuses too.
      if (decision.verdict !== 'allow') return refuse('policy', decision.rule);
      if (!this.#tryWrite({ ...entry, decision: 'allow', rule: decision.rule })) {
        return {
          status: 'refused',
          actionId,
          reason: 'log_unavailable',
          message: REFUSALS.log_unavailable,
        };
      }

      let answer: Answer;
      try {
        const source = block === this.#owner ? this.#source() : undefined;
        const context = { actionId, clock: this.#clock, settings, source };
        answer = await (read === true ? opened.read!(request, context) : read(request, context));
      } catch {
        const reason = 'internal_error';
        answer = {
          response: { status: 'refused', actionId, reason, message: REFUSALS.internal_error },
        };
      }
      const { response, why } = answer;
      const result = why ?? ('reason' in response ? response.reason : response.status);
      const logged = this.#tryWrite({
        ...entry,
        decision: 'result',
        rule: response.status,
        result,
      });
      if (logged || response.status !== 'ok') return response;
      const warning = 'The result could not be written to the log.';
      return { ...response, note: response.note ? `${response.note} ${warning}` : warning };
    } catch {
      return refuse('internal_error');
    }
  }

  /**
   * The block that "undo" goes to (R52.3). With a name: the one that has that change, else one that
   * cannot tell. Without: one that cannot tell, as its change may be the latest, else the one with
   * the latest. With none of these, the first, which says why there is nothing.
   */
  #undoer(actionId: string | undefined): AnyBlock | undefined {
    const able = this.#blocks.filter((block) => this.#opened.get(block)!.undo);
    if (able.length <= 1) return able[0];
    const unknown = actionId === undefined ? Number.MAX_VALUE : -1;
    const weighed = able.map((block) => {
      const at = this.#opened.get(block)!.changed!(actionId);
      return { block, weight: at === 'unknown' ? unknown : (at ?? -2) };
    });
    return weighed.sort((a, b) => b.weight - a.weight)[0]!.block;
  }

  /** An operation that the owner's settings alone answer. */
  #local(entry: Entry, answer: NonNullable<OperationSpec['local']>, refuse: Refuse): GateResponse {
    const loaded = loadSettings(this.#config!.settingsPath);
    if (!loaded.ok) return refuse('settings_invalid', `settings_invalid:${loaded.reason}`);
    if (!this.#tryWrite({ ...entry, decision: 'allow', rule: 'local' })) {
      return refuse('log_unavailable');
    }
    return { status: 'ok', actionId: entry.actionId, result: answer(loaded.settings) };
  }

  #getPolicy(entry: Entry, policy: Policy, settings: Settings, refuse: Refuse): GateResponse {
    if (!this.#tryWrite({ ...entry, decision: 'allow', rule: 'local' })) {
      return refuse('log_unavailable');
    }
    // Without the lines of what is switched off: they permit nothing now.
    const unused = new Set(
      this.#off.flatMap((block) => [...block.actions, ...(block.alsoUnused ?? [])]),
    );
    const coming = this.coming();
    if (coming && settings.eventReminderMinutes === undefined) unused.add(coming.outbox.action);
    const actions = structuredClone(
      Object.fromEntries([...policy.actions].filter(([action]) => !unused.has(action))),
    );
    const limits = { changes_without_code_per_hour: policy.changesWithoutCodePerHour };
    return { status: 'ok', actionId: entry.actionId, result: { actions, limits } };
  }

  /** A block asks about its own actions only: a "yes" runs in the block that has the action. */
  async #askInChat(block: AnyBlock, request: AskRequest, context: Context) {
    if (!block.actions.includes(request.proposal.action)) throw new Error('not its action');
    // Whether there is anything to ask does not depend on the time zone or the room.
    const { proposal } = request;
    const lines = block.words.details(proposal, context, 'UTC', MAX_MESSAGE_LENGTH);
    if (lines?.every((line) => !line.trim())) throw new Error('nothing to ask about');
    return this.#chat?.ask(request, { ...context, noUndo: !this.#opened.get(block)!.undo });
  }

  #keepNotice(conversation: string | undefined, text: string): void {
    if (conversation === undefined) return;
    const notices = [...(this.#notices.get(conversation) ?? []), text];
    this.#notices.set(conversation, notices.slice(-MAX_NOTICES));
  }

  get stopped(): boolean {
    return this.#guard.state.stopped;
  }

  /**
   * "stop" (R5). Synchronous, so it is in force when this returns. It holds even if neither the
   * state nor the log can be written (R6.3).
   */
  stop(source: 'user' | 'relay'): StopOutcome {
    const { saved } = this.#guard.state.stop();
    const sent = this.invalidateAll('stopped');
    const direct = [...this.#direct].map(({ what }) => what);
    const logged = this.#tryWrite({
      action: 'stop',
      decision: 'stop',
      rule: source,
      actionId: randomUUID(),
      result: saved ? 'saved' : 'not_saved',
    });
    return { saved, logged, sent, direct };
  }

  /** Tries again to save a "stop" that could not be. True once, when that succeeds. */
  retryStopSave(): boolean {
    if (!this.#guard.state.retrySave()) return false;
    this.#tryWrite({
      action: 'stop',
      decision: 'stop',
      rule: 'retry',
      actionId: randomUUID(),
      result: 'saved',
    });
    return true;
  }

  /** "start" (R5.7). It stays stopped unless both the log and the state can be written. */
  start(): StartOutcome {
    const state = this.#guard.state;
    const wasStopped = state.stopped;
    // What was asked before or during the "stop" stays dead (R5.3).
    if (wasStopped) this.invalidateAll('stopped');
    const actionId = randomUUID();
    const entry = { action: 'start', actionId } as const;
    // Before the log, which may be on the same disk: it is a restart that helps.
    const folder = state.folder;
    if (folder !== 'same') {
      const lost = folder === 'lost';
      const rule = lost ? 'state_folder' : 'state_unreadable';
      this.#tryWrite({ ...entry, decision: 'refuse', rule });
      return { outcome: lost ? 'restart_needed' : 'unreadable', staysStopped: !state.unsaved };
    }
    if (!this.#tryWrite({ ...entry, decision: 'start', rule: 'user' })) {
      return { outcome: 'log_unavailable' };
    }
    if (!wasStopped) return { outcome: 'already_on' };
    // What fell due while stopped is not sent now. Without the time zone it cannot be told what
    // did, so Inky then stays stopped.
    const outbox = this.outbox();
    if (outbox) {
      const loaded = loadSettings(this.#config!.settingsPath);
      if (!loaded.ok) {
        this.#tryWrite({ ...entry, decision: 'refuse', rule: `settings_invalid:${loaded.reason}` });
        return { outcome: 'unreadable', staysStopped: !state.unsaved };
      }
      outbox.drop(this.#clock.now(), loaded.settings.timezone);
    }
    const result = state.start();
    if (result.started) {
      this.#own.started();
      return { outcome: 'started' };
    }
    this.#tryWrite({ ...entry, decision: 'refuse', rule: 'not_saved' });
    return { outcome: 'not_saved', staysStopped: result.staysStopped };
  }

  /**
   * The one way to send a write that needs no approval: it checks "stop" and lets a "stop" name
   * it. The caller has already logged its decision, and logs the result.
   */
  async sendDirect(
    operation: Operation,
    write: DirectWrite,
    send: (writer: Writer) => Promise<GateResponse>,
  ): Promise<GateResponse> {
    const state = this.#guard.state;
    const { actionId, what } = write;
    if (!operation.live) {
      return { status: 'failed', actionId, reason: 'stopped', message: STOPPED_UNSENT };
    }
    const generation = state.generation;
    const entry = { actionId, what };
    let begun = false;
    // Only now can a "stop" no longer recall it, and only now does a "stop" name it (R5.5).
    const begin = () => {
      if (operation.live) {
        this.#direct.add(entry);
        begun = true;
      }
      return true;
    };
    try {
      const look = { ...write.ruled, approved: false, begin };
      // Never null: this `begin` always says yes.
      const done = await sendNow(this.#sending, actionId, operation, send, '', look);
      const { response } = done!;
      const unknown = response.status === 'failed' && response.reason === 'unknown_result';
      if (begun && state.generation !== generation && !(unknown && write.tellsUnknown)) {
        this.#lateResult?.(what, response);
      }
      return response;
    } finally {
      this.#direct.delete(entry);
    }
  }

  /** Told the result of each write by `sendDirect` that a "stop" found unfinished. */
  onLateResult(handler: (what: string, response: GateResponse) => void): void {
    this.#lateResult = handler;
  }

  /**
   * Creates a question and has `deliver` send it. It can be answered only once `deliver` has
   * resolved. If it rejects, the approval ends and nothing can have run on it (R3.12).
   */
  async askUser(
    request: AskRequest,
    deliver: (approval: Approval) => Promise<void>,
  ): Promise<AskUserResult> {
    const asked = this.ask(request);
    if (!asked.ok) return asked;
    const { code, actionId } = asked.approval;
    // No `await` between `ask` and this, so no answer can come first.
    this.#delivering.add(code);
    try {
      await deliver(asked.approval);
    } catch (error) {
      this.invalidate(actionId, error instanceof Undeliverable ? error.rule : 'chat_unavailable');
      return { ok: false, reason: 'chat_unavailable' };
    } finally {
      this.#delivering.delete(code);
    }
    this.tick();
    if (this.stopped) this.invalidateAll('stopped');
    if (this.#approvals.find(code)?.state !== 'open')
      return { ok: false, reason: 'approval_ended' };
    return asked;
  }

  /** Creates a question without sending it. Outside tests, only `askUser` calls this. */
  ask(request: AskRequest): AskResult {
    this.tick();
    if (this.stopped) {
      this.invalidateAll('stopped');
      this.#tryWrite({
        action: request.proposal.action,
        decision: 'refuse',
        rule: 'stopped',
        actionId: request.actionId,
        conversation: request.conversation,
      });
      return { ok: false, reason: 'stopped' };
    }
    const approval = this.#approvals.prepare(request);
    if (approval === 'too_many_open') {
      this.#tryWrite({
        action: request.proposal.action,
        decision: 'refuse',
        rule: approval,
        actionId: request.actionId,
        conversation: request.conversation,
      });
      return { ok: false, reason: approval };
    }
    if (!this.#tryWrite(entryFor(approval, 'ask', request.rule))) {
      return { ok: false, reason: 'log_unavailable' };
    }
    this.#approvals.add(approval);
    return { ok: true, approval };
  }

  /** The user's answer to one question. The caller has already checked who sent it. */
  async answer(code: string, verdict: 'yes' | 'no'): Promise<AnswerResult> {
    // No `await` from here to the claim and its log entry (R3.7).
    this.tick();
    if (this.stopped) this.invalidateAll('stopped');
    const found = this.#approvals.find(code);
    const isAnswer = verdict === 'yes' || verdict === 'no';
    if (!found || found.state !== 'open' || !isAnswer) {
      this.#tryWrite(
        found
          ? entryFor(found.approval, 'refuse', 'not_open')
          : { action: 'answer', decision: 'refuse', rule: 'not_open', actionId: randomUUID() },
      );
      return found?.state === 'expired'
        ? { outcome: 'expired', actionId: found.approval.actionId }
        : { outcome: 'not_open' };
    }
    const { approval } = found;
    const { actionId } = approval;
    if (this.#delivering.has(code)) {
      this.#tryWrite(entryFor(approval, 'refuse', 'not_delivered'));
      return { outcome: 'not_delivered' };
    }

    if (verdict === 'no') {
      this.#approvals.decline(code);
      this.#tryWrite(entryFor(approval, 'declined', 'user'));
      this.#own.settled(actionId, 'declined');
      return { outcome: 'declined', actionId };
    }

    this.#approvals.claim(code);
    // Begins here, so that any later "stop" ends it for good (R5.4).
    const operation = this.#guard.operation();
    try {
      if (!this.#tryWrite(entryFor(approval, 'approved', 'user'))) {
        return { outcome: 'not_run', actionId, reason: 'log_unavailable' };
      }
      const done = await runApproved(this.#sending, approval, operation);
      if (done === null) return { outcome: 'not_run', actionId, reason: 'approval_ended' };
      const { outcome, response } = done;
      const unknown = response.status === 'failed' && response.reason === 'unknown_result';
      if (outcome === 'ran' && (response.status === 'ok' || unknown)) {
        this.#own.settled(actionId, 'added');
      }
      const result = 'reason' in response ? response.reason : response.status;
      const about = resultAbout(approval, response);
      const logged = this.#tryWrite({
        ...about,
        decision: 'result',
        rule: response.status,
        result,
      });
      return { outcome, actionId, response, logged };
    } finally {
      this.#approvals.finish(code);
    }
  }

  /**
   * Ends the approval of one action, for example when its question was not delivered. Returns it
   * if it was already sent, finished or not: the caller must then not say that nothing happened.
   */
  invalidate(actionId: string, reason: string): Approval[] {
    return this.#end(reason, actionId);
  }

  /** Returns the actions already sent and not yet finished, which the caller must name (R5.5). */
  invalidateAll(reason: string): Approval[] {
    return this.#end(reason);
  }

  /**
   * Expires what is due and logs it. Writing an entry takes time, in which more can fall due, so
   * it returns only after a sweep that found nothing.
   */
  tick(): void {
    for (;;) {
      const lapses = this.#approvals.sweep();
      if (lapses.length === 0) return;
      for (const { approval, why } of lapses) {
        this.#tryWrite(entryFor(approval, 'expired', why));
      }
    }
  }

  openApprovals(): Approval[] {
    this.tick();
    return this.#approvals.open();
  }

  /** The open questions that reached the user. */
  openQuestions(): Approval[] {
    return this.openApprovals().filter(({ code }) => !this.#delivering.has(code));
  }

  /** The open questions, looked at without ending or logging any. None while stopped. */
  waiting(): (Approval & { delivered: boolean })[] {
    if (this.stopped) return [];
    return this.#approvals
      .peek()
      .map((approval) => ({ ...approval, delivered: !this.#delivering.has(approval.code) }));
  }

  #end(reason: string, actionId?: string): Approval[] {
    const { ended, sent } = this.#approvals.invalidate(actionId);
    for (const approval of ended) this.#tryWrite(entryFor(approval, 'refuse', reason));
    return sent;
  }

  /** False if the entry is not on disk. Whatever would run on it must then not run (R6.3). */
  #tryWrite(entry: LogEntry): boolean {
    try {
      this.#log.write(entry);
      return true;
    } catch {
      return false;
    }
  }
}

function entryFor(approval: Approval, decision: LogEntry['decision'], rule: string): LogEntry {
  return { ...entryAbout(approval), decision, rule };
}
