// The gate's own chat on Telegram: long polling in, plain text out (plan section 3.6, T15a). Proven
// only against `fakes/telegram-api.ts`: nothing here has reached Telegram or read its documentation.
//
// Every reply is outside data. The token is in the path of every request, so no error of Node, no
// address and nothing from a reply is ever passed on or reported: faults are fixed words.
// Each request leaves at most once, and no redirect is followed. A message goes on a connection of
// its own. Only the poll may be made again, so polls alone keep one open. Node drops it if anything
// comes while it is idle. What a faulty server sends unasked into the next request passes as reply.
//
// An update is handled first and saved second. A crash in between delivers it again, which is safe:
// a second "stop" changes nothing, while one saved and not handled would be lost. A second "yes"
// finds nothing to approve: open approvals end with the process, and older answers are ignored.
//
// Telegram forgets an update once it is asked for those after it, so the saved offset is never used
// to ask: after a week without updates numbers may start lower, and a "stop" be dropped unseen. Only
// what a reply of this process held, or what is too big or has no number, is asked past.
//
// Anyone can write to the bot, so no pause grows with what a sender does, and none is skipped
// unseen, or a "stop" could be. Every reply moves the polling forward: the offset grows, fewer are
// asked for (at most half) or then all again, or what is in the way is passed over and told. So the
// requests before a "stop" are bounded by the number of updates before it.

import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { dirname } from 'node:path';
import type { ChatMessage, ChatPort } from '../types.ts';

const HOST = 'api.telegram.org';

/** Telegram's limit for one text (unconfirmed here: in UTF-16 units or in characters). */
export const MAX_TEXT_LENGTH = 4096;
/** Updates asked for at once, the most that Telegram gives. */
const BATCH = 100;
/** A longer reply is not parsed. */
export const MAX_REPLY_BYTES = 1024 * 1024;
/** How far a longer one is read, and looked through for the number of its first update. */
export const MAX_SEARCH_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
/** Commas and opening brackets of a reply, outside strings. Bounds what parsing can cost. */
export const MAX_REPLY_MARKS = 20_000;
/** Older than this, an offset is no longer asked with: Telegram keeps no update that long. */
const CONFIRM_FOR_MS = 24 * 60 * 60_000;
/** The longest wait that a reply can ask for. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;
/** How many of the newest updates are kept when not even a number to start from is known. */
const KEEP_WHEN_LOST = 100;

export type TelegramTiming = {
  /** How long Telegram is asked to hold a poll open, in whole seconds. */
  pollSeconds: number;
  /** How much longer than that a poll may take. */
  pollGraceMs: number;
  /** Below the gate's own limit for a send, so that the outcome is known here first. */
  sendMs: number;
  firstPauseMs: number;
  maxPauseMs: number;
  /** How long one message may take to be handled before the next one is delivered. */
  handlerMs: number;
};

const TIMING: TelegramTiming = {
  pollSeconds: 50,
  pollGraceMs: 10_000,
  sendMs: 20_000,
  firstPauseMs: 1_000,
  maxPauseMs: 30_000,
  handlerMs: 5_000,
};

export type TelegramFault =
  | 'unreachable'
  | 'not_authorised'
  | 'another_poller'
  | 'too_many_requests'
  | 'server_error'
  | 'bad_reply'
  | 'bad_update'
  | 'messages_missed'
  | 'handler_failed'
  | 'offset_unreadable'
  | 'offset_not_saved';

export type TelegramOptions = {
  token: string;
  /** The user's private chat, asked before every send. */
  chatId: () => string | undefined;
  /** Where the offset is kept. Its folder must exist. */
  offsetPath: string;
  /** Told once of each fault until a poll succeeds again, and of each further loss, or possible one. */
  onFault?: (fault: TelegramFault) => void;
  /** For tests: a fake server on this computer. A port is all that can be chosen, never a host. */
  testPort?: number;
  timing?: Partial<TelegramTiming>;
};

/** `certainlyNotSent` false means that the message may have arrived. Never retried. */
export class TelegramSendError extends Error {
  readonly certainlyNotSent: boolean;

  constructor(certainlyNotSent: boolean, why: string) {
    super(`${certainlyNotSent ? 'not sent' : 'perhaps sent'}: ${why}`);
    this.name = 'TelegramSendError';
    this.certainlyNotSent = certainlyNotSent;
  }
}

/**
 * What could still be told of a reply too big to be read: of its first update, how many fit, and how
 * it starts.
 */
type TooBig = { first?: number; sender?: string; fit: number; head: string };

type Outcome =
  | { ok: true; result: unknown; reply: string }
  | {
      ok: false;
      fault: TelegramFault;
      certainlyNotSent: boolean;
      retryAfterMs?: number;
      /** Only of a reply that can never be read, not of one that was cut off. */
      tooBig?: TooBig;
      /** A connection kept from an earlier poll was lost. */
      again?: boolean;
    };

type Saved = { offset: number; date: number };

/** What the polling asks for next. */
type Next = {
  /** How many updates. */
  limit: number;
  /** What the last cut asked for. */
  fitted: number;
  /**
   * `cut`: fewer are asked for. `fits`: those were read, and now one is asked for alone.
   * `unnumbered`: the first one waiting gave no number, so many are asked for.
   */
  last: 'read' | 'cut' | 'fits' | 'unnumbered';
  /** The last of the growing pauses. */
  pause: number;
};

/** A quote within a text is escaped, so nothing a sender writes matches this. */
const UPDATE_ID = /"update_id"\s*:\s*(\d{1,15})\s*[,}]/;

const numberIn = (text: string): number | undefined => {
  const found = UPDATE_ID.exec(text);
  return found ? Number(found[1]) : undefined;
};

/**
 * The sender of the first update of a reply. Only from the very start of the reply, so that neither
 * a text nor a message replied to is taken for it. A space here stands for any white space or none.
 */
const SENDER = new RegExp(
  (
    String.raw`^\{ "ok" : true , "result" : \[ \{ "update_id" : \d+ , ` +
    String.raw`"(?:edited_)?message" : \{ "message_id" : \d+ , "from" : \{ "id" : (\d+) [,}]`
  ).replaceAll(' ', '\\s*'),
);

const senderIn = (text: string): string | undefined => SENDER.exec(text)?.[1];

/** How many updates came whole before `end`: one less than the numbers there. Only a guess. */
const fitting = (reply: string, end: number) => reply.slice(0, end).split('"update_id"').length - 2;

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/** Where a reply has too many marks, or -1. Strings are stepped over: what a text says is free. */
function tooManyMarksAt(text: string): number {
  let marks = 0;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code === 34) {
      // To the quote that ends the string: one after an even number of backslashes.
      for (;;) {
        at = text.indexOf('"', at + 1);
        if (at < 0) return -1;
        let before = at - 1;
        while (text.charCodeAt(before) === 92) before--;
        if ((at - before) % 2 === 1) break;
      }
      // `,`, `[` and `{`.
    } else if ((code === 44 || code === 91 || code === 123) && ++marks > MAX_REPLY_MARKS) {
      return at;
    }
  }
  return -1;
}

/** As the gate trims a text before it looks for "stop" (`gate/chat.ts`). */
const STOP_EDGES = /^[\s\p{P}\p{S}\uFE0F]+|[\s\p{P}\p{S}\uFE0F]+$/gu;
// A long run of characters that the gate trims, with others on both sides of it: trimming takes
// quadratically long on one. The first is for the gate's "stop", the second for its other words.
const LONG_INSIDE_STOP =
  /(?<=[^\s\p{P}\p{S}\uFE0F])[\s\p{P}\p{S}\uFE0F]{65,}(?=[^\s\p{P}\p{S}\uFE0F])/u;
const LONG_INSIDE_WORD = /(?<=[^\s\p{P}])[\s\p{P}]{65,}(?=[^\s\p{P}])/u;

/** Whether the gate takes this text for "stop". */
const isStop = (text: string): boolean =>
  !LONG_INSIDE_STOP.test(text) && text.replace(STOP_EDGES, '').toLowerCase() === 'stop';

/**
 * The text as the gate gets it. One that would be slow to trim is no "stop", "start" or answer
 * unless `isStop` says so, so nothing is lost by leaving it empty.
 */
function quickToTrim(text: string): string {
  if (LONG_INSIDE_STOP.test(text)) return '';
  return !LONG_INSIDE_WORD.test(text) || isStop(text) ? text : '';
}

/**
 * The fields of a message that the user typed to the bot, as `@grammyjs/types` 5.2.0 lists them. A
 * text with any other field, one added later included, cannot approve or start.
 */
const TYPED_FIELDS = new Set([
  'message_id',
  'message_thread_id',
  'is_topic_message',
  'direct_messages_topic',
  'from',
  'chat',
  'date',
  'edit_date',
  'sender_tag',
  'sender_boost_count',
  'text',
  'entities',
  'link_preview_options',
  'effect_id',
  'paid_star_count',
  'has_protected_content',
  'reply_to_message',
  'reply_to_story',
  'reply_to_checklist_task_id',
  'reply_to_poll_option_id',
  'external_reply',
  'quote',
]);

/** What the sender typed: the text without any part that is formatted as a quotation. */
function typed(text: string, entities: unknown): { text: string; onlyQuote: boolean } {
  const nothing = { text: '', onlyQuote: true };
  if (entities === undefined) return { text, onlyQuote: false };
  if (!Array.isArray(entities)) return nothing;
  const quotes: [number, number][] = [];
  for (const entity of entities) {
    if (!isObject(entity)) return nothing;
    if (entity.type !== 'blockquote' && entity.type !== 'expandable_blockquote') continue;
    const { offset, length } = entity;
    // A quotation whose place is unknown may be all of it.
    if (!isCount(offset) || !isCount(length) || offset + length > text.length) return nothing;
    // An empty one takes nothing away, and would make the text longer.
    if (length === 0) continue;
    quotes.push([offset, offset + length]);
  }
  if (quotes.length === 0) return { text, onlyQuote: false };
  const own: string[] = [];
  let end = 0;
  for (const [from, to] of quotes.sort((a, b) => a[0] - b[0])) {
    if (from > end) own.push(text.slice(end, from));
    end = Math.max(end, to);
  }
  own.push(text.slice(end));
  // Parts on both sides of a quotation are not joined into one word.
  const left = own.join('\n');
  return left.trim() === '' ? nothing : { text: left, onlyQuote: false };
}

/**
 * The message of an update, with the time that tells it from an earlier one of the same number.
 * `null` for a kind that is not a message, `'bad'` if it does not say who wrote where.
 */
function read(update: Fields): { message: ChatMessage; date?: number } | 'bad' | null {
  const edited = update.message === undefined;
  const found = edited ? update.edited_message : update.message;
  if (found === undefined) return null;
  if (!isObject(found)) return 'bad';
  const { from, chat } = found;
  if (!isObject(from) || !isObject(chat)) return 'bad';
  if (!Number.isSafeInteger(from.id) || !Number.isSafeInteger(chat.id)) return 'bad';

  // No longer text comes from Telegram, and the gate's trimming of one takes quadratically long.
  const words =
    typeof found.text === 'string' && found.text.length <= MAX_TEXT_LENGTH
      ? typed(found.text, found.entities)
      : { text: '', onlyQuote: found.quote !== undefined || found.external_reply !== undefined };
  // Not for a "stop": a field that is not known must not make stopping harder.
  const unusual =
    typeof found.text === 'string' &&
    !isStop(words.text) &&
    Object.keys(found).some((name) => !TYPED_FIELDS.has(name));
  const forwarded =
    unusual ||
    words.onlyQuote ||
    Object.keys(found).some((name) => name.startsWith('forward_')) ||
    found.is_automatic_forward !== undefined ||
    found.via_bot !== undefined ||
    found.sender_business_bot !== undefined;
  const date = edited ? found.edit_date : found.date;
  return {
    message: {
      senderId: String(from.id),
      chatId: String(chat.id),
      isPrivate: chat.type === 'private',
      forwarded,
      edited,
      text: quickToTrim(words.text),
      // Without a time a "stop" still counts, and nothing else does.
      sentAt: isCount(found.date) ? found.date * 1000 : Number.NaN,
    },
    ...(isCount(date) ? { date } : {}),
  };
}

/** Who sent the message of an update, if that can be read. */
function senderOf({ message, edited_message: edited }: Fields): string | undefined {
  const { from } = Object(message ?? edited) as Fields;
  return isObject(from) && Number.isSafeInteger(from.id) ? String(from.id) : undefined;
}

function faultOf(status: number): TelegramFault {
  if (status === 401 || status === 404) return 'not_authorised';
  if (status === 409) return 'another_poller';
  if (status === 429) return 'too_many_requests';
  return status >= 500 ? 'server_error' : 'bad_reply';
}

/** The offset, unless it is too old to ask with or the clock was set back since. */
function fresh(held: { offset: number; at: number } | undefined): number | undefined {
  if (!held) return undefined;
  const age = Date.now() - held.at;
  return age >= 0 && age < CONFIRM_FOR_MS ? held.offset : undefined;
}

export class TelegramChat implements ChatPort {
  // Private, so that printing the adapter shows none of them.
  #token: string;
  #chatId: TelegramOptions['chatId'];
  #offsetPath: string;
  #onFault: TelegramOptions['onFault'];
  #testPort?: number;
  /** Keeps the connection of the polls. */
  #polls: http.Agent;
  #timing: TelegramTiming;
  #handler?: (message: ChatMessage) => Promise<void>;
  #open = new Set<http.ClientRequest>();
  #closed = false;
  /** Ends whatever the polling is waiting for. */
  #wake?: () => void;
  #polling: Promise<void> = Promise.resolve();
  #saved?: Saved;
  /** The offset to ask with next, so that Telegram forgets what was handled. */
  #confirm?: { offset: number; at: number };
  /** The last of them, also after a reply that held nothing. */
  #known?: { offset: number; at: number };
  /** Asked with when no number to go on from is known: all but that many newest are dropped. */
  #newest?: number;
  #told = new Set<TelegramFault>();
  /** The last reply if none of its updates had a number, or the start of one too big to read. */
  #stuck?: string;

  constructor(options: TelegramOptions) {
    const { token, chatId, offsetPath, onFault, testPort, timing } = options;
    // Nothing that could change the path it becomes part of. Never quoted.
    if (typeof token !== 'string' || !/^\d{1,20}:[A-Za-z0-9_-]{1,100}$/.test(token)) {
      throw new Error('not a Telegram bot token');
    }
    if (testPort !== undefined) {
      if (!Number.isInteger(testPort) || testPort < 1 || testPort > 65535) {
        throw new Error('not a port');
      }
    }
    this.#token = token;
    this.#chatId = chatId;
    this.#offsetPath = offsetPath;
    this.#onFault = onFault;
    this.#testPort = testPort;
    const { Agent } = testPort === undefined ? https : http;
    this.#polls = new Agent({ keepAlive: true, maxSockets: 1 });
    this.#timing = { ...TIMING, ...timing };
  }

  /** Polling starts with the first handler, so that nothing is taken with nobody listening. */
  onMessage(handler: (message: ChatMessage) => Promise<void>): void {
    const first = this.#handler === undefined;
    this.#handler = handler;
    if (!first) return;
    this.#polling = this.#poll().catch(() => this.#fault('bad_reply'));
  }

  async send(text: string): Promise<void> {
    if (this.#closed) throw new TelegramSendError(true, 'closed');
    if (typeof text !== 'string' || text.length === 0) {
      throw new TelegramSendError(true, 'there is no text');
    }
    if (text.length > MAX_TEXT_LENGTH) throw new TelegramSendError(true, 'the text is too long');
    const chatId = this.#chatId();
    // Only a private chat has a positive number, and codes go nowhere else.
    if (chatId === undefined || !/^[1-9]\d{0,19}$/.test(chatId)) {
      throw new TelegramSendError(true, 'no chat is set');
    }
    const outcome = await this.#call(
      'sendMessage',
      { chat_id: chatId, text, link_preview_options: { is_disabled: true } },
      this.#timing.sendMs,
    );
    if (!outcome.ok) throw new TelegramSendError(outcome.certainlyNotSent, outcome.fault);
    const sent = outcome.result;
    // So that some other reply is never taken for the confirmation.
    if (
      !isObject(sent) ||
      !isCount(sent.message_id) ||
      !isObject(sent.chat) ||
      String(sent.chat.id) !== chatId
    ) {
      throw new TelegramSendError(false, 'bad_reply');
    }
  }

  /** Ends every request and wait at once. Resolves when the polling has ended. */
  close(): Promise<void> {
    this.#closed = true;
    for (const request of this.#open) request.destroy();
    this.#polls.destroy();
    this.#wake?.();
    return this.#polling;
  }

  // Internals.

  #fault(fault: TelegramFault): void {
    if (this.#closed || this.#told.has(fault)) return;
    this.#told.add(fault);
    try {
      this.#onFault?.(fault);
    } catch {
      // A report that fails must not end the polling.
    }
  }

  /**
   * Asks for updates and hands them over, one request after another.
   * - Too big a reply: ask for as many as came whole (at most half), then the next alone.
   * - Too big even alone: go on after its number.
   * - No number, too big or not: ask for all, to find the number of a later one. If there is none,
   *   step past as many as are in the way, counted from the last known number. With no number known,
   *   ask for ever fewer of the newest. Each such request may drop earlier ones, so a loss is told
   *   after it, unless fewer came than asked for or the reply is the very same as the last.
   * - A failed request: the same again after a growing pause.
   */
  async #poll(): Promise<void> {
    // Not within `onMessage`: whoever registers may not be ready yet.
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.#load();
    const { pollSeconds, pollGraceMs, firstPauseMs } = this.#timing;
    const next: Next = { limit: BATCH, fitted: BATCH, last: 'read', pause: 0 };
    while (!this.#closed) {
      const offset =
        fresh(this.#confirm) ?? (this.#newest === undefined ? undefined : -this.#newest);
      const asked = performance.now();
      const outcome = await this.#call(
        'getUpdates',
        {
          ...(offset === undefined ? {} : { offset }),
          limit: next.limit,
          timeout: pollSeconds,
          allowed_updates: ['message', 'edited_message'],
        },
        pollSeconds * 1000 + pollGraceMs,
      );
      // Asked once more, on a new connection, which cannot fail in this way.
      if (!outcome.ok && outcome.again) continue;
      if (!outcome.ok && outcome.tooBig) {
        await this.#tooBig(outcome.tooBig, offset, next);
        continue;
      }
      if (!outcome.ok || !Array.isArray(outcome.result)) {
        this.#fault(outcome.ok ? 'bad_reply' : outcome.fault);
        const asks = (!outcome.ok && outcome.retryAfterMs) || 0;
        await this.#sleep(Math.max(this.#longer(next), asks));
        continue;
      }
      const updates: unknown[] = outcome.result.slice(0, BATCH);
      // Not one of them says where to go on from.
      const stuck = updates.length > 0 && !updates.some((one) => isCount(Object(one).update_id));
      if (stuck && next.limit < BATCH) {
        // One behind them may have a number, so all are asked for before any is told of.
        next.limit = BATCH;
        next.last = 'unnumbered';
        continue;
      }
      // Each fault is told anew, unless the very same stuck reply came again.
      const stuckReply = stuck ? outcome.reply : undefined;
      if (stuckReply === undefined || stuckReply !== this.#stuck) this.#told.clear();
      this.#stuck = stuckReply;
      // Fewer than asked for are all there were: none was dropped.
      if ((offset ?? 0) < 0 && updates.length >= Math.min(next.limit, -offset!)) {
        this.#fault('messages_missed');
      }
      if (stuck) {
        // Without a number none is handled: this only tells of each, before it is passed over.
        await this.#deliver(updates);
        next.last = 'read';
        const known = fresh(this.#known);
        // With no number known, and fewer than asked for, nothing is behind them: they stay.
        if (known !== undefined || updates.length === BATCH) {
          this.#passUnnumbered(undefined, offset, updates.length);
        }
        await this.#sleep(known === undefined ? this.#longer(next) : firstPauseMs);
        continue;
      }
      this.#confirm = undefined;
      this.#newest = undefined;
      if (next.last === 'cut') {
        // The next one alone, as it may be too big even so. If not, as many as before.
        next.limit = 1;
        next.last = 'fits';
      } else {
        next.limit = next.last === 'fits' && next.fitted > 1 ? next.fitted : BATCH;
        next.last = 'read';
      }
      const highest = await this.#deliver(updates);
      if (highest !== undefined) this.#goOn(highest + 1);
      next.pause = 0;
      const onward = highest !== undefined && (offset === undefined || highest >= offset);
      // A server that does not hold the poll open must not be asked without end.
      if (!onward && performance.now() - asked < firstPauseMs) await this.#sleep(firstPauseMs);
    }
  }

  /** After a reply too big to be read: fewer are asked for, or what is in the way is passed over. */
  async #tooBig(found: TooBig, offset: number | undefined, next: Next): Promise<void> {
    const { first, sender, fit, head } = found;
    // Too big to count. A message's number is near its start, so another reply starts otherwise.
    if ((offset ?? 0) < 0 && head !== this.#stuck) {
      this.#told.delete('messages_missed');
      this.#fault('messages_missed');
    }
    this.#stuck = head;
    if (next.last === 'unnumbered') {
      // Asked for many: a number found now is of one after it. With a number to go on from,
      // what is passed over was not passed over before, so it is told again.
      if (first !== undefined || fresh(this.#known) !== undefined) {
        this.#told.delete('messages_missed');
      }
      next.limit = 1;
      next.last = 'read';
      if (this.#passUnnumbered(first, offset)) next.pause = 0;
      else await this.#sleep(this.#timing.firstPauseMs);
    } else if (next.limit > 1) {
      // Their number may be what makes it too big. Never more than half, so that this ends.
      this.#fault('bad_reply');
      next.limit = next.fitted = Math.max(1, Math.min(fit, next.limit >> 1));
      next.last = 'cut';
    } else if (first === undefined) {
      next.last = 'unnumbered';
      next.limit = BATCH;
    } else {
      // Likely alone if found behind others. Else the next may be too big as well.
      next.limit = next.last === 'fits' ? BATCH : 1;
      next.last = 'read';
      // Goes past it, or it would block all after it. A lower number than asked with is one
      // that came before: only then a pause, and it is not told again.
      const isNew = offset === undefined || first >= offset;
      if (isNew) this.#told.delete('messages_missed');
      this.#lost(sender);
      this.#goOn(first + 1);
      if (isNew) next.pause = 0;
      else await this.#sleep(this.#longer(next));
    }
  }

  #longer(next: Next): number {
    const { firstPauseMs, maxPauseMs } = this.#timing;
    return (next.pause = Math.min(Math.max(next.pause * 2, firstPauseMs), maxPauseMs));
  }

  /** Reports what cannot be handed over. Unless a stranger sent it, it may have been a "stop". */
  #lost(sender: string | undefined): void {
    let user: string | undefined;
    try {
      user = this.#chatId();
    } catch {
      // Not known, and that must not end the polling.
    }
    const stranger = sender !== undefined && user !== undefined && sender !== user;
    this.#fault(stranger ? 'bad_update' : 'messages_missed');
  }

  // Passes over `count` without a number, or up to `next`, a later one. True if it was `next`.
  #passUnnumbered(next: number | undefined, askedWith: number | undefined, count = 1): boolean {
    this.#fault('messages_missed');
    if (next !== undefined && (askedWith === undefined || next > askedWith)) {
      this.#goOn(next);
      return true;
    }
    const known = fresh(this.#known);
    if (known !== undefined) {
      // Numbers only go up, so every update below `known + count` is among those `count`.
      this.#goOn(known + count);
    } else if (this.#newest === undefined) {
      this.#newest = KEEP_WHEN_LOST;
    } else {
      this.#newest = Math.max(1, this.#newest >> 1);
    }
    return false;
  }

  #goOn(offset: number): void {
    this.#confirm = this.#known = { offset, at: Date.now() };
  }

  /** Hands over each update in turn and returns the highest number seen. */
  async #deliver(updates: unknown[]): Promise<number | undefined> {
    let highest: number | undefined;
    for (const update of updates) {
      // So that nothing else waits for the whole batch.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.#closed) break;
      if (!isObject(update)) {
        this.#fault('bad_update');
        continue;
      }
      const id = isCount(update.update_id) ? update.update_id : undefined;
      if (id !== undefined) highest = Math.max(highest ?? id, id);
      const found = read(update);
      if (found === null) {
        if (id === undefined) this.#fault('bad_update');
        continue;
      }
      if (found === 'bad' || id === undefined) {
        this.#lost(senderOf(update));
        continue;
      }
      const { message, date } = found;
      const saved = this.#saved;
      // Handled before. A "stop" is taken again all the same: twice does no harm, and a saved
      // offset that is wrong must not swallow one.
      const before = saved && date !== undefined && id < saved.offset && date <= saved.date;
      if (before && !isStop(message.text)) continue;
      // Not saved if closed meanwhile, so that it comes again.
      if (!(await this.#hand(message))) break;
      this.#save({ offset: id + 1, date: Math.max(date ?? 0, saved?.date ?? 0) });
    }
    return highest;
  }

  /** False only if `close` came first. */
  async #hand(message: ChatMessage): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const ended = new Promise<'closed' | 'late'>((resolve) => {
      // A turn later, so that a handler that has already done its work counts as done.
      this.#wake = () => setImmediate(() => resolve('closed'));
      timer = setTimeout(() => resolve('late'), this.#timing.handlerMs);
    });
    try {
      const handled = this.#handler!(message).then(() => 'done' as const);
      const first = await Promise.race([handled, ended]);
      if (first === 'late') this.#fault('handler_failed');
      return first !== 'closed';
    } catch {
      this.#fault('handler_failed');
      return true;
    } finally {
      clearTimeout(timer);
      this.#wake = undefined;
    }
  }

  async #sleep(ms: number): Promise<void> {
    if (this.#closed) return;
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve) => {
      this.#wake = resolve;
      timer = setTimeout(resolve, ms);
    });
    clearTimeout(timer);
    this.#wake = undefined;
  }

  /** A missing or damaged file means that nothing is known to be handled. */
  #load(): void {
    let fd: number | undefined;
    try {
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
      fd = openSync(this.#offsetPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      const stats = fstatSync(fd);
      if (!stats.isFile() || stats.size > 200) throw new Error('not an offset file');
      const found: unknown = JSON.parse(readFileSync(fd, 'utf8'));
      if (!isObject(found) || !isCount(found.offset) || !isCount(found.date)) {
        throw new Error('not an offset file');
      }
      // No message is from days ahead, and such a time would mark every later one as handled.
      if (found.date * 1000 > Date.now() + CONFIRM_FOR_MS) throw new Error('not an offset file');
      this.#saved = { offset: found.offset, date: found.date };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.#fault('offset_unreadable');
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /** A whole new file, renamed into place. */
  #save(saved: Saved): void {
    // Held in memory even if the disk fails.
    this.#saved = saved;
    const temporary = `${this.#offsetPath}.tmp`;
    try {
      rmSync(temporary, { force: true });
      const fd = openSync(temporary, 'wx', 0o600);
      try {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, JSON.stringify(saved));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.#offsetPath);
      const folder = openSync(dirname(this.#offsetPath), 'r');
      try {
        fsyncSync(folder);
      } finally {
        closeSync(folder);
      }
    } catch {
      this.#fault('offset_not_saved');
    }
  }

  /** One request. Resolves in every case, with nothing of Node's errors or of a failed reply. */
  async #call(method: 'getUpdates' | 'sendMessage', body: object, ms: number): Promise<Outcome> {
    const data = JSON.stringify(body);
    const agent = method === 'getUpdates' ? this.#polls : false;
    let connected = false;
    let request: http.ClientRequest | undefined;
    let timer: NodeJS.Timeout | undefined;
    const lost = (): Outcome => ({
      ok: false,
      fault: 'unreachable',
      certainlyNotSent: !connected,
      again: request?.reusedSocket,
    });
    try {
      const local = this.#testPort !== undefined;
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const sending = (local ? http : https).request({
          protocol: local ? 'http:' : 'https:',
          hostname: local ? '127.0.0.1' : HOST,
          port: local ? this.#testPort : 443,
          path: `/bot${this.#token}/${method}`,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(data)),
          },
          // For a message a new one, so that none closed by the server meanwhile is written to.
          agent,
          // Whatever the environment says.
          rejectUnauthorized: true,
        });
        request = sending;
        this.#open.add(sending);
        // The limit of the whole exchange, the reply's body included.
        timer = setTimeout(() => sending.destroy(), ms);
        sending.on('socket', (socket) => {
          // A kept one has connected already, and would gather a listener at each poll.
          if (sending.reusedSocket) return;
          socket.once(local ? 'connect' : 'secureConnect', () => (connected = true));
        });
        sending.on('response', resolve);
        sending.on('error', reject);
        // Some endings come without an error.
        sending.on('close', reject);
        sending.end(data);
      });
      return await this.#outcome(response);
    } catch {
      return lost();
    } finally {
      clearTimeout(timer);
      if (request) {
        this.#open.delete(request);
        request.destroy();
      }
    }
  }

  async #outcome(response: IncomingMessage): Promise<Outcome> {
    const status = response.statusCode!;
    // A 4xx says that the request was not carried out.
    const failed: Outcome = {
      ok: false,
      fault: faultOf(status),
      certainlyNotSent: status >= 400 && status < 500,
    };
    let reply: unknown;
    let text = '';
    let tooBig: TooBig | undefined;
    try {
      let length = 0;
      const limit = status === 200 ? MAX_REPLY_BYTES : MAX_ERROR_BYTES;
      // The reply so far. Once it is too long, only the end of what was looked through.
      let chunks: Buffer[] = [];
      // Leaving the loop early drops the connection, and with it the rest of the body.
      for await (const chunk of response as AsyncIterable<Buffer>) {
        length += chunk.byteLength;
        // With the number found the rest is still read, so that the connection is kept.
        if (tooBig?.first === undefined) {
          chunks.push(chunk);
          if (length <= limit) continue;
          if (status !== 200) return failed;
          const part = Buffer.concat(chunks);
          const seen = part.toString('latin1');
          const head = seen.slice(0, 300);
          tooBig ??= { sender: senderIn(head), fit: fitting(seen, limit), head };
          tooBig.first = numberIn(seen);
          chunks = [part.subarray(-64)];
        }
        if (length > MAX_SEARCH_BYTES) break;
      }
      if (tooBig) return { ...failed, tooBig };
      const body = Buffer.concat(chunks);
      text = body.toString('utf8');
      await new Promise<void>((resolve) => setImmediate(resolve));
      const excess = tooManyMarksAt(text);
      if (excess >= 0) {
        if (status !== 200) return failed;
        const fit = fitting(text, excess);
        // Read as above, so that one reply starts the same however it was too big.
        const head = body.toString('latin1', 0, 300);
        const found = { first: numberIn(text), sender: senderIn(text), fit, head };
        return { ...failed, tooBig: found };
      }
      reply = JSON.parse(text);
    } catch {
      // Neither error is passed on: both can quote the reply. One cut off after it was too long
      // can never be read either.
      return tooBig?.first === undefined ? failed : { ...failed, tooBig };
    }
    if (!isObject(reply)) return failed;
    if (status === 200 && reply.ok === true) return { ok: true, result: reply.result, reply: text };
    const { parameters } = reply;
    const after = isObject(parameters) ? parameters.retry_after : undefined;
    if (status !== 429 || !isCount(after)) return failed;
    return { ...failed, retryAfterMs: Math.min(after * 1000, MAX_RETRY_AFTER_MS) };
  }
}
