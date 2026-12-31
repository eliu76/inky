// The tab "Mail" (R75). Text only: what others wrote stands between « and », on a line that begins
// with Inky's own word, with anything unseen spelled out.

import { formatRfc3339, localDate } from '../../../time.ts';
import type { OpenParts } from '../../block.ts';
import { address, shortened } from '../../message.ts';
import { Unusable } from '../../saved.ts';
import { loadSettings, type Settings } from '../../settings.ts';
import { WHY } from './add.ts';
import { CHANGED, consented, NO_POLICY, NOT_CONNECTED, permittedNow } from './consent.ts';
import {
  DAILY_LIMIT,
  sentToday,
  type MailState,
  type MailStore,
  type Suggestion,
} from './store.ts';
import { current } from './suggestions.ts';
import { amountOf, draftOf, isDue, kindName } from './title.ts';

export const INTRO =
  'Found by an AI model in mail from other people. It can be wrong, and senders can be faked.';
export const UNREADABLE = [
  INTRO,
  'Inky cannot read its mail records, so it reads and sends no mail.',
];
/** For a file that will stay as it is. */
export const REPAIR =
  'To repair this, take the "mail" line out of settings.yaml and restart Inky, then put it back and restart. No mail then goes to the AI service for 24 hours.';
const WAITING = 'Inky waits for your yes before it reads any mail. Send "mail" to its own bot.';
/** More would be a page without end; the soonest come first. */
const MAX_SHOWN = 100;
const MAX_NAME = 80;
const MAX_ADDRESS = 120;
const MAX_TEXT = 200;

const PROBLEMS = new Map<string, string>([
  ['unreachable', 'The mailbox could not be reached.'],
  ['auth_expired', 'The access to the mailbox has ended. Sign Inky in to its mailbox again.'],
  ['wrong_mailbox', 'The sign-in opened the wrong mailbox, so nothing is read.'],
  ['refused', "Google's mail server turned a reading down."],
  ['too_large', 'The mailbox sent more than Inky reads.'],
  ['needs_approval', 'Google wants its own confirmation, which Inky never gives.'],
  ['bad_reply', 'A reply of the mailbox could not be used.'],
]);

const READER_FAILED = 'The AI service could not be reached, or did not take the key.';

const many = (count: number, one = 'mail', more = 'mails') =>
  `${count} ${count === 1 ? one : more}`;

const day = (date: string) =>
  new Date(`${date}T00:00:00Z`)
    .toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    })
    .replace(',', '');

function heading(one: Suggestion): string {
  const { number, date, start, otherZone } = one;
  let when = 'date unclear';
  if (date !== null) when = `${isDue(one) ? 'due ' : ''}${day(date)}`;
  return [
    `No. ${number}   ${kindName(one)}`,
    ...amountOf(one),
    when,
    ...(start === null ? [] : [`${start}${otherZone ? ' (another time zone)' : ''}`]),
  ].join(', ');
}

function entry(one: Suggestion, now: Date, timeZone: string): string[] {
  const draft = draftOf(one, one.fromName, now, timeZone);
  return [
    heading(one),
    `Sender: ${shortened(one.fromName, MAX_NAME)} ${address(one.from.slice(0, MAX_ADDRESS))}`,
    `Mail: ${shortened(one.subject, MAX_TEXT)}`,
    `From the words: ${shortened(one.words, MAX_TEXT)}${one.workedOut ? '  day worked out, please check' : ''}`,
    ...('why' in draft ? [`Cannot be added: ${WHY.get(draft.why)}.`] : []),
  ];
}

/** How far reading has come: the second line. */
function readSoFar(state: MailState, sending: string | undefined, now: Date, timeZone: string) {
  const states = Object.entries(state.mails);
  const count = (wanted: string) =>
    states.filter(([id, is]) => is === wanted && id !== sending).length;
  const readAt = state.last?.readAt;
  let read = 'Not read yet.';
  if (readAt !== undefined) {
    const at = formatRfc3339(new Date(readAt), timeZone);
    const date = at.startsWith(localDate(now, timeZone)) ? '' : `${at.slice(0, 10)} `;
    read = `Read at ${date}${at.slice(11, 16)}.`;
  }
  const done = count('done');
  const held = count('held');
  // A "sending" that no round waits for was cut off.
  const lost = count('lost') + count('sending');
  const left = held > 0 ? `, ${held} left out because it may hold a sign-in code` : '';
  return {
    line: `${read} ${many(done)} looked through${left}.`,
    done,
    held,
    lost,
  };
}

function tabLines(
  state: MailState,
  {
    stopped,
    sending,
    now,
    timeZone,
  }: { stopped: boolean; sending?: string; now: Date; timeZone: string },
): string[] {
  const { line, done, held, lost } = readSoFar(state, sending, now, timeZone);
  const lines = [INTRO, line];
  if (stopped) return [...lines, 'Inky is stopped, so no mail is read. Send "start" first.'];

  const { last, readerFailed } = state;
  const waiting = last?.waiting ?? 0;
  const large = Object.values(state.threads).filter((sign) => sign.startsWith('large:')).length;
  if (last?.problem) lines.push(PROBLEMS.get(last.problem)!);
  if (readerFailed) lines.push(READER_FAILED);
  if (waiting > 0) {
    const limited = sentToday(state, now.getTime()) >= DAILY_LIMIT;
    const why = limited
      ? `: the limit of ${DAILY_LIMIT} mails in 24 hours is reached`
      : ' to be looked through';
    lines.push(`${many(waiting)} ${waiting === 1 ? 'waits' : 'wait'}${why}.`);
  }
  if (lost > 0) {
    lines.push(`${many(lost)} could not be looked through, and will not be sent again.`);
  }
  if (large > 0) lines.push(`${many(large, 'conversation', 'conversations')} too large to read.`);
  if (last?.more) lines.push('There is too much mail: the older mail is not looked at.');

  const all = current(state.suggestions, now, timeZone).sort(
    (a, b) =>
      (a.date ?? '9999').localeCompare(b.date ?? '9999') ||
      (a.start ?? '').localeCompare(b.start ?? '') ||
      a.number - b.number,
  );
  if (all.length === 0) {
    const failed = last?.problem !== undefined || readerFailed;
    const nothing = !failed && waiting + lost + large === 0 && last?.readAt !== undefined;
    if (nothing && done + held === 0) lines.push('There is no new mail.');
    else if (done > 0) lines.push('There is nothing to add from the mail looked through.');
    return lines;
  }
  for (const one of all.slice(0, MAX_SHOWN)) lines.push(...entry(one, now, timeZone));
  if (all.length > MAX_SHOWN) lines.push(`${all.length - MAX_SHOWN} more are not shown.`);
  lines.push('To add one, send "add" and its number to Inky\'s own bot.');
  return lines;
}

/** The whole tab, or only why there is nothing in it. */
export function tab(
  { config, clock }: OpenParts,
  record: MailStore | undefined,
  sending: string | undefined,
  stopped: boolean,
  moved: (settings: Settings) => boolean,
): string[] {
  const loaded = config && loadSettings(config.settingsPath);
  const settings = loaded?.ok ? loaded.settings : undefined;
  const named = settings?.mail;
  if (!record || !named) return [INTRO, NOT_CONNECTED];
  if (moved(settings)) return [INTRO, CHANGED];
  let state;
  try {
    state = record.load();
  } catch (error) {
    return error instanceof Unusable ? [...UNREADABLE, REPAIR] : UNREADABLE;
  }
  // Before anything that says to send "mail", which the policy would refuse.
  const allowed = permittedNow(config!);
  if (state.damaged) {
    return [...UNREADABLE, allowed ? 'Send "mail" to Inky\'s own bot to agree again.' : NO_POLICY];
  }
  if (!allowed) return [INTRO, NO_POLICY];
  if (!consented(record, named.address)) return [INTRO, WAITING];
  const { timezone: timeZone } = settings;
  return tabLines(state, { stopped, sending, now: clock.now(), timeZone });
}
