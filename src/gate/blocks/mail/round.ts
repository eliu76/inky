// One round of reading: the new mail of the inbox, and each mail at most once to the reader
// (R71.4, R73). Whether it is being sent is saved before the call, and after every reply the yes,
// the mailbox, the policy and "stop" are looked at again. Nothing of a mail is logged.

import { createHash } from 'node:crypto';
import {
  MailError,
  SENT_LENGTH,
  type Listed,
  type Mail,
  type MailService,
} from '../../../mail/types.ts';
import { DAY_MS, localDate } from '../../../time.ts';
import type { BlockContext, OpenParts } from '../../block.ts';
import { StoppedError, type Operation } from '../../calendar-guard.ts';
import { loadSettings } from '../../settings.ts';
import { changed, consented, permittedNow, READ, SEND } from './consent.ts';
import { checkFindings } from './findings.ts';
import { isHeld } from './held.ts';
import {
  DAILY_LIMIT,
  keep,
  sentToday,
  tablesOf,
  type MailState,
  type MailStore,
  type Tables,
} from './store.ts';
import { current, suggest } from './suggestions.ts';

const EVERY_MS = 15 * 60_000;
const WINDOW_MS = 14 * DAY_MS;
const MAX_PAGES = 4;
/** So many conversations in a row without an answer, and the mailbox is taken to be gone. */
const MAX_UNANSWERED = 3;

type Context = BlockContext<never, never>;
type Problem = NonNullable<MailState['last']>['problem'];
type Candidate = Mail & { key: string };

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
/** Lets "stop" and everything else that waits have its turn. */
const turn = () => new Promise((resolve) => setImmediate(resolve));

/** A request within the operation, whose reply is thrown away after "stop". */
async function request<T>(operation: Operation, work: () => Promise<T>): Promise<T> {
  operation.assertLive();
  const reply = await operation.run(work);
  operation.assertLive();
  return reply;
}

/** True if the request certainly did not leave. */
const unsent = (error: unknown) =>
  error instanceof StoppedError || (error instanceof MailError && !error.sent);

export class Rounds {
  #parts: OpenParts;
  #record: MailStore;
  #service: MailService;
  /** The mailbox of the connection, as it was made. */
  #address: string;
  /** On the monotonic clock. */
  #began = -Infinity;
  /** The mail whose answer is awaited. */
  sending?: string;

  constructor(parts: OpenParts, record: MailStore, service: MailService) {
    this.#parts = parts;
    this.#record = record;
    this.#service = service;
    this.#address = service.address;
  }

  /** While the page is open: if it was just opened, or the last round is long enough ago. */
  async look(opened: boolean, context: Context): Promise<void> {
    const { clock } = context;
    if (!opened && clock.monotonicMs() - this.#began < EVERY_MS) return;
    const yes = this.#record.load().yes;
    if (!yes) return;
    // The same yes, to the mailbox that the settings still name, under a policy that still permits.
    const stands = () => {
      const config = this.#parts.config!;
      if (!permittedNow(config)) return;
      const loaded = loadSettings(config.settingsPath);
      const address = loaded.ok ? loaded.settings.mail?.address : undefined;
      if (!loaded.ok || address === undefined) return;
      if (changed(loaded.settings, this.#address)) return;
      if (!consented(this.#record, address)) return;
      const state = this.#record.load();
      if (state.yes?.at !== yes.at) return;
      return { state, tables: tablesOf(state), timeZone: loaded.settings.timezone };
    };
    if (!stands()) return;
    this.#began = clock.monotonicMs();
    if (!context.log({ action: READ, decision: 'allow', rule: READ })) return;

    const operation = this.#parts.guard.operation();
    const result = (action: string, outcome: string) => {
      const rule = outcome === 'ok' ? 'ok' : 'failed';
      context.log({ action, decision: 'result', rule, result: outcome });
    };
    const round = { context, operation, stands, since: yes.at, result };
    const found = await this.#read(round);
    if (found) await this.#send(round, found);
  }

  /** Changes the record, unless the yes, the mailbox or the policy are no longer the same. */
  #update(stands: Round['stands'], change: Change): boolean {
    const now = stands();
    if (!now) return false;
    change(now.tables, now.state);
    keep(now.state, now.tables);
    this.#record.save(now.state);
    return true;
  }

  /** What became of a call: kept as long as the yes is, whatever else changed meanwhile. */
  #mark(since: number, change: Change): void {
    const state = this.#record.load();
    if (state.yes?.at !== since) return;
    const tables = tablesOf(state);
    change(tables, state);
    keep(state, tables);
    this.#record.save(state);
  }

  /** The conversations of the inbox, and whether there are more. Nothing if the round ends here. */
  async #list(operation: Operation, stands: Round['stands'], from: string) {
    const threads: Listed[] = [];
    let page: string | undefined;
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      if (!stands()) return;
      const listed = await request(operation, () => this.#service.box.list(from, page));
      threads.push(...listed.threads);
      page = listed.next;
      if (page === undefined) break;
    }
    return { threads, more: page !== undefined };
  }

  /**
   * Lists the inbox and reads what is new. Nothing if the round ends here. Only the newest mails
   * that may still go today are held on to.
   */
  async #read({ context, operation, stands, since, result }: Round) {
    const { box } = this.#service;
    const { clock } = context;
    const oldest = () => Math.max(since, clock.now().getTime() - WINDOW_MS);
    try {
      // A day earlier, so that no time zone of the service leaves a mail out. The filter is exact.
      const from = new Date(oldest() - DAY_MS).toISOString().slice(0, 10).replaceAll('-', '/');
      const listed = await this.#list(operation, stands, from);
      if (!listed) return;
      const { threads, more } = listed;

      /** By hash of its conversation: what was listed, and the mails of it that are to go. */
      const seen = new Map<string, { sign: string; mails: string[] }>();
      const waiting = new Set<string>();
      let newest: Candidate[] = [];
      let problem: Problem;
      let unanswered = 0;
      for (const thread of threads) {
        await turn();
        const now = stands();
        if (!now) return;
        const key = hash(thread.threadId);
        const sign = hash(JSON.stringify([thread.count, thread.ids]));
        const known = now.tables.threads.get(key);
        if (known === sign || known === `large:${sign}`) continue;
        let mails: Mail[];
        try {
          mails = await request(operation, () => box.read(thread.threadId));
          unanswered = 0;
        } catch (error) {
          if (!(error instanceof MailError)) throw error;
          const { kind, sent } = error;
          // Of this conversation only: the others are still read.
          if (kind === 'too_large') {
            this.#update(stands, ({ threads }) => void threads.set(key, `large:${sign}`));
          } else if (kind === 'bad_reply' || kind === 'refused') problem = kind;
          else if (kind === 'unreachable' && sent && ++unanswered < MAX_UNANSWERED) problem = kind;
          else throw error;
          continue;
        }
        const mine: string[] = [];
        const held: Candidate[] = [];
        for (const mail of mails) {
          const id = hash(mail.id);
          if (mail.at <= since || mail.at < oldest() || mail.at <= (now.state.floor ?? 0)) continue;
          if (now.tables.mails.has(id) || waiting.has(id)) continue;
          const { subject, text } = mail;
          const one = { ...mail, key: id };
          if (isHeld(subject, text)) held.push(one);
          else {
            mine.push(id);
            waiting.add(id);
            newest.push({
              ...one,
              subject: subject.slice(0, SENT_LENGTH),
              text: text.slice(0, SENT_LENGTH),
            });
          }
        }
        if (held.length > 0) {
          this.#update(stands, ({ mails, arrived }) => {
            for (const { key: id, at } of held) {
              mails.set(id, 'held');
              arrived.set(id, at);
            }
          });
        }
        newest = newest.sort((a, b) => b.at - a.at).slice(0, DAILY_LIMIT);
        seen.set(key, { sign, mails: mine });
      }

      const saved = this.#update(stands, (tables, state) => {
        const now = clock.now();
        forgetOld(tables, state, now.getTime() - WINDOW_MS);
        // Only after a whole listing is it known which conversations are gone.
        if (!more) {
          const still = new Set(threads.map(({ threadId }) => hash(threadId)));
          for (const key of tables.threads.keys()) {
            if (!still.has(key)) tables.threads.delete(key);
          }
        }
        state.suggestions = current(state.suggestions, now, context.settings.timezone);
        state.last = {
          readAt: now.getTime(),
          waiting: waiting.size,
          more,
          ...(problem ? { problem } : {}),
        };
      });
      if (!saved) return;
      result(READ, problem ?? 'ok');
      return { newest, waiting, seen };
    } catch (error) {
      if (!operation.live) return void result(READ, 'stopped');
      const problem = error instanceof MailError ? error.kind : 'bad_reply';
      this.#update(stands, (_, state) => {
        state.last = { ...state.last, waiting: state.last?.waiting ?? 0, more: false, problem };
      });
      result(READ, problem);
    }
  }

  async #send(
    { context, operation, stands, since, result }: Round,
    { newest, waiting, seen }: Found,
  ): Promise<void> {
    const { reader } = this.#service;
    const { clock } = context;
    let problem: Problem;
    for (const mail of newest) {
      await turn();
      const now = stands();
      if (!now || !operation.live) break;
      const time = clock.now().getTime();
      if (sentToday(now.state, time) >= DAILY_LIMIT) break;
      // Never earlier than the latest one: a clock set back and forward again frees no place.
      const sentAt = Math.max(time, ...now.state.sentAt);
      if (!context.log({ action: SEND, decision: 'allow', rule: SEND })) break;
      // Saved before the call: after a restart it counts as sent.
      const claimed = this.#update(stands, ({ mails, arrived }, state) => {
        state.sentAt = [...state.sentAt, sentAt].slice(-DAILY_LIMIT);
        mails.set(mail.key, 'sending');
        arrived.set(mail.key, mail.at);
      });
      if (!claimed) break;
      const { subject, text, at } = mail;
      const { timeZone } = now;
      let answer: unknown;
      this.sending = mail.key;
      try {
        const arrived = localDate(new Date(at), timeZone);
        answer = await operation.run(() => reader.read({ subject, text, arrived, timeZone }));
      } catch (error) {
        this.#mark(since, ({ mails, arrived }, state) => {
          if (!unsent(error)) return void mails.set(mail.key, 'lost');
          mails.delete(mail.key);
          arrived.delete(mail.key);
          state.sentAt.splice(state.sentAt.lastIndexOf(sentAt), 1);
        });
        if (operation.live) problem = 'reader';
        const kind = error instanceof MailError ? error.kind : 'internal_error';
        result(SEND, operation.live ? kind : 'stopped');
        break;
      } finally {
        this.sending = undefined;
      }
      // An answer under way when "stop" came, or the yes or the mailbox changed, is thrown away.
      const kept = operation.live && stands() !== undefined;
      const findings = kept
        ? checkFindings(answer, { subject, text }, clock.now(), timeZone)
        : undefined;
      this.#mark(since, ({ mails }, state) => {
        mails.set(mail.key, findings ? 'done' : 'lost');
        if (findings) suggest(state, findings, mail, clock.now());
      });
      result(SEND, !operation.live ? 'stopped' : findings ? 'ok' : 'unusable_answer');
      if (!kept) break;
    }

    this.#update(stands, ({ mails, threads }, state) => {
      for (const [key, { sign, mails: ids }] of seen) {
        // A conversation with a mail that waits is read again.
        if (ids.every((id) => mails.has(id))) threads.set(key, sign);
      }
      if (!state.last) return;
      state.last.waiting = [...waiting].filter((id) => !mails.has(id)).length;
      if (problem) state.last.problem = problem;
    });
  }
}

/** Mails too old to be listed again. A clock set back must not bring one back, hence `floor`. */
function forgetOld({ mails, arrived }: Tables, state: MailState, before: number): void {
  for (const [id, at] of arrived) {
    if (at >= before) continue;
    mails.delete(id);
    arrived.delete(id);
    state.floor = Math.max(state.floor ?? 0, at);
  }
}

type Change = (tables: Tables, state: MailState) => void;

type Round = {
  context: Context;
  operation: Operation;
  stands(): { state: MailState; tables: Tables; timeZone: string } | undefined;
  /** When the yes was given: only mail after it is read. */
  since: number;
  result(action: string, outcome: string): void;
};

type Found = {
  newest: Candidate[];
  waiting: Set<string>;
  seen: Map<string, { sign: string; mails: string[] }>;
};
