import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  serializeMessage,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
} from '@modelcontextprotocol/sdk/shared/stdio.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeClock } from '../fakes/clock.ts';
import { CalendarError, type CalEvent } from '../src/calendar/types.ts';
import {
  inTurns,
  MAX_FIELD,
  MAX_GUESTS,
  MAX_READ_CHARS,
  MAX_READ_ITEMS,
  MAX_TEXT,
} from '../src/gate/bounds.ts';
import { CalendarGuard, type Operation } from '../src/gate/calendar-guard.ts';
import { Gate } from '../src/gate/gate.ts';
import { ActionLog, type LogEntry } from '../src/gate/log.ts';
import { MAX_LIST_BYTES, MAX_PAGES, VIEWS_PER_TURN } from '../src/gate/read.ts';
import { StopState } from '../src/gate/stop.ts';
import type { EventView, GateResponse } from '../src/types.ts';

const example = readFileSync(
  new URL('../config.example/settings.example.yaml', import.meta.url),
  'utf8',
).replace('provider: none', 'provider: google');
const shipped = readFileSync(new URL('../policy.yaml', import.meta.url), 'utf8');
const ctx = { conversation: 'conversation-1' };
const DAY = { from: '2026-03-09T00:00:00-07:00', to: '2026-03-10T00:00:00-07:00' };
const FIND = { durationMinutes: 30, range: { type: 'next_week' } };
const OPERATIONS: [string, object, string][] = [
  ['list_events', DAY, 'read_calendar'],
  ['find_free_time', FIND, 'find_free_time'],
];
const SECRET = 'SECRET-outside-text';

let folder: string;
let policyPath: string;
let settingsPath: string;
let clock: FakeClock;
let calendar: FakeCalendar;
let guard: CalendarGuard;
let gate: Gate;
let logFails: (entry: LogEntry) => boolean;
let log: { write(entry: LogEntry): void };

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-read-')));
  policyPath = join(folder, 'policy.yaml');
  settingsPath = join(folder, 'settings.yaml');
  writeFileSync(policyPath, shipped);
  writeFileSync(settingsPath, example);
  writeFileSync(join(folder, 'id'), '11111111-1111-4111-8111-111111111111\n');
  const stopPath = join(folder, 'stop.json');
  writeFileSync(stopPath, '{"stopped":false,"since":"2026-03-02T18:00:00.000Z"}\n');
  clock = new FakeClock();
  const real = new ActionLog(join(folder, 'actions.jsonl'), clock);
  logFails = () => false;
  log = {
    write(entry) {
      if (logFails(entry)) throw new Error('disk full');
      real.write(entry);
    },
  };
  guard = new CalendarGuard(new StopState(stopPath, clock));
  calendar = new FakeCalendar({ beforeRequest: guard.beforeRequest });
  gate = build();
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

function build(parts: Partial<ConstructorParameters<typeof Gate>[0]> = {}): Gate {
  return new Gate({
    clock,
    log,
    guard,
    calendar,
    config: { policyPath, settingsPath },
    undoPath: join(folder, 'undo.json'),
    execute: () => Promise.reject(new Error('a read runs no approved action')),
    ...parts,
  });
}

const entries = (): (LogEntry & { time: string })[] =>
  readFileSync(join(folder, 'actions.jsonl'), 'utf8')
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line));
const logged = () => entries().map((e) => `${e.action}:${e.decision}:${e.rule}:${e.result ?? ''}`);
const list = (args: object = DAY) => gate.handle('list_events', args, ctx);

function events(response: GateResponse): EventView[] {
  if (response.status !== 'ok') throw new Error(JSON.stringify(response));
  return response.result.events as EventView[];
}

const seed = (id: string, hour: number, extra: Partial<CalEvent> = {}) =>
  calendar.seed({
    id,
    start: { dateTime: `2026-03-09T${String(hour).padStart(2, '0')}:00:00-07:00` },
    end: { dateTime: `2026-03-09T${String(hour).padStart(2, '0')}:30:00-07:00` },
    ...extra,
  });

describe('a permitted read (R1.1, R6.1, R6.2)', () => {
  test.each(OPERATIONS)('%s is allowed, logged and linked', async (name, args, action) => {
    const response = await gate.handle(name, args, ctx);
    expect(response.status).toBe('ok');
    expect(calendar.requests.map((r) => r.method)).toEqual(['listEvents']);
    expect(logged()).toEqual([`${action}:allow:${action}:`, `${action}:result:ok:ok`]);
    for (const entry of entries()) {
      expect(entry).toMatchObject({
        actionId: response.actionId,
        conversation: 'conversation-1',
        time: '2026-03-02T18:00:00.000Z',
      });
    }
  });

  test('the decision is on disk before anything is read', async () => {
    let before: string[] = [];
    calendar.beforeRequest = () => {
      before = logged();
      guard.beforeRequest();
    };
    await list();
    expect(before).toEqual(['read_calendar:allow:read_calendar:']);
  });
});

describe('listing events', () => {
  test('gives each event as a view, by time', async () => {
    seed('later', 14);
    seed('gone', 12, { status: 'cancelled' });
    seed('sync', 10, {
      summary: 'Sync',
      description: 'Agenda',
      location: 'Room 1',
      recurringEventId: 'series',
      organizer: { email: 'lee@example.com' },
      attendees: [
        { email: 'owner@example.com', self: true, responseStatus: 'accepted' },
        { email: 'lee@example.com', displayName: 'Lee' },
      ],
    });
    calendar.seed({ id: 'offsite', start: { date: '2026-03-09' }, end: { date: '2026-03-10' } });
    const found = events(await list());
    expect(found.map((e) => e.eventId)).toEqual(['offsite', 'sync', 'later']);
    expect(found[0]).toMatchObject({ allDay: true, start: '2026-03-09', end: '2026-03-10' });
    expect(found[1]).toEqual({
      eventId: 'sync',
      start: '2026-03-09T10:00:00-07:00',
      end: '2026-03-09T10:30:00-07:00',
      allDay: false,
      busy: true,
      solo: false,
      recurring: true,
      guestAddresses: ['lee@example.com'],
      untrusted: { title: 'Sync', description: 'Agenda', location: 'Room 1', guestNames: ['Lee'] },
    });
    expect(found[2]).toMatchObject({ solo: true, recurring: false, guestAddresses: [] });
  });

  test.each<[string, Partial<CalEvent>]>([
    ['another organizer', { organizer: { email: 'lee@example.com' } }],
    ['no organizer', { organizer: undefined }],
    ['guests left out', { attendeesOmitted: true }],
    ['a room', { attendees: [{ email: 'room@example.com', resource: true }] }],
  ])('%s is not solo (R1.5)', async (_, extra) => {
    seed('a', 10, extra);
    expect(events(await list())[0].solo).toBe(false);
  });

  test('calendar text is only under "untrusted" (R4.5)', async () => {
    calendar.seed({
      id: `bad id ${SECRET}`,
      start: { dateTime: SECRET },
      end: { dateTime: SECRET },
      summary: `${SECRET}-title`,
      description: SECRET,
      location: SECRET,
      eventType: SECRET,
      recurringEventId: SECRET,
      attendees: [{ email: `${SECRET} not an address`, displayName: SECRET }],
    });
    // The fake compares times to choose events, so this one is handed over as it is.
    const listEvents = async () => ({ events: calendar.events() });
    gate = build({ calendar: Object.assign(Object.create(calendar), { listEvents }) });
    const response = await list();
    const outside = events(response).map(({ untrusted, ...own }) => own);
    expect(JSON.stringify([{ ...response, result: outside }])).not.toContain(SECRET);
    expect(events(response)[0]).toMatchObject({ eventId: '', start: '', end: '', busy: true });
    expect(events(response)[0].untrusted.guestNames).toEqual([SECRET, `${SECRET} not an address`]);
    expect(readFileSync(join(folder, 'actions.jsonl'), 'utf8')).not.toContain(SECRET);
  });

  test('reads every page', async () => {
    calendar.pageSize = 2;
    for (let hour = 9; hour < 16; hour++) seed(`e${hour}`, hour);
    expect(events(await list())).toHaveLength(7);
    expect(calendar.requests).toHaveLength(4);
  });

  test.each(OPERATIONS)('%s fails rather than show part of a calendar', async (name, args) => {
    calendar.pageSize = 1;
    for (let n = 0; n <= MAX_PAGES; n++) {
      calendar.seed({
        id: `e${n}`,
        start: { dateTime: '2026-03-09T10:00:00-07:00' },
        end: { dateTime: '2026-03-09T10:30:00-07:00' },
      });
    }
    const response = await gate.handle(name, args, ctx);
    expect(response).toMatchObject({ status: 'failed', reason: 'internal_error' });
    expect(response).not.toHaveProperty('result');
    expect(calendar.requests).toHaveLength(MAX_PAGES);
    expect(entries().at(-1)).toMatchObject({ decision: 'result', result: 'too_many_events' });
  });
});

describe('what refuses (R1.2, R1.4, R2.4, R1.7)', () => {
  const refused = async (
    reason: string,
    rule: string,
    name = 'list_events',
    args: unknown = DAY,
  ) => {
    const response = await gate.handle(name, args, ctx);
    expect(response).toMatchObject({ status: 'refused', reason });
    expect(calendar.requests).toEqual([]);
    expect(entries().at(-1)).toMatchObject({ decision: 'refuse', rule });
    return response;
  };

  test.each(['List_Events', 'list_event', 'read_calendar', 'approve', 'constructor'])(
    'the unknown operation "%s"',
    async (name) => {
      await refused('unknown_action', 'unknown_action', name);
      expect(entries().at(-1)!.action).toBe(name);
    },
  );

  test('a name that is not a plain word is not repeated in the log', async () => {
    await refused('unknown_action', 'unknown_action', `list events ${SECRET}`);
    expect(entries().at(-1)!.action).toBe('unknown');
  });

  test('an extra field', async () => {
    await refused('invalid_request', 'invalid_request', 'list_events', { ...DAY, approved: true });
  });

  test.each([
    ['missing', () => rmSync(policyPath), 'unreadable'],
    ['broken', () => writeFileSync(policyPath, 'actions: ['), 'yaml_error'],
    ['duplicated', () => writeFileSync(policyPath, `${shipped}  buy: allow\n`), 'yaml_error'],
  ])('a policy that is %s while running', async (_, breaks, why) => {
    expect((await list()).status).toBe('ok');
    calendar.requests.length = 0;
    breaks();
    for (const [name, args] of OPERATIONS) {
      await refused('policy_invalid', `policy_invalid:${why}`, name, args);
    }
    writeFileSync(policyPath, shipped);
    expect((await list()).status).toBe('ok');
  });

  test.each(['refuse', 'ask'])('a policy that says "%s" for a read', async (value) => {
    writeFileSync(
      policyPath,
      `version: 1\nlimits: { changes_without_code_per_hour: 20 }\nactions:\n  read_calendar: ${value}\n`,
    );
    await refused('policy', 'read_calendar');
  });

  test('a policy that does not list the action', async () => {
    writeFileSync(
      policyPath,
      'version: 1\nlimits: { changes_without_code_per_hour: 20 }\nactions: {}\n',
    );
    await refused('policy', 'not_listed');
  });

  test('settings that became invalid', async () => {
    writeFileSync(settingsPath, 'x: 1');
    await refused('settings_invalid', 'settings_invalid:bad_structure');
  });

  test('a gate given no policy', async () => {
    gate = build({ config: undefined });
    await refused('internal_error', 'not_set_up');
  });

  test('"stop", and "start" again', async () => {
    gate.stop('user');
    for (const [name, args] of OPERATIONS) await refused('stopped', 'stopped', name, args);
    gate.start();
    expect((await list()).status).toBe('ok');
  });

  test.each(OPERATIONS)('an internal error before %s reads', async (name, args) => {
    clock.now = () => {
      throw new Error(SECRET);
    };
    // The log needs the clock too, so it is given its own.
    log = { write: () => {} };
    gate = build({ config: { policyPath: 1 as never, settingsPath: 1 as never } });
    const response = await gate.handle(name, args, ctx);
    expect(response.status).toBe('refused');
    expect(JSON.stringify(response)).not.toContain(SECRET);
    expect(calendar.requests).toEqual([]);
  });

  test('a context that throws', async () => {
    const context = {
      get conversation(): string {
        throw new Error(SECRET);
      },
    };
    const response = await gate.handle('list_events', DAY, context);
    expect(response).toMatchObject({ status: 'refused', reason: 'internal_error' });
    expect(logged()).toEqual(['list_events:refuse:internal_error:']);
  });

  test('an internal error while reading is refused and logged, without its text', async () => {
    calendar.beforeRequest = () => {
      throw new Error(SECRET);
    };
    const response = await list();
    expect(response).toMatchObject({ status: 'refused', reason: 'internal_error' });
    expect(JSON.stringify(response)).not.toContain(SECRET);
    expect(logged().at(-1)).toBe('read_calendar:result:refused:internal_error');
    expect(readFileSync(join(folder, 'actions.jsonl'), 'utf8')).not.toContain(SECRET);
  });

  test.each(OPERATIONS)(
    '%s reads nothing without its decision entry (R6.3)',
    async (name, args) => {
      logFails = (entry) => entry.decision === 'allow';
      expect(await gate.handle(name, args, ctx)).toMatchObject({
        status: 'refused',
        reason: 'log_unavailable',
      });
      expect(calendar.requests).toEqual([]);
    },
  );

  test('a result that cannot be logged is still given, and says so', async () => {
    logFails = (entry) => entry.decision === 'result';
    expect(await list()).toMatchObject({
      status: 'ok',
      note: 'The result could not be written to the log.',
    });
  });
});

describe('the calendar fails (R7.10)', () => {
  test.each<[string, () => void, string, string]>([
    ['offline', () => (calendar.offline = true), 'unreachable', 'could not be reached'],
    ['expired', () => (calendar.authExpired = true), 'auth_expired', 'has expired'],
  ])('%s gives a plain message', async (_, breaks, reason, words) => {
    breaks();
    for (const [name, args] of OPERATIONS) {
      const response = await gate.handle(name, args, ctx);
      expect(response).toMatchObject({ status: 'failed', reason });
      expect((response as { message: string }).message).toContain(words);
      expect(response).not.toHaveProperty('result');
      expect(entries().at(-1)).toMatchObject({ decision: 'result', result: reason });
    }
  });

  test.each([
    ['unknown_result', 'unreachable'],
    ['not_found', 'not_found'],
  ] as const)('%s is reported as %s, without its text', async (kind, reason) => {
    calendar.beforeRequest = () => {
      throw new CalendarError(kind, SECRET);
    };
    const response = await list();
    expect(response).toMatchObject({ status: 'failed', reason });
    expect(JSON.stringify(response)).not.toContain(SECRET);
  });

  test.each([
    ['no provider', () => writeFileSync(settingsPath, example.replace('google', 'none')), {}],
    ['no connection', () => {}, { calendar: undefined }],
  ])('with %s nothing is connected', async (_, breaks, parts) => {
    breaks();
    gate = build(parts);
    expect(await list()).toMatchObject({ status: 'failed', reason: 'not_connected' });
    expect(calendar.requests).toEqual([]);
  });
});

describe('"stop" while reading (R5.4)', () => {
  test.each(['', 'and "start" '])('between two pages %sends the read', async (restart) => {
    calendar.pageSize = 1;
    seed('a', 10);
    seed('b', 11);
    seed('c', 12);
    const hold = calendar.holdReply('listEvents');
    const reading = list();
    await hold.received;
    gate.stop('user');
    if (restart) gate.start();
    hold.release();
    const response = await reading;
    expect(response).toMatchObject({ status: 'failed', reason: 'stopped' });
    expect(response).not.toHaveProperty('result');
    expect(calendar.requests).toHaveLength(1);
    expect(entries().at(-1)).toMatchObject({ decision: 'result', result: 'stopped' });
  });

  test.each(OPERATIONS)('during the last page, %s gives nothing', async (name, args) => {
    const hold = calendar.holdReply('listEvents');
    const reading = gate.handle(name, args, ctx);
    await hold.received;
    gate.stop('user');
    hold.release();
    const response = await reading;
    expect(response).toMatchObject({ status: 'failed', reason: 'stopped' });
    expect(response).not.toHaveProperty('result');
  });
});

describe('gaps found in the T7 review', () => {
  test.each([
    ['declined', 'accepted'],
    ['accepted', 'declined'],
    ['declined', 'declined'],
  ] as const)('the user listed as %s and as %s', async (first, second) => {
    const self = (responseStatus: 'accepted' | 'declined') => ({
      email: 'owner@example.com',
      self: true,
      responseStatus,
    });
    seed('twice', 10, { attendees: [self(first), self(second)] });
    expect(events(await list())[0].busy).toBe(first !== second);
  });

  test.each(['date', 'end'])(
    'other text in an all-day %s stays under "untrusted"',
    async (part) => {
      calendar.seed({
        id: 'offsite',
        start: { date: '2026-03-09' },
        end:
          part === 'date'
            ? { date: SECRET, dateTime: '2026-03-10T00:00:00-07:00' }
            : { dateTime: '2026-03-10T00:00:00-07:00' },
      });
      const listEvents = async () => ({ events: calendar.events() });
      gate = build({ calendar: Object.assign(Object.create(calendar), { listEvents }) });
      const response = await list();
      expect(events(response)[0]).toMatchObject({ allDay: true, start: '2026-03-09', end: '' });
      expect(JSON.stringify(response)).not.toContain(SECRET);
    },
  );
});

describe('the guest list (R7.9)', () => {
  const guests = () => gate.handle('list_guests', {}, ctx);

  test('can be read, also while stopped and with no valid policy, and is logged', async () => {
    gate.stop('user');
    writeFileSync(policyPath, 'x: [');
    expect(await guests()).toMatchObject({
      status: 'ok',
      result: { guests: [{ name: 'Sam Rivera', email: 'sam@example.com' }] },
    });
    expect(logged().at(-1)).toBe('list_guests:allow:local:');
    expect(calendar.requests).toEqual([]);
  });

  test('takes no field, so it cannot be written', async () => {
    const response = await gate.handle('list_guests', { guests: [] }, ctx);
    expect(response).toMatchObject({ status: 'refused', reason: 'invalid_request' });
  });

  test('is not given without its entry, or without valid settings', async () => {
    logFails = () => true;
    expect(await guests()).toMatchObject({ status: 'refused', reason: 'log_unavailable' });
    logFails = () => false;
    writeFileSync(settingsPath, 'x: 1');
    expect(await guests()).toMatchObject({ status: 'refused', reason: 'settings_invalid' });
  });
});

describe('thousands of events do not hold the event loop', () => {
  afterEach(() => vi.restoreAllMocks());

  const many = (count: number) => {
    for (let n = 0; n < count; n++) seed(`event${n}`, 9);
  };

  /** The most zone calculations between one turn of the event loop and the next. */
  function perTurn(): () => number {
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    let most = 0;
    let watching = true;
    const watch = () => {
      most = Math.max(most, spy.mock.calls.length);
      spy.mockClear();
      if (watching) setImmediate(watch);
    };
    setImmediate(watch);
    return () => {
      watching = false;
      return Math.max(most, spy.mock.calls.length);
    };
  }

  // Two times of each event, each written with two calculations.
  const ONE_SHARE = VIEWS_PER_TURN * 4;

  test('they are written out a share at a time, also for two reads at once', async () => {
    many(1000);
    const most = perTurn();
    const both = await Promise.all([list(), list()]);
    expect(most()).toBeLessThanOrEqual(ONE_SHARE);
    for (const response of both) {
      expect(events(response).map((one) => one.eventId)).toEqual(
        Array.from({ length: 1000 }, (_, n) => `event${n}`),
      );
    }
  });

  test('"stop" between two shares ends the read', async () => {
    many(1000);
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    const reading = list();
    await vi.waitFor(() => expect(spy).toHaveBeenCalled(), { interval: 1 });
    gate.stop('user');
    expect(await reading).toMatchObject({ status: 'failed', reason: 'stopped' });
    expect(spy.mock.calls.length).toBeLessThan(1000 * 4);
  });
});

describe('large calendar data is bounded, so that "stop" is not kept waiting', () => {
  const TOO_MUCH =
    'There is too much in your calendar for that range to read at once, so none is shown. Ask for a shorter range.';
  const long = (character: string) => character.repeat(MAX_TEXT + 1);
  const guests = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ email: `guest${i}@example.com` }));

  /** The turns of the event loop the gate asks for. */
  async function turnsOf(work: () => Promise<unknown>): Promise<number> {
    const turns = vi.spyOn(globalThis, 'setImmediate');
    await work();
    const count = turns.mock.calls.length;
    turns.mockRestore();
    return count;
  }

  test('a long text or guest list is shortened, and said to be', async () => {
    seed('a', 10, {
      summary: long('t'),
      description: long('d'),
      location: long('l'),
      attendees: [
        { email: 'x@example.com', displayName: 'n'.repeat(MAX_FIELD + 1) },
        ...guests(MAX_GUESTS),
      ],
    });
    const response = await list();
    expect(response).toMatchObject({ note: 'Some long texts or guest lists were shortened.' });
    const [one] = events(response);
    for (const [field, character] of [
      ['title', 't'],
      ['description', 'd'],
      ['location', 'l'],
    ] as const) {
      expect(one!.untrusted[field]).toBe(`${character.repeat(MAX_TEXT)} (shortened)`);
    }
    expect(one!.guestAddresses).toHaveLength(MAX_GUESTS);
    expect(one!.untrusted.guestNames).toEqual([`${'n'.repeat(MAX_FIELD)} (shortened)`]);
  });

  test('a text of just the longest length is whole, and nothing is said', async () => {
    seed('a', 10, { description: 'd'.repeat(MAX_TEXT) });
    const response = await list();
    expect(response).not.toHaveProperty('note');
    expect(events(response)[0]!.untrusted.description).toHaveLength(MAX_TEXT);
  });

  test('an ID too long to be one is left out', async () => {
    seed('a'.repeat(MAX_FIELD + 1), 10);
    expect(events(await list())[0]!.eventId).toBe('');
  });

  /** `count` events, `perPage` to a page. */
  function fill(count: number, perPage: number, extra: Partial<CalEvent>): void {
    calendar.pageSize = perPage;
    for (let n = 0; n < count; n++) seed(`e${n}`, 10, extra);
  }

  test.each(OPERATIONS)('%s ends once the texts of all pages are too much', async (name, args) => {
    const perPage = 10;
    fill(19 * perPage, perPage, { description: 'd'.repeat(MAX_TEXT) });
    const response = await gate.handle(name, args, ctx);
    expect(response).toMatchObject({ reason: 'internal_error', message: TOO_MUCH });
    expect(response).not.toHaveProperty('result');
    // No page after the one that passed the bound.
    expect(calendar.requests).toHaveLength(Math.ceil(MAX_READ_CHARS / (perPage * MAX_TEXT)));
    expect(entries().at(-1)).toMatchObject({ result: 'too_much_to_read' });
  });

  test.each(OPERATIONS)('%s ends once the guests of all pages are too many', async (name, args) => {
    fill(15, 1, { attendees: guests(MAX_READ_ITEMS / 10) });
    const response = await gate.handle(name, args, ctx);
    expect(response).toMatchObject({ reason: 'internal_error', message: TOO_MUCH });
    expect(calendar.requests).toHaveLength(10);
  });

  test('a list that would be too long to send is refused, though free time is found', async () => {
    const count = Math.ceil(MAX_LIST_BYTES / MAX_TEXT) + 1;
    expect(count * MAX_TEXT).toBeLessThan(MAX_READ_CHARS);
    fill(count, 10, { description: 'd'.repeat(MAX_TEXT) });
    expect(await list()).toMatchObject({ reason: 'internal_error', message: TOO_MUCH });
    expect(await gate.handle('find_free_time', FIND, ctx)).toMatchObject({ status: 'ok' });
  });

  test('the longest list is one that the client of the MCP SDK still takes', async () => {
    // Control characters take the most room: six bytes each, and seven once escaped again.
    const description = '\u0001'.repeat(MAX_TEXT);
    const count = Math.floor(MAX_LIST_BYTES / (7 * MAX_TEXT));
    fill(count, 5, { description });
    const response = await list();
    expect(events(response)).toHaveLength(count);
    const text = JSON.stringify(response);
    const message = serializeMessage({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text }], isError: false },
    });
    expect(Buffer.byteLength(message)).toBeLessThan(STDIO_DEFAULT_MAX_BUFFER_SIZE);
    seed('one-more', 11, { description });
    expect(await list()).toMatchObject({ message: TOO_MUCH });
  });

  test('large events are written out a few in each turn', async () => {
    const description = 'd'.repeat(MAX_TEXT);
    for (let n = 0; n < 40; n++) seed(`e${n}`, 10, { description });
    // 4 MB, and at most about half a megabyte in one turn.
    expect(await turnsOf(list)).toBeGreaterThanOrEqual(7);
  });

  test.each(OPERATIONS)('%s works out many times in several turns', async (name, args) => {
    for (let n = 0; n < 2000; n++) seed(`e${n}`, 10);
    const few = await turnsOf(() => gate.handle(name, args, ctx));
    // One for each 500, besides those there were before.
    expect(few).toBeGreaterThanOrEqual(name === 'list_events' ? 20 + 3 : 3);
  });

  test('"stop" between two turns ends the work on the events', async () => {
    let live = true;
    const operation = {
      assertLive: () => {
        if (!live) throw new Error('stopped');
      },
    } as Operation;
    const used = vi.fn(() => (live = false));
    const events = Array.from({ length: 2000 }, () => ({}) as CalEvent);
    await expect(inTurns(operation, events, used)).rejects.toThrow('stopped');
    expect(used).toHaveBeenCalledTimes(500);
  });

  test('the guests beyond those that are listed still count for being solo', async () => {
    const self = Array.from({ length: MAX_GUESTS }, () => ({
      email: 'me@example.com',
      self: true,
    }));
    seed('a', 10, {
      organizer: { self: true },
      attendees: [...self, { email: 'sam@example.com' }],
    });
    expect(events(await list())[0]!.solo).toBe(false);
  });

  test('a time zone too long to be one leaves the time unread', async () => {
    const start = { dateTime: '2026-03-09T10:00:00-07:00', timeZone: 'z'.repeat(65) };
    seed('a', 10, { start });
    const listEvents = async () => ({ events: calendar.events() });
    gate = build({ calendar: Object.assign(Object.create(calendar), { listEvents }) });
    expect(events(await list())[0]).toMatchObject({ start: '', busy: true });
  });

  test('a time too long to be one is not parsed', async () => {
    const start = { dateTime: `2026-03-09T10:00:00.${'0'.repeat(100)}-07:00` };
    seed('a', 10, { start });
    const listEvents = async () => ({ events: calendar.events() });
    gate = build({ calendar: Object.assign(Object.create(calendar), { listEvents }) });
    expect(events(await list())[0]).toMatchObject({ start: '', busy: true });
  });
});
