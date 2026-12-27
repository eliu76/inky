// The gate's own chat on Telegram: long polling in, plain text out (plan section 3.6, T15a). Proven
// only against `fakes/telegram-api.ts`: no request of this code has ever reached Telegram, and its
// documentation could not be read here.
//
// Every reply is outside data. The token is part of the path of every request, so no error of Node,
// no address and nothing from a reply is ever passed on or reported: faults are fixed words.
//
// Each request leaves at most once, on a connection of its own, and no redirect is followed. Only
// the poll is made again.
//
// An update is handled first and saved second, "stop" and "yes" alike. A crash in between delivers
// it again, and that is the safe way round: a second "stop" changes nothing, while a "stop" that
// was saved and not handled would be lost. A second "yes" finds nothing to approve, because open
// approvals and their codes end with the process, and answers older than it are ignored.
//
// Telegram forgets an update once it is asked for those after it. The saved offset is never used
// to ask: after a week without updates the next number is chosen at random, maybe a lower one, and
// asking past it would drop a "stop" unseen. It only tells which updates were handled before, by
// their number and time together. What is asked past is only what a reply of this process held.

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
/** Updates asked for at once. */
const BATCH = 10;
/** A longer reply is not read to its end. */
export const MAX_REPLY_BYTES = 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
/** Commas and opening brackets of a reply, outside strings. Bounds what parsing can cost. */
export const MAX_REPLY_MARKS = 20_000;
/** Older than this, an offset is no longer asked with: Telegram keeps no update that long. */
const CONFIRM_FOR_MS = 24 * 60 * 60_000;
/** The longest wait that a reply can ask for. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;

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
  | 'handler_failed'
  | 'offset_unreadable'
  | 'offset_not_saved';

export type TelegramOptions = {
  token: string;
  /** The user's private chat, asked before every send. */
  chatId: () => string | undefined;
  /** Where the offset is kept. Its folder must exist. */
  offsetPath: string;
  /** Told once of each fault, until a poll succeeds again. */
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

type Outcome =
  | { ok: true; result: unknown }
  | {
      ok: false;
      fault: TelegramFault;
      certainlyNotSent: boolean;
      retryAfterMs?: number;
      /** The number of the first update of a reply that is too big ever to be read. */
      tooBig?: number;
    };

type Saved = { offset: number; date: number };

/** How a reply of `getUpdates` begins. Nothing a sender writes can come before the number. */
const FIRST_UPDATE = /^\{"ok":true,"result":\[\{"update_id":(\d{1,15}),/;

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/** Looked at before parsing. Strings are stepped over, so that what a text says does not count. */
function hasTooManyMarks(text: string): boolean {
  let marks = 0;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code === 34) {
      // To the quote that ends the string: one after an even number of backslashes.
      for (;;) {
        at = text.indexOf('"', at + 1);
        if (at < 0) return false;
        let before = at - 1;
        while (text.charCodeAt(before) === 92) before--;
        if ((at - before) % 2 === 1) break;
      }
      // `,`, `[` and `{`.
    } else if ((code === 44 || code === 91 || code === 123) && ++marks > MAX_REPLY_MARKS) {
      return true;
    }
  }
  return false;
}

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
  const forwarded =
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
      text: words.text,
      // Without a time a "stop" still counts, and nothing else does.
      sentAt: isCount(found.date) ? found.date * 1000 : Number.NaN,
    },
    ...(isCount(date) ? { date } : {}),
  };
}

export class TelegramChat implements ChatPort {
  // Private, so that printing the adapter shows none of them.
  #token: string;
  #chatId: TelegramOptions['chatId'];
  #offsetPath: string;
  #onFault: TelegramOptions['onFault'];
  #testPort?: number;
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
  #lastFault?: TelegramFault;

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
    this.#timing = { ...TIMING, ...timing };
  }

  /** Polling starts with the first handler, so that nothing is taken with nobody listening. */
  onMessage(handler: (message: ChatMessage) => Promise<void>): void {
    const first = this.#handler === undefined;
    this.#handler = handler;
    if (!first || this.#closed) return;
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
    this.#wake?.();
    return this.#polling;
  }

  // Internals.

  #fault(fault: TelegramFault): void {
    if (this.#closed || fault === this.#lastFault) return;
    this.#lastFault = fault;
    try {
      this.#onFault?.(fault);
    } catch {
      // A report that fails must not end the polling.
    }
  }

  async #poll(): Promise<void> {
    // Not within `onMessage`: whoever registers may not be ready yet.
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.#load();
    const { pollSeconds, pollGraceMs, firstPauseMs, maxPauseMs } = this.#timing;
    let pause = 0;
    let limit = BATCH;
    while (!this.#closed) {
      const confirm = this.#confirm;
      const age = confirm ? Date.now() - confirm.at : 0;
      const offset = confirm && age >= 0 && age < CONFIRM_FOR_MS ? confirm.offset : undefined;
      const asked = performance.now();
      const outcome = await this.#call(
        'getUpdates',
        {
          ...(offset === undefined ? {} : { offset }),
          limit,
          timeout: pollSeconds,
          allowed_updates: ['message', 'edited_message'],
        },
        pollSeconds * 1000 + pollGraceMs,
      );
      if (this.#closed) return;
      const failed = !outcome.ok || !Array.isArray(outcome.result);
      if (failed) {
        // An update too big to be read by itself is passed over, or it would block all after it.
        if (!outcome.ok && limit === 1 && outcome.tooBig !== undefined) {
          this.#fault('bad_update');
          this.#confirm = { offset: outcome.tooBig + 1, at: Date.now() };
          limit = BATCH;
          await this.#sleep(firstPauseMs);
          continue;
        }
        this.#fault(outcome.ok ? 'bad_reply' : outcome.fault);
        // One update at a time, in case it is their number that makes the reply too long.
        if (!outcome.ok && outcome.fault === 'bad_reply') limit = 1;
        pause = Math.min(Math.max(pause * 2, firstPauseMs), maxPauseMs);
        const wait = outcome.ok ? 0 : (outcome.retryAfterMs ?? 0);
        await this.#sleep(Math.max(pause, wait));
        continue;
      }
      const updates = outcome.result as unknown[];
      this.#confirm = undefined;
      this.#lastFault = undefined;
      limit = BATCH;
      const highest = await this.#deliver(updates);
      if (this.#closed) return;
      if (highest !== undefined) this.#confirm = { offset: highest + 1, at: Date.now() };
      const onward = highest !== undefined && (offset === undefined || highest >= offset);
      if (onward) {
        pause = 0;
      } else if (updates.length > 0 && highest === undefined) {
        pause = Math.min(Math.max(pause * 2, firstPauseMs), maxPauseMs);
        await this.#sleep(pause);
      } else {
        pause = 0;
        // A server that does not hold the poll open must not be asked without end.
        if (performance.now() - asked < firstPauseMs) await this.#sleep(firstPauseMs);
      }
    }
  }

  /** Hands over each update in turn and returns the highest number seen. */
  async #deliver(updates: unknown[]): Promise<number | undefined> {
    let highest: number | undefined;
    for (const update of updates.slice(0, BATCH)) {
      // So that nothing else waits for the whole batch.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.#closed) break;
      if (!isObject(update) || !isCount(update.update_id)) {
        this.#fault('bad_update');
        continue;
      }
      const id = update.update_id;
      highest = Math.max(highest ?? id, id);
      const found = read(update);
      if (found === null) continue;
      if (found === 'bad') {
        this.#fault('bad_update');
        continue;
      }
      const { message, date } = found;
      const saved = this.#saved;
      if (saved && date !== undefined && id < saved.offset && date <= saved.date) continue;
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
    let connected = false;
    let request: http.ClientRequest | undefined;
    let timer: NodeJS.Timeout | undefined;
    const lost = (): Outcome => ({
      ok: false,
      fault: 'unreachable',
      certainlyNotSent: !connected,
    });
    try {
      if (this.#closed) return lost();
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
          // A new connection, so that none closed by the server meanwhile is ever written to.
          agent: false,
          // Whatever the environment says.
          rejectUnauthorized: true,
        });
        request = sending;
        this.#open.add(sending);
        // The limit of the whole exchange, the reply's body included.
        timer = setTimeout(() => sending.destroy(), ms);
        sending.on('socket', (socket) => {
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
    const fault: TelegramFault =
      status === 401 || status === 404
        ? 'not_authorised'
        : status === 409
          ? 'another_poller'
          : status === 429
            ? 'too_many_requests'
            : status >= 500
              ? 'server_error'
              : 'bad_reply';
    // A 4xx says that the request was not carried out.
    const failed: Outcome = {
      ok: false,
      fault,
      certainlyNotSent: status >= 400 && status < 500,
    };
    let reply: unknown;
    const chunks: Buffer[] = [];
    // Only of a reply that can never be read, not of one that was cut off.
    const tooBig = (): Outcome => {
      const head = Buffer.concat(chunks).toString('utf8', 0, 100);
      const first = status === 200 ? FIRST_UPDATE.exec(head) : null;
      return first ? { ...failed, tooBig: Number(first[1]) } : failed;
    };
    try {
      let length = 0;
      const limit = status === 200 ? MAX_REPLY_BYTES : MAX_ERROR_BYTES;
      // Leaving the loop early drops the connection, and with it the rest of the body.
      for await (const chunk of response as AsyncIterable<Buffer>) {
        length += chunk.byteLength;
        chunks.push(chunk);
        if (length > limit) return tooBig();
      }
      const text = Buffer.concat(chunks).toString('utf8');
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (hasTooManyMarks(text)) return tooBig();
      reply = JSON.parse(text);
    } catch {
      // Neither error is passed on: both can quote the reply.
      return failed;
    }
    if (!isObject(reply)) return failed;
    if (status === 200 && reply.ok === true) return { ok: true, result: reply.result };
    const { parameters } = reply;
    const after = isObject(parameters) ? parameters.retry_after : undefined;
    if (status !== 429 || !isCount(after)) return failed;
    return { ...failed, retryAfterMs: Math.min(after * 1000, MAX_RETRY_AFTER_MS) };
  }
}
