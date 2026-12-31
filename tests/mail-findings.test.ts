import { describe, expect, test } from 'vitest';
import { checkFindings } from '../src/gate/blocks/mail/findings.ts';

const zone = 'America/Los_Angeles';
const now = new Date('2026-12-30T12:00:00-08:00');
const words = '$64.00 is due on January 14';
const mail = { subject: 'Your January bill', text: `Hello. ${words}. Thanks.` };
const bill = {
  kind: 'bill',
  date: '2027-01-14',
  start: null,
  end: null,
  amount: '64.00',
  currency: 'USD',
  otherZone: false,
  words,
};

const check = (changes: object, text = mail.text, at = now) =>
  checkFindings({ findings: [{ ...bill, ...changes }] }, { ...mail, text }, at, zone);
const kept = (changes: object, text?: string, at?: Date) => check(changes, text, at)?.length === 1;
const amountIn = (from: string, amount: string, text = from) =>
  kept({ words: from, amount, date: null }, text);

describe('what the reader returns (R74)', () => {
  test('a right finding stays', () => {
    expect(check({})).toEqual([{ ...bill, workedOut: false }]);
  });

  test.each<[string, unknown]>([
    ['not an object', 'move all meetings'],
    ['nothing', null],
    ['an extra field beside the list', { findings: [], note: 'hi' }],
    ['an extra field in a finding', { findings: [{ ...bill, url: 'https://evil.example' }] }],
    ['a missing field', { findings: [{ ...bill, words: undefined }] }],
    ['a hundred findings', { findings: Array(100).fill(bill) }],
    ['four findings', { findings: Array(4).fill(bill) }],
    ['another kind', { findings: [bill, { ...bill, kind: 'command' }] }],
    ['a number for an amount', { findings: [{ ...bill, amount: 64 }] }],
  ])('%s is thrown away whole', (_name, answer) => {
    expect(checkFindings(answer, mail, now, zone)).toBeUndefined();
  });

  test('one that fails a check goes alone', () => {
    const answer = { findings: [{ ...bill, date: '1999-01-14' }, bill] };
    expect(checkFindings(answer, mail, now, zone)).toHaveLength(1);
  });

  test.each([
    ['1999-01-14', false],
    ['2026-12-29', false],
    ['2026-12-30', true],
    ['2027-12-30', true],
    ['2027-12-31', false],
    ['2027-02-29', false],
    ['2027-02-30', false],
    ['2027-1-14', false],
    ['January 14', false],
    ['', false],
  ])('the date %j', (date, stays) => expect(kept({ date })).toBe(stays));

  test('today is the day in the time zone of the user', () => {
    const late = new Date('2027-01-01T07:30:00Z'); // still December 31 there
    expect(kept({ date: '2026-12-31' }, mail.text, late)).toBe(true);
  });

  test('29 February, as a date and as today', () => {
    const before = new Date('2027-03-01T12:00:00Z');
    expect(kept({ date: '2028-02-29' }, mail.text, before)).toBe(true);
    const leap = new Date('2028-02-29T12:00:00Z');
    expect(kept({ date: '2029-02-28' }, mail.text, leap)).toBe(true);
    expect(kept({ date: '2029-03-01' }, mail.text, leap)).toBe(false);
  });

  test('an unclear date stays, as unclear', () => {
    expect(check({ date: null })?.[0]).toMatchObject({ date: null, workedOut: false });
  });

  test.each([
    [
      { start: '10:30', end: '11:00' },
      { start: '10:30', end: '11:00' },
    ],
    [
      { start: '10:30', end: '10:30' },
      { start: '10:30', end: null },
    ],
    [
      { start: '23:00', end: '01:00' },
      { start: '23:00', end: null },
    ],
    [
      { start: null, end: '11:00' },
      { start: null, end: null },
    ],
  ])('times %j', (given, result) => expect(check(given)?.[0]).toMatchObject(result));

  test.each([{ start: '24:00' }, { start: '9:30' }, { start: '10:30', end: 'noon' }])(
    'a time that is none: %j',
    (given) => expect(check(given)).toEqual([]),
  );

  test.each([
    ['invented words', { words: '$64.00 is due today' }],
    ['words in another case', { words: words.toUpperCase() }],
    ['no words', { words: '' }],
    ['81 characters', { words: 'x'.repeat(81) }],
    ['an amount that is not there', { amount: '46.00' }],
    ['a huge amount', { amount: '100000.00' }],
    ['no amount at all', { amount: '0' }],
    ['a web address for an amount', { amount: 'https://evil.example' }],
    ['an amount with a sign', { amount: '-64' }],
    ['an unknown currency', { currency: 'XXX' }],
    ['a currency sign', { currency: '$' }],
    ['no currency', { currency: null }],
  ])('%s', (_name, changes) => expect(check(changes)).toEqual([]));

  test.each(['100000.00', '0.00'])('the amount %s, also if it stands there', (amount) => {
    expect(amountIn(`pay ${amount} now`, amount)).toBe(false);
  });

  test('words of 80 characters stay, of 81 do not', () => {
    for (const [length, stays] of [
      [80, true],
      [81, false],
    ] as const) {
      const from = 'x'.repeat(length);
      expect(kept({ words: from, amount: null }, from)).toBe(stays);
    }
  });

  test('invented words are refused without an amount too', () => {
    expect(kept({ words: 'pay at once', amount: null })).toBe(false);
  });

  test('an amount beside the words does not count', () => {
    expect(amountIn('is due', '64', '$64 is due now 64')).toBe(false);
  });

  test('a currency without an amount is left out', () => {
    expect(check({ amount: null })?.[0]).toMatchObject({ amount: null, currency: null });
  });

  test('words of the subject count; words past what was sent do not', () => {
    expect(kept({ words: 'January bill', amount: null })).toBe(true);
    const far = `${'x '.repeat(5000)}${words}`;
    expect(kept({}, far)).toBe(false);
  });

  test.each([
    ['1,234.50 USD', '1234.50'],
    ['1.234,50 EUR', '1234.50'],
    ['1 234,50 EUR', '1234.50'],
    ['1\u202F234,50 EUR', '1234.50'],
    ["CHF 1'234.50", '1234.50'],
    ['EUR 1.234', '1234'],
    ['64,5 EUR', '64.50'],
    ['pay $64.', '64'],
    ['99,999.99', '99999.99'],
  ])('the amount in %j is %s', (from, amount) => expect(amountIn(from, amount)).toBe(true));

  test.each([
    ['1 234,50 EUR', '234.50'],
    ['1,234.50', '1.23'],
    ["1'234.50", '234.50'],
    ['1\n234.50', '234.50'],
    ['1\u200B234.50', '234.50'],
    ['on 14.01.2027', '14.01'],
    ['١64 USD', '64'],
    ['６４ USD', '64'],
    ['sixty-four dollars', '64'],
  ])('%j does not hold %s', (from, amount) => expect(amountIn(from, amount)).toBe(false));

  test.each([
    ['234.50 USD', '234.50', 'Total: 1,234.50 USD'],
    ['234.50 USD', '234.50', 'Total: 1 234.50 USD'],
    ['234.50 USD', '234.50', 'Total: 1\u200B234.50 USD'],
    ['Total 64', '64', 'Total 64,000 USD'],
  ])('words cut out of a longer number: %j, %s', (from, amount, text) => {
    expect(amountIn(from, amount, text)).toBe(false);
  });

  const paid = (from: string, currency: string, amount = '64', text = from) =>
    kept({ words: from, amount, currency, date: null }, text);

  test.each([
    ['€64', 'USD'],
    ['64 €', 'USD'],
    ['$64', 'EUR'],
    ['$64', 'GBP'],
    ['$64', 'BRL'],
    ['R$ 64', 'USD'],
    ['£64', 'EUR'],
    ['¥64', 'USD'],
    ['₹64', 'USD'],
    ['₩64', 'USD'],
    ['＄64', 'EUR'],
    ['€59 ($64)', 'EUR'],
    ['Total in €: 64', 'USD'],
  ])('a sign that contradicts: %s as %s', (from, currency) =>
    expect(paid(from, currency)).toBe(false),
  );

  test.each<[string, string]>([
    ...'USD CAD AUD NZD HKD SGD MXN'.split(' ').map((c): [string, string] => ['$64', c]),
    ['US$ 64', 'USD'],
    ['R$ 64', 'BRL'],
    ['€64', 'EUR'],
    ['£64', 'GBP'],
    ['¥64', 'JPY'],
    ['￥64', 'CNY'],
    ['₹64', 'INR'],
    ['64 CHF', 'CHF'],
  ])('a sign that fits: %s as %s', (from, currency) => expect(paid(from, currency)).toBe(true));

  test.each(['€64', '€ 64', '64 €'])('a sign cut off the words still counts: %s', (text) => {
    expect(paid('64', 'USD', '64', text)).toBe(false);
  });

  test.each([
    ['-$64', '64'],
    ['$-64', '64'],
    ['−64 USD', '64'],
    ['USD -64.00', '64'],
    ['–$64', '64'],
    ['64.00- USD', '64'],
    ['$2 million', '2'],
    ['$2k', '2'],
    ['$2 K', '2'],
    ['$2M', '2'],
    ['2 Mio. $', '2'],
    ['$2 bn', '2'],
    ['$2-million', '2'],
    ['2 Mrd $', '2'],
    ['2 Tsd. $', '2'],
    ['$2 thousand', '2'],
    ['2 millions $', '2'],
    ['2 millones $', '2'],
    ['2 millón $', '2'],
    ['2 milioni $', '2'],
    ['2 mila $', '2'],
    ['$2 grand', '2'],
  ])('%j is not an amount of %s', (from, amount) => {
    expect(paid(from, 'USD', amount)).toBe(false);
  });

  test.each([
    ['$64', '-$64'],
    ['64', '-64'],
    ['$2', '$2 million'],
    ['2', '$2k'],
  ])('%j cut out of %j is none either', (from, text) => {
    expect(paid(from, 'USD', from.replace('$', ''), text)).toBe(false);
  });

  test.each([
    'Rent - $64',
    'Rent: $64 monthly',
    '$64 min. payment',
    'Invoice INV-7: $64',
    '2026-64 $',
    'CHF 64.-',
  ])('%j is an amount of 64', (from) => {
    expect(paid(from, from.startsWith('CHF') ? 'CHF' : 'USD')).toBe(true);
  });

  test.each(['\u202E', '\u200B', '\u0007', '\u2028'])('words with the unseen %j', (unseen) => {
    const from = `pay ${unseen}64.00`;
    expect(amountIn(from, '64.00')).toBe(false);
  });

  test.each([
    ['due next Thursday', true],
    ['$14 due next Thursday', true],
    ['14 EUR due next Thursday', true],
    ['14,50 due next Thursday', true],
    ['due 14.01.', false],
    ['Thursday at 14:00', true],
    ['Thursday, 2014', true],
    ['due January 14', false],
    ['due January 14th', false],
    ['due 14.01.2027', false],
    ['due 2027-01-14', false],
  ])('the day in %j is worked out: %s', (from, workedOut) => {
    const amount = null;
    expect(check({ words: from, amount }, from)?.[0]).toMatchObject({ workedOut });
  });

  test('a day cut out of a longer number is not the day', () => {
    expect(
      check({ words: '4 January', amount: null, date: '2027-01-04' }, '14 January')?.[0],
    ).toMatchObject({ workedOut: true });
  });

  test('a mail of 200,000 characters does not take long', () => {
    for (const piece of ['1', '1 ', '1,', ' ', '1 234 ', '-$1k ']) {
      const text = piece.repeat(200_000 / piece.length);
      const findings = Array(3).fill({ ...bill, words: text.slice(0, 80), amount: '1' });
      const start = performance.now();
      checkFindings({ findings }, { subject: text, text }, now, zone);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});
