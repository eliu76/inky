// The "recent actions" of the web page, from the end of the action log (plan section 14.3). Nothing
// of the log is copied into a row but the time: every word is the gate's or a block's, and "Done"
// appears only for a success the log holds (R37.1).

import { fstatSync, readSync } from 'node:fs';
import { READ, withFile } from '../files.ts';
import { localDate, toLocal } from '../time.ts';
import type { Outcome, Row, View } from '../web/types.ts';
import { located } from './log.ts';

/** How much of the end of the log is looked at. */
const TAIL = 1024 * 1024;
const SHOWN = 20;

/** What the blocks that are on say of their entries. */
export type LogWords = Readonly<{
  /** By action or operation. A read that succeeds is not listed. */
  names: ReadonlyMap<string, { words: string; read?: true }>;
  /** By log rule. */
  reasons: ReadonlyMap<string, string>;
  /** What the blocks change. */
  noun: string;
  /** The action of the daily message. */
  daily?: string;
  /** The action of the messages sent at their own times. */
  sent?: string;
  /** The action of the messages about what is read first. */
  watched?: string;
}>;

type Entry = {
  ms: number;
  actionId: string;
  action: string;
  decision: string;
  rule: string;
  result?: string;
  /** The user was asked about this action. */
  asked?: true;
};
/** `label` and `note` where they are not the outcome's and the reason's. */
type Told = { outcome: Outcome; what: string; label?: string; note?: string; why?: string };

const LABELS = new Map<Outcome, string>([
  ['done', 'Done'],
  ['waiting', 'Waiting for your answer'],
  ['refused', 'Refused'],
  ['failed', 'Failed'],
  ['unknown', 'Result unknown'],
  ['no_result', 'No result recorded'],
  ['declined', 'Declined'],
  ['expired', 'Expired'],
  ['closed', 'Not answered, no longer open'],
  ['not_understood', 'Entry not understood'],
  ['stop', 'Stopped'],
  ['start', 'Start received'],
]);

const OWN = new Map<string, { words: string; read?: true }>([
  ['get_policy', { words: 'Look at the policy', read: true }],
  ['undo', { words: 'Undo' }],
  ['refused_message', { words: 'A message from the assistant' }],
]);
/** Entries about the chats and the tool limit, which are not actions. */
const UNLISTED = new Set(['chat_ignored', 'chat_message', 'answer', 'tool_limit']);
/** Rules of a request for an operation that the gate does not offer. */
const NOT_OFFERED = /^(unknown_action$|block_off$|block_incomplete:)/;

const NO_POLICY = 'The policy does not allow this.';
const NO_QUESTION = 'The question could not be delivered.';
/** By rule, by the reason of a result, or by the start of either up to "." or ":". */
const REASONS = new Map([
  ['unknown_action', ''],
  ['block_off', 'Its ability is switched off.'],
  ['block_incomplete:', 'Its ability is incomplete.'],
  ['invalid_request', 'The request was not valid.'],
  ['policy', NO_POLICY],
  ['not_listed', NO_POLICY],
  ['policy_invalid', 'The policy file is missing or invalid.'],
  ['policy_invalid:', 'The policy file is missing or invalid.'],
  ['settings_invalid', 'The settings file is missing or invalid.'],
  ['settings_invalid:', 'The settings file is missing or invalid.'],
  ['limits.', 'The limit on changes without a code was reached.'],
  ['tool_limit_unconfirmed', "The assistant's tool limit was not confirmed."],
  ['tool_limit:', "The assistant's tool limit was not confirmed."],
  ['stopped', 'Inky was stopped.'],
  ['shutting_down', 'Inky was shutting down.'],
  ['closing', 'Inky was shutting down.'],
  ['log_unavailable', 'The log could not be written.'],
  ['internal_error', 'Something went wrong inside Inky.'],
  ['too_many_open', 'Too many questions were waiting.'],
  ['no_chat', 'No chat is connected.'],
  ['chat_unavailable', NO_QUESTION],
  ['message_not_written', NO_QUESTION],
  ['message_too_long', 'The question was too long for the chat.'],
  ['not_saved', 'It could not be saved.'],
  ['state_folder', 'The folder with the stop state is missing or was replaced.'],
  ['state_unreadable', 'The stop state could not be read.'],
  ['unreachable', 'The service could not be reached.'],
  ['auth_expired', 'The sign-in to the service has expired.'],
  ['turned_down', 'The service turned it down.'],
  ['try_again', 'The service asked to try again later.'],
  ['too_large', 'There was too much to read.'],
  ['not_found', 'It was not found.'],
  ['conflict', 'It had been changed meanwhile.'],
  ['duplicate', 'It was there already.'],
  ['needs_approval', 'Google wants its own confirmation for this.'],
  ['not_connected', 'Nothing is connected.'],
  ['late', 'It was too late to send it.'],
  ['quiet_hours', 'It was in the quiet hours.'],
  ['summary_off', 'It was switched off.'],
  ['date_not_saved', 'Its date could not be saved.'],
  ['date_unreadable', 'The saved dates could not be read.'],
  ['date_ahead', 'A later date was already saved.'],
]);

function reason({ action }: Entry, why: string, reasons: LogWords['reasons']): string {
  const key = why.replace(/^page:/, '');
  if (key === action || key.startsWith(`${action}.`)) return NO_POLICY;
  const start = /^\w+[.:]/.exec(key)?.[0] ?? '';
  return REASONS.get(key) ?? REASONS.get(start) ?? reasons.get(key) ?? '';
}

const notUnderstood: Told = { outcome: 'not_understood', what: 'Log entry' };

/** What the last entry about an action says of it. Nothing if it is not listed. */
function told(entry: Entry, words: LogWords, waiting: ReadonlySet<string>): Told | undefined {
  const { actionId, action, decision, rule, result, asked } = entry;
  // Before any look at the name, which the assistant wrote.
  if (decision === 'refuse' && NOT_OFFERED.test(rule)) {
    return { outcome: 'refused', what: 'An operation Inky does not have', why: rule };
  }
  if (UNLISTED.has(action)) return undefined;
  if (decision === 'stop') return { outcome: 'stop', what: 'Stop' };
  if (decision === 'start') return { outcome: 'start', what: 'Start' };
  if (action === 'start' && decision === 'refuse') {
    return { outcome: 'refused', what: 'Start', why: rule };
  }
  const name = OWN.get(action) ?? words.names.get(action);
  if (!name) return notUnderstood;
  const what = name.words;
  // What the user answered is listed, also where the action is named like a read.
  const unlisted = name.read && !asked;
  const is = (outcome: Outcome, why?: string): Told => ({ outcome, what, why });
  const daily = [words.daily, words.sent, words.watched].includes(action);
  const unknown = () => ({ ...is('unknown'), note: `Check ${daily ? 'your chat' : words.noun}.` });
  switch (decision) {
    case 'result':
      if (daily) {
        if (result === 'sent') return is('done');
        if (result === 'not_sent') return { ...is('refused'), label: 'Not sent' };
        if (result !== 'unknown') return notUnderstood;
        return unknown();
      }
      if (rule === 'ok') return unlisted ? undefined : is('done');
      if (rule === 'failed' && result === 'unknown_result') return unknown();
      if (rule === 'failed') return is('failed', result);
      return rule === 'refused' || rule === 'needs_input' ? is('refused', result) : notUnderstood;
    case 'allow':
      return unlisted ? undefined : is('no_result');
    case 'approved':
      return is('no_result');
    case 'ask':
      return is(waiting.has(actionId) ? 'waiting' : 'closed');
    case 'declined':
    case 'expired':
      return is(decision);
    case 'refuse':
      return { ...is('refused', rule), ...(daily ? { label: 'Not sent' } : {}) };
    default:
      return notUnderstood;
  }
}

/** A line that is not a whole entry gives nothing. */
function parse(line: string): Entry | undefined {
  try {
    const { time, actionId, action, decision, rule, result } = JSON.parse(line);
    const texts = [time, actionId, action, decision, rule, result ?? ''];
    const ms = Date.parse(time);
    if (Number.isNaN(ms) || !texts.every((text) => typeof text === 'string')) return undefined;
    return { ms, actionId, action, decision, rule, result };
  } catch {
    return undefined;
  }
}

/** An entry that says nothing new: it follows one that tells how the action ended or stands. */
const follows = ({ decision, rule }: Entry) =>
  (decision === 'result' && rule === 'pending_approval') ||
  (decision === 'refuse' && (rule === 'not_open' || rule === 'not_delivered'));

/** The deciding entry of each action in these lines, in the order of those entries. */
function read(lines: string[]) {
  const last = new Map<string, Entry>();
  let damaged = 0;
  for (const line of lines) {
    const entry = parse(line);
    if (!entry) damaged++;
    else if (!follows(entry)) {
      const before = last.get(entry.actionId);
      if (before?.decision === 'ask' || before?.asked) entry.asked = true;
      last.delete(entry.actionId);
      last.set(entry.actionId, entry);
    }
  }
  return { entries: [...last.values()], damaged };
}

type Tail = ReturnType<typeof read> & { cut: boolean; of: string };

/** The end of the log, read again only when the file has changed. */
function tail(path: string, before?: Tail): Tail {
  return withFile(located(path), READ, (fd) => {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error('the log is not a regular file');
    const of = `${stats.ino} ${stats.size} ${stats.mtimeMs}`;
    if (before?.of === of) return before;
    // One byte more, which tells whether the first line is whole.
    const from = Math.max(0, stats.size - TAIL - 1);
    const bytes = Buffer.alloc(stats.size - from);
    const text = bytes.toString('utf8', 0, readSync(fd, bytes, 0, bytes.length, from));
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    if (from > 0) lines.shift();
    return { ...read(lines), cut: from > 0, of };
  });
}

/** The newest rows, oldest first. Equal refusals or failures in a row are one (R36.5). */
function rows(
  entries: Entry[],
  words: LogWords,
  now: Date,
  timeZone: string,
  waiting: ReadonlySet<string>,
): Row[] {
  const today = localDate(now, timeZone);
  const newest: Row[] = [];
  for (const entry of entries.toReversed()) {
    const said = told(entry, words, waiting);
    if (!said) continue;
    const { outcome, what, why } = said;
    const label = said.label ?? LABELS.get(outcome)!;
    let note = said.note ?? (why === undefined ? '' : reason(entry, why, words.reasons));
    if (note === '' && outcome === 'refused' && why !== 'unknown_action') note = 'Inky refused it.';
    const next = newest.at(-1);
    const same = next?.what === what && next.label === label && next.note === note;
    if (same && (outcome === 'refused' || outcome === 'failed')) {
      next.count++;
      continue;
    }
    if (newest.length === SHOWN) break;
    const { ms } = entry;
    const when = new Date(ms);
    const { hour, minute } = toLocal(when, timeZone);
    const time = [hour, minute].map((part) => String(part).padStart(2, '0')).join(':');
    const date = localDate(when, timeZone);
    const earlier = date === today ? {} : { date };
    newest.push({ ms, time, ...earlier, outcome, label, what, note, count: 1 });
  }
  return newest.reverse();
}

/** `waiting` has the actions whose questions the gate has open. It never throws. */
export function recentActions(path: string) {
  let kept: Tail | undefined;
  return (
    words: LogWords,
    now: Date,
    timeZone: string,
    waiting: ReadonlySet<string>,
  ): View['actions'] => {
    try {
      try {
        kept = tail(path, kept);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        kept = undefined;
      }
      const { entries = [], damaged = 0, cut = false } = kept ?? {};
      const listed = rows(entries, words, now, timeZone, waiting);
      return {
        ok: true,
        value: { rows: listed, older: cut && listed.length < SHOWN, damaged },
      };
    } catch {
      return { ok: false, say: 'I could not read the log.' };
    }
  };
}
