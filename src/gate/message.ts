// The frame of an approval question (R3.2, R4.6), and outside text in a message of the gate. Pure.
// Every value that someone else could have written is on one line that starts with a gate label,
// between « and », with anything unseen made visible. So such a value cannot start a line, end
// early or pass for the gate's own words. What a question says of its action is its block's.

import { isDate } from '../time.ts';
import type { Approval, FrozenProposal } from './approvals.ts';
import type { Limited } from './limit.ts';

/** Telegram's limit for one message (unverified). A longer question is refused, never cut. */
export const MAX_MESSAGE_LENGTH = 4096;

/** What a block is told of an asked action beside its proposal. All but `limited` is its own. */
export type Context = {
  /** Set when the policy allows the change, and the limit is why the user is asked (R1A.2). */
  limited?: Limited;
  noUndo?: boolean; // Set by the gate for a block that brings no undo.
  [detail: string]: unknown;
};

/** What a block says of its own actions. In gate words, apart from what `shown` returns. */
export type Words = {
  /**
   * Every detail that will be sent, one line each, in at most `room` characters if it can be done
   * by leaving out what others wrote. Nothing if it cannot fit a message at all.
   */
  details(
    proposal: FrozenProposal,
    context: Context,
    timeZone: string,
    room: number,
  ): string[] | undefined;
  /** Set if the user is asked a second time: why, without a full stop (R3.4). */
  askedAgain(context: Context): string | undefined;
  /** One line, for the list of open questions. */
  summary(proposal: FrozenProposal, context: Context, timeZone: string): string;
  /** For a question that did not fit. */
  tooLong(action: string): string;
  /** Set if the message is the details and the line that says how to reply, and nothing else. */
  alone?(action: string): boolean;
};

/** Why a change is asked although the policy allows it. In gate words only, without a full stop. */
export function limitReason({ why, limit }: Limited): string {
  const the = `the limit of ${limit} ${limit === 1 ? 'change' : 'changes'} in 60 minutes without a code`;
  const cannot = `so it cannot check ${the}`;
  if (why === 'reached') return `${the} was reached`;
  if (why === 'count_unknown') {
    return `Inky's saved count of changes is missing, damaged or cannot be read, ${cannot}`;
  }
  if (why === 'clock_behind') {
    return `the computer's clock reads earlier than it did at an earlier count, ${cannot}`;
  }
  return `Inky could not save its count of changes, ${cannot}`;
}

/** What the owner can do, if the count is in doubt. */
const LIMIT_REMEDY: Record<Limited['why'], string> = {
  reached: '',
  count_unknown: ' Inky starts a new count once it has run for 60 minutes from noticing this.',
  clock_behind:
    ' Check the clock. Inky counts again once it is right, or once Inky has run for 60 minutes from noticing this.',
  not_saved: ' Check the disk.',
};

/** Stands for a question that cannot fit: longer than a message, so that it is never sent. */
const TOO_LONG = '-'.repeat(MAX_MESSAGE_LENGTH + 1);

/** Of an outside title where several are listed. */
const MAX_SHORT = 100;

// Controls, direction marks and other invisible or blank characters (some are blank without
// Unicode saying so), the marks that enclose a value and those that look like them, the
// backslash, and combining marks piled high enough to cover another line.
const UNSEEN =
  /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\uFFFC\u{13441}\u{13442}\u{16FE4}\u{1D159}\\«»‹›《》〈〉≪≫⋘⋙⟨⟩⟪⟫⧼⧽⪡⪢❬❭❮❯❰❱\u2329\u232A]|(?! )\p{Zs}|(?<=\p{M}{2})\p{M}/gu;

/** A backslash that was typed is doubled, so that it never reads as one of these escapes. */
const escaped = (character: string) =>
  character === '\\'
    ? '\\\\'
    : `\\u{${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}}`;

/** Outside text as it may appear in a message of the gate. */
export function shown(value: string): string {
  // Padding could push what follows onto a line of its own on a narrow screen.
  const spaced = value.replace(/^ +| +$| {2,}/g, (run) =>
    run.length === 1 ? '[1 space]' : `[${run.length} spaces]`,
  );
  return `«${spaced.replace(UNSEEN, escaped)}»`;
}

// What a chat may show as something to tap: addresses, names, tags, commands and numbers (R53.2).
const TAPPABLE = new RegExp(
  [
    ':\\/\\/',
    'www\\.',
    '(mailto|tel|tg|sms):',
    '@',
    // After anything but a word, so also after a bracket or a quote.
    '(?<![\\p{L}\\p{N}]\\p{M}*)[#\\/$]\\p{L}',
    // Anything can end a name before its dot, also a sign such as an emoji.
    // The marks of the first letter after it, as in "भा", do not part it from the second.
    '[^\\s.。．｡][.。．｡]\\p{L}\\p{M}*\\p{L}',
    '\\d{1,3}(\\.\\d{1,3}){3}',
  ].join('|'),
  'iu',
);

/** Seven or more digits, each whole, with any dash or slash between them. */
const LONG_NUMBERS = /\d(?:[\s().\p{Pd}\u2212\/\u2044\u2215\uFF0F]?\d){6,}/gu;

/** Day and month, in either order, then the year, or year, month and day. One sign, twice. */
const YEAR_LAST = /^(\d\d?)([/.-])(\d\d?)\2(20\d\d)$/;
const YEAR_FIRST = /^(20\d\d)([/.-])(\d\d?)\2(\d\d?)$/;

const exists = (year: string, month: string, day: string) =>
  isDate(`${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`);

function isFullDate(number: string): boolean {
  const last = YEAR_LAST.exec(number);
  if (last) {
    const [, first, , second, year] = last;
    return exists(year!, second!, first!) || exists(year!, first!, second!);
  }
  const [, year, , month, day] = YEAR_FIRST.exec(number) ?? [];
  return year !== undefined && exists(year, month!, day!);
}

function holdsTappable(text: string, allowed: (number: string) => boolean): boolean {
  // Also composed: an accent typed after its letter would otherwise end a name before its dot.
  return [text, text.normalize()].some(
    (one) => TAPPABLE.test(one) || (one.match(LONG_NUMBERS) ?? []).some((n) => !allowed(n)),
  );
}

export const tappable = (text: string): boolean => holdsTappable(text, () => false);

/** As `tappable`, but a long number may be a full date: for the user's own reminders (R53.2). */
export const tappableInReminder = (text: string): boolean => holdsTappable(text, isFullDate);

/** As `shown`, cut so that it takes at most `max` characters, and said to be cut. */
export function shortened(value: string, max: number = MAX_SHORT): string {
  if (value.length <= max && shown(value).length <= max) return shown(value);
  const characters = [...value.slice(0, 2 * max)];
  while (shown(characters.join('')).length > max) characters.pop();
  return `${shown(characters.join(''))} (shortened)`;
}

/** Everything but printable ASCII is spelled out, so that a look-alike letter stands out. */
export const address = (value: string) => `«${value.replace(/[^\x21-\x7e]|[«»\\]/gu, escaped)}»`;

export function writeQuestion(
  words: Words,
  approval: Pick<Approval, 'code' | 'proposal'>,
  context: Context,
  userTimeZone: string,
): string {
  const { code, proposal } = approval;
  if (words.alone?.(proposal.action)) {
    const reply = `Reply "yes ${code}" or "no ${code}" within 15 minutes.`;
    const room = MAX_MESSAGE_LENGTH - reply.length - 1;
    const details = words.details(proposal, context, userTimeZone, room);
    return details ? [...details, reply].join('\n') : TOO_LONG;
  }
  const again = words.askedAgain(context);
  const before = [
    'Inky asks for your approval. Text between « and » is not from Inky.',
    ...(context.limited
      ? [
          `You are asked because ${limitReason(context.limited)}.${LIMIT_REMEDY[context.limited.why]}`,
        ]
      : []),
    ...(again === undefined
      ? []
      : [
          `Your earlier approval was not used, because ${again}. Nothing was changed. This is a new question.`,
        ]),
  ];
  const final = context.noUndo ? 'This cannot be undone.\n' : '';
  const reply = `${final}Reply "yes ${code}" or "no ${code}" within 15 minutes.`;
  // Less the line breaks before and after the details.
  const room = MAX_MESSAGE_LENGTH - before.join('\n').length - reply.length - 2;
  const details = words.details(proposal, context, userTimeZone, room);
  return details ? [...before, ...details, reply].join('\n') : TOO_LONG;
}
