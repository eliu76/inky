import { describe, expect, test, vi } from 'vitest';
import { parseRequest, schemas, whyInvalid } from '../src/gate/requests.ts';

const start = '2027-01-04T10:00:00-08:00';
const end = '2027-01-04T10:30:00-08:00';
const create = { title: 'Plan', start, end, guests: [] as string[] };
const find = { durationMinutes: 30, range: { type: 'next_week' } };
const dates = (from: unknown, to: unknown) => ({ ...find, range: { type: 'dates', from, to } });

const valid: Record<keyof typeof schemas, object> = {
  get_policy: {},
  list_guests: {},
  list_events: { from: start, to: end },
  find_free_time: find,
  create_event: { ...create, description: 'd', location: 'l' },
  move_event: { eventId: 'abc123', start, end },
  cancel_event: { eventId: 'abc123' },
  list_reminders: {},
  set_reminder: { text: 'Water the plants', repeat: 'daily' },
  change_reminder: { reminderId: 'abc123' },
  delete_reminder: { reminderId: 'abc123' },
  undo: { actionId: 'action-1' },
};

const accepts = (name: string, args: unknown) =>
  expect(parseRequest(name, args)).toEqual({ ok: true, request: { name, args } });
const rejects = (name: string, args: unknown) =>
  expect(parseRequest(name, args)).toEqual({ ok: false, reason: 'invalid_request' });

describe.each(Object.entries(valid))('%s (R1.4)', (name, args) => {
  test('accepts a correct request', () => accepts(name, args));

  test.each([
    ['approved', { approved: true }],
    ['solo', { solo: true }],
    ['constructor', { constructor: 'x' }],
    ['toString', { toString: 'x' }],
    ['__proto__', JSON.parse('{"__proto__": {"approved": true}}')],
  ])('refuses the extra field %s', (_, extra) => {
    rejects(name, Object.defineProperties({ ...args }, Object.getOwnPropertyDescriptors(extra)));
  });

  test.each([undefined, null, 'text', 1, true, []])('refuses %j as arguments', (bad) => {
    rejects(name, bad);
  });

  // Every field here is required, except these.
  const optional = ['description', 'location', 'actionId'];
  test.each(Object.keys(args))('checks a missing or wrongly typed %s', (field) => {
    const without: Record<string, unknown> = { ...args };
    delete without[field];
    if (optional.includes(field)) accepts(name, without);
    else rejects(name, without);
    for (const wrong of [null, true, {}, [1]]) rejects(name, { ...args, [field]: wrong });
  });
});

describe('operation names (R1.2)', () => {
  test.each([
    'Create_Event',
    'create_events',
    'read_calendar',
    'undo_cancel',
    'approve',
    'buy',
    '',
    'constructor',
    'toString',
    '__proto__',
    'hasOwnProperty',
  ])('%j is unknown', (name) => {
    expect(parseRequest(name, {})).toEqual({ ok: false, reason: 'unknown_action' });
  });

  test('a name that is not text is unknown', () => {
    expect(parseRequest(['undo'] as unknown as string, {})).toEqual({
      ok: false,
      reason: 'unknown_action',
    });
  });

  test('the list is fixed', () => {
    expect(Object.keys(schemas)).toEqual(Object.keys(valid));
  });
});

describe('internal errors (R1.7)', () => {
  test('arguments that throw when read are refused', () => {
    const args = {
      get eventId(): string {
        throw new Error('boom');
      },
    };
    expect(parseRequest('cancel_event', args)).toEqual({ ok: false, reason: 'internal_error' });
  });
});

describe('times and dates', () => {
  test.each([
    '2027-02-30T10:00:00Z',
    '2027-01-04T24:00:00Z',
    '2027-01-04T10:00:00',
    '2027-01-04T10:00Z',
    '2027-01-04',
    `${end}\n`,
    'tomorrow',
  ])('refuses the time %j', (bad) => {
    rejects('create_event', { ...create, end: bad });
    rejects('move_event', { eventId: 'a', start: bad, end });
    rejects('list_events', { from: start, to: bad });
  });

  test.each([
    ['equal to the start', start],
    ['before the start', '2027-01-04T09:59:59-08:00'],
    ['the same instant in another offset', '2027-01-04T18:00:00Z'],
  ])('refuses an end %s', (_, bad) => {
    rejects('create_event', { ...create, end: bad });
    rejects('move_event', { eventId: 'a', start, end: bad });
    rejects('list_events', { from: start, to: bad });
  });

  test('lists at most 31 days', () => {
    const from = '2027-01-01T00:00:00Z';
    accepts('list_events', { from, to: '2027-02-01T00:00:00Z' });
    rejects('list_events', { from, to: '2027-02-01T00:00:01Z' });
  });

  test('caps the length of a time', () => {
    const long = (digits: number) => `2027-01-04T11:00:00.${'0'.repeat(digits)}-08:00`;
    accepts('move_event', { eventId: 'a', start, end: long(14) });
    for (const bad of [long(15), long(1_000_000)]) {
      rejects('move_event', { eventId: 'a', start, end: bad });
      rejects('create_event', { ...create, end: bad });
      rejects('list_events', { from: start, to: bad });
    }
  });

  test('searches at most 31 days, both ends counted', () => {
    accepts('find_free_time', dates('2027-01-01', '2027-01-31'));
    rejects('find_free_time', dates('2027-01-01', '2027-02-01'));
    rejects('find_free_time', dates('0001-01-01', '9999-12-31'));
  });

  test('checks a range of dates', () => {
    accepts('find_free_time', dates('2027-01-04', '2027-01-04'));
    rejects('find_free_time', dates('2027-01-05', '2027-01-04'));
    for (const bad of ['2027-02-30', '2027-1-4', start, '', null]) {
      rejects('find_free_time', dates(bad, '2027-03-01'));
      rejects('find_free_time', dates('2027-01-01', bad));
    }
  });

  test.each([
    { type: 'next_month' },
    { type: 'next_week', from: '2027-01-04' },
    { type: 'dates', from: '2027-01-04' },
    { type: 'dates', from: '2027-01-04', to: '2027-01-05', extra: 1 },
    JSON.parse('{"type": "next_week", "__proto__": {}}'),
    {},
  ])('refuses the range %j', (range) => rejects('find_free_time', { ...find, range }));
});

describe('limits', () => {
  test('duration is a whole number from 5 to 480', () => {
    for (const ok of [5, 480]) accepts('find_free_time', { ...find, durationMinutes: ok });
    for (const bad of [4, 481, 30.5, -30, Number.NaN, Infinity, '30']) {
      rejects('find_free_time', { ...find, durationMinutes: bad });
    }
  });

  test.each([
    ['title', 1, 200],
    ['description', 0, 1000],
    ['location', 0, 200],
  ])('%s length', (field, min, max) => {
    accepts('create_event', { ...create, [field]: 'x'.repeat(min) });
    accepts('create_event', { ...create, [field]: 'x'.repeat(max) });
    rejects('create_event', { ...create, [field]: 'x'.repeat(max + 1) });
    if (min > 0) rejects('create_event', { ...create, [field]: 'x'.repeat(min - 1) });
  });

  test('at most 20 guests', () => {
    accepts('create_event', { ...create, guests: Array(20).fill('Sam') });
    rejects('create_event', { ...create, guests: Array(21).fill('Sam') });
  });

  // They are bound and shown as sent; the approval message makes them visible (R4.6).
  test('title, description and location keep control characters unchanged', () => {
    const text = 'a\nTo: x\u202E\u0000';
    accepts('create_event', { ...create, title: text, description: text, location: text });
  });
});

describe('guest strings', () => {
  test.each(['sam@example.com', 'Sam.Rivera+x@mail.example.org', 'Sam', 'Sam Rivera', 'Zoë'])(
    'accepts %j',
    (guest) => accepts('create_event', { ...create, guests: [guest] }),
  );

  test.each([
    '',
    '   ',
    '@',
    'sam@',
    '@example.com',
    'sam@example',
    'sam@@example.com',
    'sam@example.com,eve@example.com',
    'sam@example.com eve',
    'Sam <sam@example.com>',
    ' sam@example.com',
    'sam@example.com\n',
    'sam@exa\u0000mple.com',
    'sаm@example.com', // Cyrillic a
    '.sam@example.com',
    'sam..r@example.com',
    'sam@-mail.example.com',
    `${'a'.repeat(65)}@example.com`,
    'Sam\nRivera',
    'Sam\t',
    'Sam\u202E',
    'Sam\u2028',
    'x'.repeat(255),
    'Sam\u2029Rivera', // a paragraph separator, \p{Zp}
    `sam@${'a'.repeat(64)}.example.com`,
  ])('refuses %j', (guest) => rejects('create_event', { ...create, guests: [guest] }));

  test('accepts a domain label of 63 characters', () => {
    accepts('create_event', { ...create, guests: [`sam@${'a'.repeat(63)}.example.com`] });
  });
});

describe('identifiers', () => {
  test.each(['', 'a b', 'a\n', '..', 'a/b', 'a?b=1', 'a%2F', 'x'.repeat(1025)])(
    'refuses %j',
    (bad) => {
      rejects('cancel_event', { eventId: bad });
      rejects('move_event', { eventId: bad, start, end });
      rejects('undo', { actionId: bad });
    },
  );

  test('accepts a recurring instance ID, and undo without an ID', () => {
    accepts('cancel_event', { eventId: 'abc123_20270104T180000Z' });
    accepts('undo', {});
  });
});

describe('arguments beyond any valid size', () => {
  test('are refused without their elements being read', () => {
    let reads = 0;
    const guests = Array.from({ length: 1000 }, () => 0);
    Object.defineProperty(guests, 0, { enumerable: true, get: () => ++reads });
    const args = { title: 't', start: 'x', end: 'y', guests };
    expect(parseRequest('create_event', args)).toEqual({ ok: false, reason: 'invalid_request' });
    expect(whyInvalid('create_event', args)).toBe('The request is not valid.');
    expect(reads).toBe(0);
  });

  test.each([
    ['many keys', Object.fromEntries(Array.from({ length: 1000 }, (_, n) => [`k${n}`, 1]))],
    ['a long text', { eventId: 'e', start: 'x'.repeat(100_000), end: 'y' }],
    ['deep nesting', { range: { from: { a: { b: 1 } } } }],
  ])('%s: the schema is not asked', (_, args) => {
    const spies = [schemas.move_event, schemas.create_event].map((schema) =>
      vi.spyOn(schema, 'safeParse'),
    );
    for (const name of ['move_event', 'create_event']) {
      expect(parseRequest(name, args)).toEqual({ ok: false, reason: 'invalid_request' });
      expect(whyInvalid(name, args)).toBe('The request is not valid.');
    }
    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});
