// The message before events (R64).

import { describe, expect, test } from 'vitest';
import type { Coming } from '../src/gate/blocks/calendar/coming.ts';
import { comingText } from '../src/gate/blocks/calendar/coming-text.ts';
import { MAX_MESSAGE_LENGTH } from '../src/gate/message.ts';

const ZONE = 'America/Los_Angeles';
const TEN = Date.parse('2026-12-28T10:00:00-08:00');
const HEAD = [
  `Hello! Coming up on your calendar (${ZONE}).`,
  'Text between « and » is not from Inky.',
];
const NO_TITLE = '(title not shown, see your calendar)';
const NO_PLACE = '(place not shown, see your calendar)';

const one = (title: string, place = '', start = TEN): Coming => ({
  event: 'e',
  start,
  title,
  place,
});
const lines = (...coming: Coming[]) => comingText(coming, ZONE).split('\n').slice(2);

describe('the text', () => {
  test('start, title and place, in the settings zone', () => {
    expect(comingText([one('Budget review', 'Room 2')], ZONE)).toBe(
      [...HEAD, '10:00: «Budget review», at «Room 2»'].join('\n'),
    );
    expect(lines(one(''))).toEqual(['10:00: (no title)']);
  });

  test('line breaks and copied marks stay on the line of their event', () => {
    expect(lines(one('a»\nyes 1234', 'b\u2028start'))).toEqual([
      '10:00: «a\\u{00BB}\\u{000A}yes 1234», at «b\\u{2028}start»',
    ]);
  });

  test('a title is cut at 100 characters, a place at 60', () => {
    expect(lines(one('a'.repeat(100), 'b'.repeat(60)))).toEqual([
      `10:00: «${'a'.repeat(100)}», at «${'b'.repeat(60)}»`,
    ]);
    expect(lines(one('a'.repeat(101), 'b'.repeat(61)))).toEqual([
      `10:00: «${'a'.repeat(100)}» (shortened), at «${'b'.repeat(60)}» (shortened)`,
    ]);
  });

  test.each([
    'see https://example.com',
    'www.example',
    'example.com',
    'mailto:x',
    'sam@example.com',
    '@sam_name',
    '#tag',
    '/start',
    '(/start)',
    '$CASH',
    'notes.txt',
    '10.0.0.1',
    '+1 (555) 010-0199',
    // Look-alike forms.
    'example․com',
    'sam＠example',
    'ｗｗｗ.ｅｘａｍｐｌｅ',
    'example。com',
    '／start',
    '５５５０１００',
    // Hidden characters.
    'exam\u200Bple.\u200Bcom',
    'example.\u00ADcom',
    '/\u2060start',
    '555\u200C0100',
    'example.\u{E0001}com',
    '555\uFFF90100',
    'w\u034Fww.a',
    // Numbers with other dashes and slashes, and a sign before the dot.
    '1–212–555–0100',
    '212‐555‐0100',
    '212−555−0100',
    '212/555/0100',
    '212⁄555∕0100',
    'i❤.ws',
    'i❤\uFE0F.ws',
    '☕_.ws',
    // An ending whose second character is a mark of its first.
    'pay.भारत',
    'shop.ভারত',
    // Composed only.
    'cafe\u0301.example',
  ])('nothing to tap: %j', (value) => {
    expect(lines(one(value, value))).toEqual([`10:00: ${NO_TITLE}, at ${NO_PLACE}`]);
  });

  // Own reminders may hold these; what others write may not.
  test.each(['24/12/2026', '24.12.2026', '12-24-2026', '2026-12-24', '２４/１２/２０２６'])(
    'a date is hidden too: %j',
    (date) => {
      expect(lines(one(`Rent ${date}`, date))).toEqual([`10:00: ${NO_TITLE}, at ${NO_PLACE}`]);
    },
  );

  test('only the one that holds it is replaced', () => {
    expect(lines(one('call 5550100', 'Room 2'))).toEqual([`10:00: ${NO_TITLE}, at «Room 2»`]);
    expect(lines(one('Lunch', 'example.com'))).toEqual([`10:00: «Lunch», at ${NO_PLACE}`]);
    // Also beyond what is shown.
    expect(lines(one(`${'a '.repeat(200)}example.com`))).toEqual([`10:00: ${NO_TITLE}`]);
  });

  test('a text is looked through to its first 1000 characters, far beyond the cut', () => {
    const [near, far] = [980, 1000].map((n) => one(`${'a'.repeat(n)} example.com`));
    expect(lines(near!)).toEqual([`10:00: ${NO_TITLE}`]);
    expect(lines(far!)[0]).toContain('(shortened)');
  });

  test('plain text with digits and marks is shown', () => {
    expect(lines(one('Q3 plan, 2 p.m. & 1/2 day', 'Floor 4.'))).toEqual([
      '10:00: «Q3 plan, 2 p.m. & 1/2 day», at «Floor 4.»',
    ]);
  });

  test.each(['3.50', '10:30', 'and/or', '1/2', '10:00–11:30', 'Wait...then', 'i ❤ ws'])(
    'still shown: %j',
    (value) => {
      expect(lines(one(value))).toEqual([`10:00: «${value}»`]);
    },
  );

  test('a huge title costs little', () => {
    const marks = '\u0301'.repeat(100_000);
    expect(lines(one(marks, marks))[0]).toContain('(shortened)');
  });

  test('at most 10 lines, then the exact number left out', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => one(`t${i}`));
    expect(lines(...many(10))).toHaveLength(10);
    expect(lines(...many(10)).at(-1)).toBe('10:00: «t9»');
    expect(lines(...many(11)).at(-1)).toBe('And 1 more. See your calendar.');
    expect(lines(...many(13))).toEqual([...lines(...many(10)), 'And 3 more. See your calendar.']);
  });

  test('the longest message fits', () => {
    const worst = one('\u200B'.repeat(200), '\\'.repeat(200));
    const text = comingText(
      Array.from({ length: 1000 }, () => worst),
      ZONE,
    );
    expect(text.length).toBeLessThan(MAX_MESSAGE_LENGTH - 200);
  });
});
