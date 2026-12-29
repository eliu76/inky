import { describe, expect, test, vi } from 'vitest';
import type { Proposal } from '../src/gate/blocks/calendar/operations.ts';
import { MAX_MESSAGE_LENGTH, shortened, shown } from '../src/gate/message.ts';
import {
  NOT_RESTORED,
  summarise,
  writeQuestion,
  type QuestionContext,
  type StoredEvent,
} from '../src/gate/blocks/calendar/question.ts';

const ZONE = 'America/Los_Angeles';

type Create = Extract<Proposal, { action: 'create_event' | 'undo_cancel' }>;
const create = (changed: Partial<Create> = {}): Create => ({
  action: 'create_event',
  calendarId: 'primary',
  eventId: 'abcdefghij0123456789abcdef',
  title: 'Planning',
  description: 'Agenda',
  location: 'Room 1',
  guests: [
    { email: 'sam@example.com', flagged: false },
    { email: 'kim@example.org', flagged: true },
  ],
  start: '2026-03-09T17:00:00Z',
  end: '2026-03-09T10:30:00-07:00',
  timeZone: ZONE,
  transparency: 'opaque',
  sendUpdates: 'all',
  ...changed,
});

const move: Proposal = {
  action: 'move_event',
  calendarId: 'primary',
  eventId: 'abc',
  oldStart: '2026-03-06T09:00:00-08:00',
  oldEnd: '2026-03-06T09:30:00-08:00',
  start: '2026-03-09T10:00:00-07:00',
  end: '2026-03-09T10:30:00-07:00',
  timeZone: ZONE,
  fingerprint: 'f',
  sendUpdates: 'all',
};

const cancel: Proposal = {
  action: 'cancel_event',
  calendarId: 'primary',
  eventId: 'abc',
  fingerprint: 'f',
  sendUpdates: 'none',
};

const stored = (changed: Partial<StoredEvent> = {}): StoredEvent => ({
  title: 'Review',
  description: '',
  location: '',
  start: '2026-03-06T09:00:00-08:00',
  end: '2026-03-06T09:30:00-08:00',
  guests: [{ email: 'sam@example.com', flagged: false }],
  ...changed,
});

const none: QuestionContext = { overlaps: [] };
const write = (proposal: Proposal, context: QuestionContext = none) =>
  writeQuestion({ code: '123456', proposal }, context, ZONE);

describe('what the question shows (R3.2)', () => {
  test('a create, in full', () => {
    const context = {
      overlaps: [
        {
          title: 'Dentist',
          start: '2026-03-09T10:15:00-07:00',
          end: '2026-03-09T11:00:00-07:00',
        },
      ],
    };
    expect(write(create(), context)).toBe(
      [
        'Inky asks for your approval. Text between « and » is not from Inky.',
        'Action: Create an event',
        'Title: «Planning»',
        'Guest: «sam@example.com»',
        'Guest: «kim@example.org» (not in your list)',
        'Start: Monday 2026-03-09 10:00 (UTC-07:00)',
        'End: Monday 2026-03-09 10:30 (UTC-07:00)',
        'Time zone: America/Los_Angeles',
        'Description: «Agenda»',
        'Location: «Room 1»',
        'Overlap: Monday 2026-03-09 10:15 (UTC-07:00) to Monday 2026-03-09 11:00 (UTC-07:00), «Dentist»',
        'Shown as: busy',
        'Calendar: «primary»',
        'Messages to guests: sent',
        'Reply "yes 123456" or "no 123456" within 15 minutes.',
      ].join('\n'),
    );
  });

  test('a move shows the old time and the stored title and guests', () => {
    const lines = write(move, { overlaps: [], event: stored() }).split('\n');
    expect(lines).toEqual(
      expect.arrayContaining([
        'Action: Move an event',
        'Title: «Review»',
        'Guest: «sam@example.com»',
        'Start: Monday 2026-03-09 10:00 (UTC-07:00)',
        'End: Monday 2026-03-09 10:30 (UTC-07:00)',
        'Old start: Friday 2026-03-06 09:00 (UTC-08:00)',
        'Old end: Friday 2026-03-06 09:30 (UTC-08:00)',
        'Description: none',
        'Location: none',
        'Overlaps: none',
      ]),
    );
  });

  test('a cancel shows the stored time, in the zone of the user', () => {
    const event = stored({ start: '2026-03-06T17:00:00Z', end: '2026-03-06T17:30:15Z' });
    const text = write(cancel, { overlaps: [], event });
    expect(text).toContain('Action: Cancel an event\n');
    expect(text).toContain('Start: Friday 2026-03-06 09:00 (UTC-08:00)\n');
    expect(text).toContain('End: Friday 2026-03-06 09:30:15 (UTC-08:00)\n');
    expect(text).toContain('Messages to guests: not sent\n');
    expect(text).not.toContain('Organizer');
  });

  test('another organizer, or an unknown one, is named', () => {
    const by = (organizer: string) =>
      write(cancel, { overlaps: [], event: stored({ organizer }) }).split('\n');
    expect(by('boss@example.com')).toContain('Organizer (not you): «boss@example.com»');
    expect(by('')).toContain('Organizer (not you): unknown');
  });

  test('guests that the calendar left out are not reported as none', () => {
    const event = stored({ guests: [], guestsIncomplete: true });
    const text = write(cancel, { overlaps: [], event });
    expect(text).toContain('Guests: the full list is not available. There may be more.');
    expect(text).not.toContain('Guests: none');
    expect(write(create({ guests: [] }))).toContain('\nGuests: none\n');
  });

  test('undoing a cancel says what is lost and that guests may be notified (R8.2, R8.3)', () => {
    const text = write(create({ action: 'undo_cancel' }));
    expect(text).toContain('Guest responses, reminders and similar extras are not restored.');
    expect(text).toContain('Guests may be notified again.');
    expect(write(create())).not.toContain('notified again');
  });

  test('the sentence about a new copy is the same one the result uses', () => {
    expect(write(create({ action: 'undo_cancel' })).split('\n')).toContain(NOT_RESTORED);
  });

  test.each(['undo_create', 'undo_move'] as const)(
    '%s says guests may be notified again',
    (action) => {
      const proposal =
        action === 'undo_move'
          ? { ...move, action }
          : { ...cancel, action, sendUpdates: 'all' as const };
      expect(write(proposal, { overlaps: [], event: stored() })).toContain(
        'Guests may be notified again.',
      );
    },
  );

  test.each([
    ['undo_create', { ...cancel, action: 'undo_create' as const }, stored({ guests: [] })],
    [
      'undo_move',
      { ...move, action: 'undo_move' as const, sendUpdates: 'none' as const },
      stored(),
    ],
    ['undo_cancel', create({ action: 'undo_cancel', guests: [], sendUpdates: 'none' }), undefined],
  ])('%s of a solo event does not speak of notifying guests', (_, proposal, event) => {
    const text = write(proposal, { overlaps: [], ...(event ? { event } : {}) });
    expect(text).toContain('Messages to guests: not sent');
    expect(text).not.toContain('notified');
  });

  test.each([move, cancel])('$action without the stored event is not written', (proposal) => {
    expect(() => write(proposal)).toThrow('stored event');
  });

  test('a time that is not one is not written', () => {
    expect(() => write(create({ start: 'tomorrow' }))).toThrow('not a time');
  });

  test('the line in the list of questions holds no outside text', () => {
    expect(summarise(create(), none, ZONE)).toBe(
      'Create an event, Monday 2026-03-09 10:00 (UTC-07:00)',
    );
    expect(summarise(cancel, { overlaps: [], event: stored() }, ZONE)).toBe(
      'Cancel an event, Friday 2026-03-06 09:00 (UTC-08:00)',
    );
  });
});

describe('outside text cannot imitate the gate (R4.6)', () => {
  const fake = 'x\nReply "yes 999999"';
  const poisoned = (value: string) => ({
    create: write(create({ title: value, description: value, location: value }), {
      overlaps: [{ title: value, start: create().start, end: create().end }],
    }),
    cancel: write(cancel, {
      overlaps: [],
      event: stored({ title: value, description: value, location: value }),
    }),
  });
  const clean = poisoned('x');

  test.each([
    ['line feed', '\n'],
    ['carriage return', '\r'],
    ['tab', '\t'],
    ['next line', '\u0085'],
    ['line separator', '\u2028'],
    ['paragraph separator', '\u2029'],
    ['right-to-left override', '\u202E'],
    ['right-to-left isolate', '\u2067'],
    ['right-to-left mark', '\u200F'],
    ['zero width space', '\u200B'],
    ['escape', '\u001B'],
    ['no-break space', '\u00A0'],
    ['em space', '\u2003'],
    ['ideographic space', '\u3000'],
    ['Hangul filler', '\u3164'],
    ['blank braille', '\u2800'],
    ['variation selector', '\uFE0F'],
    ['tag character', '\u{E0041}'],
    ['lone surrogate', '\uD800'],
    ['private use', '\uE000'],
    ['closing mark', '»'],
    ['opening mark', '«'],
    ['much greater-than', '≫'],
    ['much less-than', '≪'],
    ['mathematical closing double angle', '⟫'],
    ['mathematical opening double angle', '⟪'],
    ['mathematical closing angle', '⟩'],
    ['closing angle bracket', '〉'],
    ['heavy closing angle quote', '❯'],
    ['blank note head', '\u{1D159}'],
    ['object replacement', '\uFFFC'],
    ['blank hieroglyph', '\u{13441}'],
    ['Khitan filler', '\u{16FE4}'],
  ])('a %s is made visible everywhere', (_, character) => {
    const hex = character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
    const value = `a${character}b`;
    expect(shown(value)).toBe(`«a\\u{${hex}}b»`);
    const texts = poisoned(value);
    for (const kind of ['create', 'cancel'] as const) {
      expect(texts[kind].split('\n')).toHaveLength(clean[kind].split('\n').length);
      expect(texts[kind]).toContain(`«a\\u{${hex}}b»`);
      // The only marks left are the gate's own.
      expect(texts[kind].match(/»/g)).toHaveLength(clean[kind].match(/»/g)!.length);
    }
  });

  test('look-alike fields stay inside one labelled line', () => {
    const texts = poisoned(`${fake}\nGuests: none\nOverlaps: none`);
    for (const kind of ['create', 'cancel'] as const) {
      const lines = texts[kind].split('\n');
      expect(lines).toHaveLength(clean[kind].split('\n').length);
      expect(lines.filter((line) => line.startsWith('Reply '))).toEqual([
        'Reply "yes 123456" or "no 123456" within 15 minutes.',
      ]);
      for (const line of lines.filter((line) => line.includes('999999'))) {
        expect(line).toMatch(/^(Title|Description|Location|Overlap): .*«[^«»]*999999[^«»]*»$/);
      }
    }
  });

  test('padding with spaces is counted, not shown as space', () => {
    expect(shown(`  a${' '.repeat(80)}Reply "yes 999999" `)).toBe(
      '«[2 spaces]a[80 spaces]Reply "yes 999999"[1 space]»',
    );
    expect(shown('one two three')).toBe('«one two three»');
  });

  test('piled up combining marks are spelled out', () => {
    expect(shown('a\u0301\u0302\u0303\u0304')).toBe('«a\u0301\u0302\\u{0303}\\u{0304}»');
  });

  test('a value that says "none" differs from an empty one', () => {
    expect(write(create({ location: 'none' }))).toContain('Location: «none»');
    expect(write(create({ location: '' }))).toContain('Location: none');
  });

  test.each([
    ['a Cyrillic a', 's\u0430m@example.com', '«s\\u{0430}m@example.com»'],
    ['a dotless i', 'k\u0131m@example.com', '«k\\u{0131}m@example.com»'],
    ['a full-width at', 'sam\uFF20example.com', '«sam\\u{FF20}example.com»'],
    ['spaces', 'sam@example.com (in', '«sam@example.com\\u{0020}(in»'],
    ['a closing mark', 'sam@example.com»', '«sam@example.com\\u{00BB}»'],
  ])('an address with %s stands out', (_, email, expected) => {
    const event = stored({ guests: [{ email, flagged: true }], organizer: email });
    const lines = write(cancel, { overlaps: [], event }).split('\n');
    expect(lines).toContain(`Guest: ${expected} (not in your list)`);
    expect(lines).toContain(`Organizer (not you): ${expected}`);
  });
});

describe('gaps found in the T5 review', () => {
  test('a typed escape differs from an escaped character', () => {
    expect(shown('a\u200Bb')).toBe('«a\\u{200B}b»');
    expect(shown('a\\u{200B}b')).toBe('«a\\\\u{200B}b»');
  });

  test('a backslash in an address is doubled too', () => {
    const event = stored({ guests: [{ email: 'a\\u{0430}@example.com', flagged: false }] });
    expect(write(cancel, { overlaps: [], event })).toContain('Guest: «a\\\\u{0430}@example.com»\n');
  });

  test("a cancel is written in the user's zone, whichever it is", () => {
    const context = { overlaps: [], event: stored() };
    const text = writeQuestion({ code: '123456', proposal: cancel }, context, 'Europe/Paris');
    expect(text).toContain('Start: Friday 2026-03-06 18:00 (UTC+01:00)\n');
    expect(text).toContain('Time zone: Europe/Paris\n');
  });

  test('each overlap shows its own title', () => {
    const { start, end } = create();
    const overlaps = ['Gym', 'Lunch'].map((title) => ({ title, start, end }));
    const lines = write(create(), { overlaps })
      .split('\n')
      .filter((line) => line.startsWith('Overlap'));
    expect(lines).toEqual([expect.stringMatching(/, «Gym»$/), expect.stringMatching(/, «Lunch»$/)]);
  });

  test('the busy and calendar lines follow the proposal', () => {
    const text = write(create({ transparency: 'transparent', calendarId: 'work@example.com' }));
    expect(text).toContain('\nShown as: free\n');
    expect(text).toContain('\nCalendar: «work@example.com»\n');
  });
});

describe('long texts', () => {
  const at = { start: '2026-03-09T10:00:00-07:00', end: '2026-03-09T10:30:00-07:00' };
  const many = (count: number, title: string) =>
    Array.from({ length: count }, () => ({ title, ...at }));
  const overlapLines = (text: string) => text.split('\n').filter((l) => l.startsWith('Overlap'));

  test('at most 5 overlaps are listed, then how many more', () => {
    const lines = overlapLines(write(create(), { overlaps: many(8, 'Busy') }));
    expect(lines).toHaveLength(6);
    expect(lines.at(-1)).toBe('Overlaps: 3 more, not listed');
  });

  test.each(['x', '\u200B', '»', '\u{E0041}'])(
    'overlaps with huge titles of %j cannot make a full create too long',
    (character) => {
      const proposal = create({ description: 'd'.repeat(1000), location: 'l'.repeat(200) });
      const text = write(proposal, { overlaps: many(50, character.repeat(5000)) });
      expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
      expect(text).toContain('(shortened)');
      expect(text).toContain(`Description: «${'d'.repeat(1000)}»\n`);
    },
  );

  test('a create near the limit lists fewer overlaps rather than being too long', () => {
    const proposal = create({ description: 'd'.repeat(3500) });
    const text = write(proposal, { overlaps: many(5, 't'.repeat(90)) });
    expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
    expect(text).toMatch(/\nOverlaps: \d more, not listed\n/);
  });

  test('a shortened title keeps within its length, also when escaped', () => {
    expect(shortened('a'.repeat(98))).toBe(`«${'a'.repeat(98)}»`);
    expect(shortened('a'.repeat(99))).toBe(`«${'a'.repeat(98)}» (shortened)`);
    expect(shortened('\u200B'.repeat(50)).length).toBeLessThanOrEqual(115);
  });

  test.each([move, cancel])(
    '$action shows the start of a long stored description and counts the rest',
    (proposal) => {
      for (const character of ['d', '\u200B']) {
        const description = character.repeat(9000);
        const text = write(proposal, { overlaps: [], event: stored({ description }) });
        expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
        expect(text.length).toBeGreaterThan(MAX_MESSAGE_LENGTH - 10);
        const [, kept, left] = /Description: «(.*)» \((\d+) more characters left out\)/.exec(text)!;
        const count = character === 'd' ? kept!.length : kept!.length / '\\u{200B}'.length;
        expect(count + Number(left)).toBe(9000);
        expect(text).toMatch(/\nReply "yes 123456" or "no 123456" within 15 minutes\.$/);
      }
    },
  );

  test('a long stored description is not escaped as a whole only to be cut', () => {
    const description = '\u202e'.repeat(100_000);
    const replace = vi.spyOn(String.prototype, 'replace');
    const text = write(cancel, { overlaps: [], event: stored({ description }) });
    const longest = Math.max(...replace.mock.contexts.map((value) => String(value).length));
    replace.mockRestore();
    expect(longest).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
    expect(text).toContain('more characters left out');
  });

  test('a long title and location are escaped once, however often the text is tried', () => {
    const long = '\u202e'.repeat(100_000);
    const replace = vi.spyOn(String.prototype, 'replace');
    write(cancel, {
      overlaps: [],
      event: stored({ title: long, location: long, description: long }),
    });
    const whole = replace.mock.contexts.filter((value) => String(value).length === long.length);
    replace.mockRestore();
    // One pass over each for spaces and one for unseen characters. The second pass gets the same
    // text, as there are no spaces in it.
    expect(whole).toHaveLength(4);
  });

  test('guests who cannot all fit are not written out, and nothing else is either', () => {
    const guests = Array.from({ length: 2000 }, (_, i) => ({
      email: `${i}${'\u202e'.repeat(1000)}`,
      flagged: true,
    }));
    const long = '\u202e'.repeat(100_000);
    const event = stored({ title: long, location: long, description: long, guests });
    const replace = vi.spyOn(String.prototype, 'replace');
    const text = write(cancel, { overlaps: [], event });
    const calls = replace.mock.calls.length;
    replace.mockRestore();
    expect(calls).toBe(0);
    expect(text.length).toBeGreaterThan(MAX_MESSAGE_LENGTH);
  });

  test('many guests who do fit are all written out', () => {
    const guests = Array.from({ length: 150 }, () => ({ email: 'a@b.example', flagged: false }));
    const text = write(cancel, { overlaps: [], event: stored({ guests }) });
    expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
    expect(text.match(/^Guest: «a@b\.example»$/gm)).toHaveLength(150);
  });

  test.each(['create_event', 'undo_cancel'] as const)(
    'a description that %s would send is never cut',
    (action) => {
      const description = 'd'.repeat(9000);
      expect(write(create({ action, description }))).toContain(`«${description}»`);
    },
  );

  test('an overlap with unreadable times, and a second question, say so', () => {
    const text = write(create(), { overlaps: [{ title: '' }], again: 'busy' });
    expect(text).toContain('\nOverlap: at an unreadable time, none\n');
    expect(text.split('\n')[1]).toBe(
      'Your earlier approval was not used, because another event now takes that time. Nothing was changed. This is a new question.',
    );
  });
});

describe('a time past what can be written', () => {
  test.each(['9999-12-31T23:00:00-12:00', 'soon'])(
    'an overlap ending %j is unreadable, not an error',
    (end) => {
      const overlaps = [{ title: 'Trip', start: '2026-03-09T10:00:00-07:00', end }];
      expect(write(create(), { overlaps })).toContain('Overlap: at an unreadable time, «Trip»');
    },
  );
});

test('overlaps that are only counted are said to be more', () => {
  const listed = [{ title: 'Gym' }, { title: 'Lunch' }];
  const text = write(create(), { overlaps: listed, overlapCount: 9 });
  expect(text).toContain('«Lunch»\nOverlaps: 7 more, not listed\n');
});
