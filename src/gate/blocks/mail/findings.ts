// What the reader returned, checked by fixed code (R74). The reader may obey the mail fully, so
// only what stands here is kept. It catches invented words, not a mail that lies.

import { z } from 'zod';
import { isDate, localDate } from '../../../time.ts';

/** Of a mail's text, what is sent to the reader (R73.1). */
const SENT_LENGTH = 10_000;
const MAX_WORDS = 80;
const CURRENCIES = new Set(
  'USD EUR GBP CHF CAD AUD NZD JPY CNY HKD SGD SEK NOK DKK PLN CZK HUF INR BRL MXN ZAR'.split(' '),
);
/** The currencies a sign can stand for. Any other sign fits none. */
const SIGNS = new Map([
  ['$', 'USD CAD AUD NZD HKD SGD MXN'],
  ['R$', 'BRL'],
  ['€', 'EUR'],
  ['£', 'GBP'],
  ['¥', 'JPY CNY'],
  ['₹', 'INR'],
]);
const SIGN = /(?<![A-Za-z])R\$|\p{Sc}/gu;
/** Before a number: the sign next to it, and a minus that belongs to it. */
const SIGN_BEFORE = /(?:(?<![A-Za-z])R\$|\p{Sc}) ?(?=[\p{Pd}−]?$)/u;
const MINUS_BEFORE = /(?:(?<![\p{L}\p{N}])[\p{Pd}−](?:\p{Sc}|[A-Z]{3} ?)?|\p{Sc} ?[\p{Pd}−])$/u;
const SIGN_AFTER = /^ ?(\p{Sc})/u;
/** After a number: a minus, or a word or letter that multiplies it. */
const CHANGES_AFTER =
  /^(?:[\p{Pd}−](?![\p{L}\p{N}])|[ \p{Pd}]?(?:k|m|mm|mn|mio|b|bn|mrd|tsd|grand|thousand|[mb]illion(?:s|en)?|milliard(?:s|en?)?|tausend|mille|mil|mill[oó]n(?:es)?|milion[ei]|mila|miliard[oi])(?!\p{L}))/iu;

const text = z.string().nullable();
const ANSWER = z.strictObject({
  findings: z
    .array(
      z.strictObject({
        kind: z.enum(['bill', 'appointment', 'booking', 'event', 'deadline']),
        date: text,
        start: text,
        end: text,
        amount: text,
        currency: text,
        otherZone: z.boolean(),
        words: z.string(),
      }),
    )
    .max(3),
});

type Read = z.infer<typeof ANSWER>['findings'][number];

/** `workedOut`: the day does not stand in the words as a number (R74.3). */
export type Finding = Read & { workedOut: boolean };

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
/** At most 99,999.99. */
const AMOUNT = /^\d{1,5}(\.\d{1,2})?$/;
/** Line breaks and tabs are spaces; anything else unseen could change how words read. */
const UNSEEN = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const ALL_UNSEEN = new RegExp(UNSEEN, 'gu');
const OTHER_DIGIT = /(?![0-9])\p{Nd}/u;

/** A number as written, with whatever groups it: "1,234.50", "1.234,50", "1 234,50", "1'234". */
const NUMBER = /\d+(?:[.,]\d+|[ '’]\d{3}(?!\d))*/g;
/** A run of digits. With a currency, a time or cents it is no number on its own, so no day. */
const DAY_LIKE =
  /(?:\p{Sc} ?)?\d+(?::\d\d|[.,]\d\d(?![\d.,])| ?(?:\p{Sc}|[A-Z]{3}(?![A-Za-z])))?/gu;
const POINT_DECIMAL = /^([1-9]\d{0,2}(,\d{3})+|\d+)(\.\d{1,2})?$/;
const COMMA_DECIMAL = /^([1-9]\d{0,2}(\.\d{3})+|\d+)(,\d{1,2})?$/;

function valueOf(written: string): number | undefined {
  const number = written.replace(/[ '’]/g, '');
  if (POINT_DECIMAL.test(number)) return Number(number.replaceAll(',', ''));
  if (COMMA_DECIMAL.test(number)) return Number(number.replaceAll('.', '').replace(',', '.'));
}

const plain = (value: string) => value.replace(ALL_UNSEEN, '').replace(/\s+/g, ' ');

/**
 * The matches of `pattern` in `source` that lie whole inside `words` at a place where `words`
 * stands there, each with what is beside it: so words cut out of a longer number do not make a
 * shorter one.
 */
function whole(source: string, words: string, pattern: RegExp) {
  return [...source.matchAll(pattern)].flatMap(({ 0: written, index }) => {
    const end = index + written.length;
    const at = source.indexOf(words, Math.max(0, end - words.length));
    if (at < 0 || at > index) return [];
    const before = source.slice(Math.max(0, index - 20), index);
    return [{ written, before, after: source.slice(end, end + 20) }];
  });
}

const fits = (sign: string, currency: string) =>
  SIGNS.get(sign.normalize('NFKC'))?.includes(currency) === true;

/** True if the number there is `value` in `currency`: not less than zero and not a multiple. */
function isAmount(
  { written, before, after }: ReturnType<typeof whole>[number],
  value: number,
  currency: string,
): boolean {
  const signs = [SIGN_BEFORE.exec(before)?.[0].trim(), SIGN_AFTER.exec(after)?.[1]];
  return (
    valueOf(written) === value &&
    signs.every((sign) => sign === undefined || fits(sign, currency)) &&
    !MINUS_BEFORE.test(before) &&
    !CHANGES_AFTER.test(after)
  );
}

function twelveMonthsOn(today: string): string {
  const later = `${Number(today.slice(0, 4)) + 1}${today.slice(4)}`;
  return isDate(later) ? later : `${later.slice(0, 4)}-02-28`;
}

function checked(read: Read, sources: string[], today: string): Finding | undefined {
  const { date, start, amount, words } = read;
  let { end, currency } = read;
  if (date !== null && !(isDate(date) && date >= today && date <= twelveMonthsOn(today))) return;
  if ([start, end].some((time) => time !== null && !TIME.test(time))) return;
  if (start === null || (end !== null && end <= start)) end = null;
  if (words.length === 0 || words.length > MAX_WORDS || UNSEEN.test(words)) return;
  const holding = sources.filter((source) => source.includes(words)).map(plain);
  if (holding.length === 0) return;
  const inWords = (pattern: RegExp) =>
    holding.flatMap((source) => whole(source, plain(words), pattern));

  if (amount === null) currency = null;
  else {
    const value = AMOUNT.test(amount) ? Number(amount) : 0;
    if (value === 0) return;
    if (currency === null || !CURRENCIES.has(currency) || OTHER_DIGIT.test(words)) return;
    if (!(words.match(SIGN) ?? []).every((sign) => fits(sign, currency!))) return;
    if (!inWords(NUMBER).some((number) => isAmount(number, value, currency!))) return;
  }

  const day = Number(date?.slice(8));
  const workedOut =
    date !== null && !inWords(DAY_LIKE).some(({ written }) => Number(written) === day);
  return { ...read, end, currency, workedOut };
}

/** Undefined for an answer that is thrown away whole; else the findings that pass. */
export function checkFindings(
  answer: unknown,
  mail: { subject: string; text: string },
  now: Date,
  timeZone: string,
): Finding[] | undefined {
  const parsed = ANSWER.safeParse(answer);
  if (!parsed.success) return;
  const sources = [mail.subject, mail.text].map((source) => source.slice(0, SENT_LENGTH));
  const today = localDate(now, timeZone);
  return parsed.data.findings.flatMap((read) => checked(read, sources, today) ?? []);
}
