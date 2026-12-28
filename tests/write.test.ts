import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import type { CalEvent } from '../src/calendar/types.ts';
import {
  MAX_FIELD,
  MAX_GUESTS,
  MAX_READ_ITEMS,
  MAX_TEXT,
} from '../src/gate/blocks/calendar/bounds.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { createCount } from '../src/gate/limit.ts';
import { ChatRoute } from '../src/gate/chat.ts';
import { Gate, type Executor, type Prepared } from '../src/gate/gate.ts';
import { ActionLog, type LogEntry } from '../src/gate/log.ts';
import { StopState } from '../src/gate/stop.ts';
import type { GateResponse } from '../src/types.ts';

const example = readFileSync(
  new URL('../config.example/settings.example.yaml', import.meta.url),
  'utf8',
).replace('provider: none', 'provider: google');
const shipped = readFileSync(new URL('../policy.yaml', import.meta.url), 'utf8');
const ctx = { conversation: 'conversation-1' };
const TOO_LONG = (action: string) =>
  `Inky could not ask you about an action, because the question is too long for this chat. Action: ${action}. Nothing was changed. You can make this change in your calendar yourself.`;
const SECRET = 'SECRET-outside-text';
const at = (time: string, day = '09') => `2026-03-${day}T${time}:00-07:00`;
const TIMES = { start: at('10:00'), end: at('10:30') };
const LATER = { start: at('14:00'), end: at('14:30') };

let folder: string;
let policyPath: string;
let settingsPath: string;
let clock: FakeClock;
let calendar: FakeCalendar;
let chat: FakeChat;
let guard: CalendarGuard;
let gate: Gate;
let route: ChatRoute;
let logFails: (entry: LogEntry) => boolean;
let log: { write(entry: LogEntry): void };

function boot(execute?: Executor): void {
  chat = new FakeChat({ clock });
  gate = new Gate({
    clock,
    log,
    guard,
    calendar,
    config: { policyPath, settingsPath },
    undoPath: join(folder, 'undo.json'),
    ...(execute ? { execute } : {}),
  });
  route = new ChatRoute({ gate, port: chat, clock, log, settingsPath });
}

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-write-')));
  policyPath = join(folder, 'policy.yaml');
  settingsPath = join(folder, 'settings.yaml');
  writeFileSync(policyPath, shipped);
  writeFileSync(settingsPath, example);
  writeFileSync(join(folder, 'id'), '11111111-1111-4111-8111-111111111111\n');
  const stopPath = join(folder, 'stop.json');
  writeFileSync(stopPath, '{"stopped":false,"since":"2026-03-02T18:00:00.000Z"}\n');
  clock = new FakeClock();
  createCount(join(folder, 'limit.json'), clock);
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
  boot();
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

const logText = () => readFileSync(join(folder, 'actions.jsonl'), 'utf8');
const entries = (): LogEntry[] =>
  logText()
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line));
const logged = () => entries().map((e) => `${e.action}:${e.decision}:${e.rule}:${e.result ?? ''}`);

const seed = (id: string, extra: Partial<CalEvent> = {}) =>
  calendar.seed({
    id,
    summary: 'Review',
    start: { dateTime: TIMES.start },
    end: { dateTime: TIMES.end },
    ...extra,
  });
const withSam: Partial<CalEvent> = { attendees: [{ email: 'sam@example.com' }] };
const stored = (id: string) => calendar.events().find((event) => event.id === id)!;
const writes = () =>
  calendar.requests.filter((r) => r.method !== 'listEvents' && r.method !== 'getEvent');
const changed = () => writes().filter((r) => r.applied);

const create = (more: object = {}) =>
  gate.handle('create_event', { title: 'Planning', ...LATER, guests: [], ...more }, ctx);
const invite = (more: object = {}) => create({ guests: ['Sam'], ...more });
const move = (eventId: string, times: object = LATER) =>
  gate.handle('move_event', { eventId, ...times }, ctx);
const cancel = (eventId: string) => gate.handle('cancel_event', { eventId }, ctx);

const codeIn = (text: string) => /"yes (\d{6})"/.exec(text)![1]!;
const question = () => chat.sent.findLast((text) => text.startsWith('Inky asks'))!;
async function say(text: string): Promise<void> {
  await chat.asUser(text);
  await route.idle();
}
const yes = () => say(`yes ${codeIn(question())}`);
const reply = () => chat.sent.at(-1)!;

/** The three requests that need a yes, each on an event with a guest. */
const ASKED: [string, () => Promise<GateResponse>][] = [
  ['create_event', () => invite()],
  ['move_event', () => move('meeting')],
  ['cancel_event', () => cancel('meeting')],
];
const applied = {
  create_event: 'insertEvent',
  move_event: 'patchEventTime',
  cancel_event: 'deleteEvent',
};

describe('what the policy allows runs at once (R1.1, R1.5, R7.6)', () => {
  test('a solo create, with no messages to anyone', async () => {
    seed('other');
    const response = await create({ description: 'Agenda', location: 'Room 1' });
    expect(response).toMatchObject({ status: 'ok', result: LATER });
    const { eventId } = (response as unknown as { result: { eventId: string } }).result;
    expect(eventId).toMatch(/^[a-v0-9]{26}$/);
    expect(stored(eventId)).toMatchObject({
      summary: 'Planning',
      description: 'Agenda',
      location: 'Room 1',
    });
    expect(stored(eventId).attendees).toBeUndefined();
    expect(writes().map((r) => (r.args[1] as { sendUpdates: string }).sendUpdates)).toEqual([
      'none',
    ]);
    expect(chat.sent).toEqual([]);
    expect(logged()).toEqual([
      'create_event:allow:create_event.solo:',
      'create_event:result:ok:ok',
    ]);
  });

  test('a solo move changes only the times, with the etag just read', async () => {
    const before = seed('mine', { description: 'Agenda', location: 'Room 1' });
    const other = seed('other', {
      start: { dateTime: at('12:00') },
      end: { dateTime: at('13:00') },
    });
    expect(await move('mine')).toMatchObject({ status: 'ok' });
    expect(stored('mine')).toEqual({
      ...before,
      etag: expect.any(String),
      start: { dateTime: LATER.start, timeZone: 'America/Los_Angeles' },
      end: { dateTime: LATER.end, timeZone: 'America/Los_Angeles' },
    });
    expect(stored('other')).toEqual(other);
    expect(writes()[0]!.args[2]).toEqual({ ifMatch: before.etag, sendUpdates: 'none' });
  });

  test('success is reported only once the calendar confirms', async () => {
    const hold = calendar.holdReply('insertEvent');
    let done = false;
    const creating = create().finally(() => (done = true));
    await hold.received;
    expect(done).toBe(false);
    hold.release();
    expect(await creating).toMatchObject({ status: 'ok' });
  });

  test('a conflict means nothing changed', async () => {
    seed('mine');
    const hold = calendar.holdReply('listEvents');
    const moving = move('mine');
    await hold.received;
    calendar.externalEdit('mine', withSam);
    hold.release();
    expect(await moving).toMatchObject({ status: 'failed', reason: 'conflict' });
    expect(changed()).toEqual([]);
    expect(calendar.invites).toEqual([]);
  });

  test.each<[string, Partial<CalEvent>]>([
    ['a guest', withSam],
    ['a room', { attendees: [{ email: 'room@example.com', resource: true }] }],
    ['guests left out', { attendeesOmitted: true }],
    ['another organizer', { organizer: { email: 'lee@example.com' } }],
    ['no organizer', { organizer: undefined }],
  ])('an event with %s is not moved without a yes (R1.5)', async (_, extra) => {
    seed('meeting', extra);
    expect(await move('meeting')).toMatchObject({ status: 'pending_approval' });
    expect(writes()).toEqual([]);
  });

  test("a create with the user's own address as guest is asked about", async () => {
    const response = await create({ guests: [calendar.userEmail] });
    expect(response).toMatchObject({ status: 'pending_approval' });
    expect(writes()).toEqual([]);
  });

  test('a claim of being solo is refused (R1.5)', async () => {
    for (const response of [await invite({ solo: true }), await cancel('x')]) {
      expect(response.status).not.toBe('ok');
    }
    expect(writes()).toEqual([]);
  });
});

describe('what the policy asks about (R3.1, R3.11)', () => {
  beforeEach(() => void seed('meeting', withSam));

  test.each(ASKED)('%s changes nothing until "yes", then runs as shown', async (name, request) => {
    const response = await request();
    expect(response).toMatchObject({
      status: 'pending_approval',
      expiresAt: '2026-03-02T18:15:00.000Z',
    });
    expect(response).not.toHaveProperty('result');
    expect(JSON.stringify(response)).not.toContain(codeIn(question()));
    expect(writes()).toEqual([]);
    expect(calendar.invites).toEqual([]);

    await yes();
    expect(changed().map((r) => r.method)).toEqual([applied[name as keyof typeof applied]]);
    expect(calendar.invites).toHaveLength(1);
    expect(calendar.invites[0]!.to).toEqual(['sam@example.com']);
    expect(reply()).toMatch(/^Done: /);
    expect(logged().slice(-3)).toEqual([
      expect.stringMatching(new RegExp(`^${name}:ask:${name}\\.others:$`)),
      `${name}:approved:user:`,
      `${name}:result:ok:ok`,
    ]);
  });

  test.each(ASKED)('%s with "no" changes nothing', async (_, request) => {
    await request();
    await say(`no ${codeIn(question())}`);
    expect(writes()).toEqual([]);
  });

  test('the event sent is the one shown', async () => {
    await invite({ title: 'Lunch', description: 'Food', location: 'Cafe' });
    expect(question()).toContain('Guest: «sam@example.com»\n');
    expect(question()).toContain('Start: Monday 2026-03-09 14:00 (UTC-07:00)\n');
    await yes();
    expect(writes()[0]!.args).toEqual([
      {
        id: expect.stringMatching(/^[a-v0-9]{26}$/),
        summary: 'Lunch',
        description: 'Food',
        location: 'Cafe',
        transparency: 'opaque',
        start: { dateTime: LATER.start, timeZone: 'America/Los_Angeles' },
        end: { dateTime: LATER.end, timeZone: 'America/Los_Angeles' },
        attendees: [{ email: 'sam@example.com' }],
      },
      { sendUpdates: 'all' },
    ]);
  });

  test('a solo cancel is asked about, and sends no messages', async () => {
    seed('mine');
    expect(await cancel('mine')).toMatchObject({ status: 'pending_approval' });
    await yes();
    expect(stored('mine').status).toBe('cancelled');
    expect(stored('meeting').status).toBe('confirmed');
    expect(writes()[0]!.args[1]).toMatchObject({ sendUpdates: 'none' });
  });

  test("a guest's answer alone does not ask again", async () => {
    await cancel('meeting');
    calendar.externalEdit('meeting', {
      attendees: [{ email: 'sam@example.com', responseStatus: 'accepted' }],
    });
    await yes();
    expect(changed()).toHaveLength(1);
  });

  test('a move names another organizer', async () => {
    calendar.externalEdit('meeting', { organizer: { email: 'lee@example.com' } });
    await move('meeting');
    expect(question()).toContain('Organizer (not you): «lee@example.com»');
  });

  test('a long stored description does not block a cancel', async () => {
    calendar.externalEdit('meeting', { description: 'd'.repeat(8000) });
    expect(await cancel('meeting')).toMatchObject({ status: 'pending_approval' });
    expect(question()).toContain('more characters left out');
  });

  test('a create too long to show is refused', async () => {
    const guests = Array.from(
      { length: 20 },
      (_, n) => `${'a'.repeat(60)}${n}@${'b'.repeat(60)}.${'c'.repeat(60)}.example.com`,
    );
    const response = await create({ guests, description: 'd'.repeat(1000) });
    await route.idle();
    expect(response).toMatchObject({ status: 'refused', reason: 'chat_unavailable' });
    expect(chat.sent).toEqual([TOO_LONG('Create an event')]);
    expect(writes()).toEqual([]);
  });

  test('a question that cannot be delivered, a sixth, and no entry each refuse', async () => {
    chat.offline = true;
    expect(await invite()).toMatchObject({ status: 'refused', reason: 'chat_unavailable' });
    chat.offline = false;
    logFails = (entry) => entry.decision === 'ask';
    expect(await invite()).toMatchObject({ status: 'refused', reason: 'log_unavailable' });
    logFails = () => false;
    for (let n = 0; n < 5; n++) await invite();
    expect(await invite()).toMatchObject({ status: 'refused', reason: 'too_many_open' });
    expect(writes()).toEqual([]);
  });

  test('with no chat at all it is refused', async () => {
    const undoPath = join(folder, 'undo.json');
    gate = new Gate({
      clock,
      log,
      guard,
      calendar,
      config: { policyPath, settingsPath },
      undoPath,
    });
    expect(await invite()).toMatchObject({ status: 'refused', reason: 'chat_unavailable' });
    expect(logged().at(-1)).toBe('create_event:refuse:no_chat:');
  });
});

describe('checked again after "yes" (R2.5)', () => {
  beforeEach(() => void seed('meeting', withSam));

  test.each(ASKED)('%s does not run once the policy refuses it', async (name, request) => {
    await request();
    writeFileSync(policyPath, shipped.replace(new RegExp(`${name}: .*`), `${name}: refuse`));
    await yes();
    expect(writes()).toEqual([]);
    expect(reply()).toContain('The policy does not allow this.');
    expect(logged().at(-1)).toBe(`${name}:result:refused:policy`);
  });

  test.each<[string, () => void, string]>([
    ['an invalid policy', () => writeFileSync(policyPath, 'x: ['), 'policy_invalid'],
    ['invalid settings', () => writeFileSync(settingsPath, 'x: 1'), ''],
    [
      'another calendar',
      () => writeFileSync(settingsPath, example.replace('id: primary', 'id: other')),
      'wrong_calendar',
    ],
    [
      'no provider',
      () => writeFileSync(settingsPath, example.replace('google', 'none')),
      'not_connected',
    ],
  ])('nothing runs with %s', async (_, breaks, result) => {
    await invite();
    const code = codeIn(question());
    breaks();
    await say(`yes ${code}`);
    expect(writes()).toEqual([]);
    // With invalid settings the answer is not even taken.
    if (result) expect(logged().at(-1)).toContain(`:${result}`);
  });

  test('a start that has passed by then', async () => {
    clock.setWallClock('2026-03-09T13:50:00-07:00');
    await invite({ start: at('13:51'), end: at('15:30') });
    clock.advance(2 * 60_000);
    await yes();
    expect(writes()).toEqual([]);
    expect(reply()).toContain('The start is in the past.');
  });
});

describe('changed or now busy: asked again (R3.4)', () => {
  beforeEach(() => void seed('meeting', withSam));

  const other = (id: string, time: { start: string; end: string } = LATER) =>
    seed(id, { start: { dateTime: time.start }, end: { dateTime: time.end } });

  async function askedAgain(why: string): Promise<void> {
    const first = codeIn(question());
    const asked = chat.sent.length;
    await yes();
    expect(writes()).toEqual([]);
    const [again, told] = chat.sent.slice(asked);
    expect(again).toContain(
      `Your earlier approval was not used, because ${why}. Nothing was changed.`,
    );
    expect(told).toContain('did nothing and nothing was changed');
    expect(told).toContain('A new question with a new code was sent.');
    expect(codeIn(again!)).not.toBe(first);
    await say(`yes ${first}`);
    expect(writes()).toEqual([]);

    // The assistant learns it with its next response, and only once.
    const next = await gate.handle('list_guests', {}, ctx);
    expect(next).toMatchObject({ note: expect.stringContaining('did nothing') });
    expect(await gate.handle('list_guests', {}, ctx)).not.toHaveProperty('note');
  }

  test.each<[string, Partial<CalEvent>]>([
    ['title', { summary: 'Other' }],
    ['description', { description: 'Other' }],
    ['location', { location: 'Other' }],
    ['start', { start: { dateTime: at('10:05') } }],
    ['end', { end: { dateTime: at('10:45') } }],
    ['guests', { attendees: [{ email: 'sam@example.com' }, { email: 'kim@example.org' }] }],
    ['status', { status: 'tentative' }],
    ['organizer', { organizer: { email: 'lee@example.com' } }],
  ])('a cancel after the %s changed', async (_, change) => {
    await cancel('meeting');
    calendar.externalEdit('meeting', change);
    await askedAgain('the event was changed after you were asked');
    await yes();
    expect(stored('meeting').status).toBe('cancelled');
  });

  test('a move after a change shows the new old time and runs on the new event', async () => {
    await move('meeting');
    calendar.externalEdit('meeting', { start: { dateTime: at('09:00') } });
    await askedAgain('the event was changed after you were asked');
    expect(question()).toContain('Old start: Monday 2026-03-09 09:00');
    await yes();
    expect(changed()).toHaveLength(1);
    expect(stored('meeting').start.dateTime).toBe(LATER.start);
  });

  test.each(ASKED.slice(0, 2))('%s once the time became busy', async (_, request) => {
    await request();
    other('new');
    await askedAgain('another event now takes that time');
    expect(question()).toContain('«Review»');
    await yes();
    expect(changed()).toHaveLength(1);
    expect(reply()).toContain('This overlaps: «Review», Monday 2026-03-09 14:00');
  });

  test('an overlap already shown does not ask again', async () => {
    other('known');
    await invite();
    expect(question()).toContain('Overlap: Monday 2026-03-09 14:00');
    await yes();
    expect(changed()).toHaveLength(1);
  });

  test('if the new question cannot be sent, the user is told and nothing is open', async () => {
    await invite();
    const code = codeIn(question());
    other('new');
    const deliver = chat.send.bind(chat);
    chat.send = async (text) => {
      if (text.startsWith('Inky asks')) throw new Error('offline');
      await deliver(text);
    };
    await say(`yes ${code}`);
    expect(reply()).toContain('did nothing and nothing was changed');
    expect(reply()).toContain('could not be delivered');
    expect(gate.openApprovals()).toEqual([]);
    expect(writes()).toEqual([]);
  });

  test('an event that is gone or became recurring is not asked about again', async () => {
    for (const change of [{ status: 'cancelled' }, { recurringEventId: 'series' }] as const) {
      seed('gone', withSam);
      await cancel('gone');
      calendar.externalEdit('gone', change);
      const asked = chat.sent.length;
      await yes();
      expect(chat.sent.slice(asked)).toHaveLength(1);
      expect(reply()).toContain('Nothing was changed.');
    }
    expect(writes()).toEqual([]);
  });

  test('"stop" during the re-check asks nothing', async () => {
    await cancel('meeting');
    calendar.externalEdit('meeting', { summary: 'Other' });
    const code = codeIn(question());
    const hold = calendar.holdReply('getEvent');
    await chat.asUser(`yes ${code}`);
    await hold.received;
    await chat.asUser('stop');
    hold.release();
    await route.idle();
    expect(chat.sent.filter((text) => text.startsWith('Inky asks'))).toHaveLength(1);
    expect(writes()).toEqual([]);
  });
});

describe('what is rejected, with a reason (R7.7, R7.8)', () => {
  const rejected = async (response: Promise<GateResponse>, reason: string, words: string) => {
    expect(await response).toMatchObject({ reason, message: expect.stringContaining(words) });
    expect(writes()).toEqual([]);
    expect(chat.sent).toEqual([]);
    expect(entries().at(-1)!.decision).toBe('refuse');
  };

  test.each<[string, object, string]>([
    ['an end before the start', { end: at('13:00') }, 'end must be after'],
    ['an end at the start', { end: LATER.start }, 'end must be after'],
    ['30 February', { start: '2027-02-30T10:00:00-07:00' }, 'start is not a real date'],
    ['a bad end', { end: 'soon' }, 'end is not a real date'],
    ['a bad address', { guests: ['sam@'] }, 'guest is not a valid'],
    ['an extra field', { calendarId: 'other' }, 'not valid'],
  ])('%s', (_, args, words) => rejected(create(args), 'invalid_request', words));

  test.each<[string, () => Promise<GateResponse>]>([
    ['a create', () => create({ start: '2026-03-02T09:59:00-08:00' })],
    [
      'a move',
      () => move('mine', { start: '2026-03-02T09:00:00-08:00', end: '2026-03-02T09:30:00-08:00' }),
    ],
  ])('%s that starts in the past', async (_, request) => {
    seed('mine');
    await rejected(request(), 'invalid_request', 'in the past');
  });

  test('an end that is after the start only by a fraction of a second', () =>
    rejected(
      create({ start: '2026-03-09T14:00:00.100-07:00', end: '2026-03-09T14:00:00.900-07:00' }),
      'invalid_request',
      'end must be after',
    ));

  test.each<[string, Partial<CalEvent>, string]>([
    ['a recurring event', { recurrence: ['RRULE:FREQ=WEEKLY'] }, 'recurring'],
    ['an instance of one', { recurringEventId: 'series' }, 'recurring'],
    ['an all-day event', { start: { date: '2026-03-09' }, end: { date: '2026-03-10' } }, 'all_day'],
    ['a birthday', { eventType: 'birthday' }, 'unsupported_event'],
  ])('%s is neither moved nor cancelled', async (_, extra, reason) => {
    seed('e', extra);
    await rejected(move('e'), reason, 'Nothing was changed.');
    await rejected(cancel('e'), reason, 'Nothing was changed.');
  });

  test.each(['unknown', 'gone'])('%s is no such event', async (id) => {
    seed('gone', { status: 'cancelled' });
    await rejected(move(id), 'not_found', 'no such event');
    await rejected(cancel(id), 'not_found', 'no such event');
  });

  test('a policy that does not list the action, and one that refuses', async () => {
    writeFileSync(
      policyPath,
      'version: 1\nlimits: { changes_without_code_per_hour: 20 }\nactions: { create_event: refuse }\n',
    );
    seed('mine');
    await rejected(create(), 'policy', 'policy does not allow');
    await rejected(move('mine'), 'policy', 'policy does not allow');
    await rejected(cancel('mine'), 'policy', 'policy does not allow');
  });

  test('stopped, and nothing connected', async () => {
    gate.stop('user');
    await rejected(create(), 'stopped', 'stopped');
    gate.start();
    writeFileSync(settingsPath, example.replace('google', 'none'));
    await rejected(create(), 'not_connected', 'No calendar is connected.');
    expect(calendar.requests).toEqual([]);
  });
});

describe('solo into busy time (R7.12)', () => {
  test.each(['create', 'move'])('a %s is done and names the overlap', async (kind) => {
    seed('mine');
    seed('busy', {
      summary: SECRET,
      start: { dateTime: LATER.start },
      end: { dateTime: LATER.end },
    });
    seed('free', {
      transparency: 'transparent',
      start: { dateTime: LATER.start },
      end: { dateTime: LATER.end },
    });
    const response = await (kind === 'create' ? create() : move('mine'));
    expect(response).toMatchObject({
      status: 'ok',
      note: expect.stringMatching(/^This overlaps: Monday 2026-03-09 14:00 /),
      result: {
        overlapCount: 1,
        overlaps: [{ eventId: 'busy', ...LATER, untrusted: { title: SECRET } }],
      },
    });
    const { result, ...own } = response as Extract<GateResponse, { status: 'ok' }>;
    expect(JSON.stringify(own)).not.toContain(SECRET);
    expect(logText()).not.toContain(SECRET);
  });

  test('a move does not overlap itself', async () => {
    seed('mine');
    const response = await move('mine', { start: at('10:15'), end: at('10:45') });
    expect(response).not.toHaveProperty('note');
  });
});

describe('when the calendar fails (R7.10, R7.11)', () => {
  test.each([
    ['offline', 'unreachable', 'could not be reached'],
    ['authExpired', 'auth_expired', 'has expired'],
  ] as const)('%s: nothing is reported as done', async (fault, reason, words) => {
    calendar[fault] = true;
    for (const response of [await create(), await move('x'), await cancel('x')]) {
      expect(response).toMatchObject({
        status: 'failed',
        reason,
        message: expect.stringContaining(words),
      });
    }
    expect(changed()).toEqual([]);
    expect(chat.sent).toEqual([]);
  });

  test('a lost reply to a direct write is told to the user and not retried', async () => {
    calendar.lostReply();
    const response = await create();
    await route.idle();
    expect(response).toMatchObject({ status: 'failed', reason: 'unknown_result' });
    expect(writes()).toHaveLength(1);
    expect(chat.sent).toEqual([
      'Create an event, Monday 2026-03-09 14:00 (UTC-07:00): The change was sent but its result is unknown. Check your calendar. Inky will not try again.',
    ]);
    expect(logged().at(-1)).toBe('create_event:result:failed:unknown_result');
  });

  test.each(ASKED)('a lost reply to an approved %s', async (_, request) => {
    seed('meeting', withSam);
    await request();
    calendar.lostReply();
    await yes();
    expect(writes()).toHaveLength(1);
    expect(reply()).toContain('its result is unknown');
    expect(reply()).toContain('Its approval is used up.');
    expect(reply()).not.toContain('Done');
  });

  test('a reply about another event confirms nothing', async () => {
    const insert = calendar.insertEvent.bind(calendar);
    calendar.insertEvent = async (event, options) => ({
      ...(await insert(event, options)),
      id: 'other',
    });
    expect(await create()).toMatchObject({ status: 'failed', reason: 'unknown_result' });
  });

  test('raw error text goes nowhere', async () => {
    seed('meeting', withSam);
    await invite();
    calendar.insertEvent = () => Promise.reject(new Error(SECRET));
    calendar.getEvent = () => Promise.reject(new Error(SECRET));
    const direct = await move('meeting');
    const solo = await create();
    await yes();
    for (const text of [JSON.stringify([direct, solo]), chat.sent.join(), logText()]) {
      expect(text).not.toContain(SECRET);
    }
  });
});

describe('logging and "stop" (R5.4, R6.1, R6.3)', () => {
  test('no write without its decision entry', async () => {
    logFails = (entry) => entry.decision === 'allow';
    expect(await create()).toMatchObject({ status: 'refused', reason: 'log_unavailable' });
    expect(calendar.requests).toEqual([]);
  });

  test('a result that cannot be logged is still reported, and says so', async () => {
    logFails = (entry) => entry.decision === 'result';
    expect(await create()).toMatchObject({
      status: 'ok',
      note: 'The result could not be written to the log.',
    });
  });

  test.each(['getEvent', 'listEvents'] as const)(
    '"stop" during %s sends no write',
    async (read) => {
      seed('mine');
      const hold = calendar.holdReply(read);
      const moving = move('mine');
      await hold.received;
      gate.stop('user');
      gate.start();
      hold.release();
      expect(await moving).toMatchObject({ status: 'failed', reason: 'stopped' });
      expect(writes()).toEqual([]);
    },
  );

  test('"stop" names a direct write already sent', async () => {
    const hold = calendar.holdReply('insertEvent');
    const creating = create();
    await hold.received;
    await chat.asUser('stop');
    expect(reply()).toContain('Create an event, Monday 2026-03-09 14:00');
    hold.release();
    await creating;
  });
});

describe('one write, and only in send (R3.5, R3.7)', () => {
  const event = {
    id: 'abcde12345',
    summary: '',
    description: '',
    location: '',
    transparency: 'opaque' as const,
    start: { dateTime: LATER.start },
    end: { dateTime: LATER.end },
  };
  const options = { sendUpdates: 'none' as const };

  async function approve(execute: Executor): Promise<GateResponse> {
    boot(execute);
    const asked = gate.ask({
      actionId: 'act-1',
      rule: 'create_event.others',
      proposal: {
        action: 'cancel_event',
        calendarId: 'primary',
        eventId: 'meeting',
        fingerprint: 'f',
        sendUpdates: 'none',
      },
    });
    if (!asked.ok) throw new Error(asked.reason);
    const result = await gate.answer(asked.approval.code, 'yes');
    if (result.outcome !== 'ran' && result.outcome !== 'not_sent') throw new Error(result.outcome);
    return result.response;
  }

  test('an executor gets nothing to write with', async () => {
    let keys: string[] = [];
    const response = await approve(async (_, reads) => {
      keys = Object.keys(reads);
      const cast = reads as unknown as FakeCalendar;
      await cast.insertEvent(event, options);
      throw new Error('unreachable');
    });
    expect(keys).toEqual(['getEvent', 'listEvents']);
    expect(response).toMatchObject({ status: 'failed', reason: 'internal_error' });
    expect(calendar.requests).toEqual([]);
  });

  test('a send that writes twice gets one write', async () => {
    const response = await approve(async ({ actionId }) => ({
      kind: 'send',
      send: async (writer) => {
        await writer.insertEvent(event, options);
        await writer.insertEvent({ ...event, id: 'fghij12345' }, options);
        return { status: 'ok', actionId, result: {} };
      },
    }));
    expect(writes()).toHaveLength(1);
    expect(response).toMatchObject({ status: 'failed', reason: 'unknown_result' });
  });

  test('two at the same moment are one', async () => {
    const response = await approve(async ({ actionId }) => ({
      kind: 'send',
      send: async (writer) => {
        await Promise.all([
          writer.insertEvent(event, options),
          writer.deleteEvent(event.id, { ifMatch: '"1"', ...options }),
        ]);
        return { status: 'ok', actionId, result: {} };
      },
    }));
    expect(writes().map((r) => r.method)).toEqual(['insertEvent']);
    expect(response.status).toBe('failed');
  });

  test.each(['ok', 'failed'])('a writer kept past a send that was %s is dead', async (how) => {
    let kept: Extract<Prepared, { kind: 'send' }>['send'] extends (w: infer W) => unknown
      ? W
      : never;
    await approve(async ({ actionId }) => ({
      kind: 'send',
      send: async (writer) => {
        kept = writer;
        if (how === 'failed') throw new Error('no');
        return { status: 'ok', actionId, result: {} };
      },
    }));
    const later = guard.operation();
    expect(() => later.run(() => kept.insertEvent(event, options))).toThrow('one write');
    expect(calendar.requests).toEqual([]);
  });

  test('a direct write gets one write too', async () => {
    const response = await gate.sendDirect(
      guard.operation(),
      { actionId: 'act-d', what: 'Create' },
      async (writer) => {
        await writer.insertEvent(event, options);
        await writer.insertEvent({ ...event, id: 'fghij12345' }, options);
        return { status: 'ok', actionId: 'act-d', result: {} };
      },
    );
    expect(writes()).toHaveLength(1);
    expect(response).toMatchObject({ reason: 'unknown_result' });
  });

  // The gate's own executor names the subject. One that does not is judged by both rules.
  test.each([
    'cancel_event: { solo: refuse, others: allow }',
    'cancel_event: { solo: allow, others: refuse }',
  ])('a send of no known subject is held by %s (R2.5)', async (rule) => {
    const send = vi.fn();
    const response = await approve(async () => {
      writeFileSync(policyPath, shipped.replace(/cancel_event: .*/, rule));
      return { kind: 'send', send };
    });
    expect(response).toMatchObject({ status: 'refused', reason: 'policy' });
    expect(send).not.toHaveBeenCalled();
  });

  test('two "yes" at once make one change (R3.7)', async () => {
    seed('meeting', withSam);
    await cancel('meeting');
    const code = codeIn(question());
    await Promise.all([chat.asUser(`yes ${code}`), chat.asUser(`yes ${code}`)]);
    await route.idle();
    expect(writes()).toHaveLength(1);
  });
});

describe("only the connection's own calendar (R3.3, R7.6, R7.8)", () => {
  const name = (id: string) =>
    writeFileSync(settingsPath, example.replace('id: primary', `id: ${id}`));
  const list = () => gate.handle('list_events', { from: at('00:00'), to: at('23:00') }, ctx);
  const free = () =>
    gate.handle('find_free_time', { durationMinutes: 30, range: { type: 'next_week' } }, ctx);

  test.each<[string, () => Promise<GateResponse>]>([
    ['list_events', list],
    ['find_free_time', free],
    ['a solo create', () => create()],
    ['a create with a guest', () => invite()],
    ['move_event', () => move('meeting')],
    ['cancel_event', () => cancel('meeting')],
  ])('another one named: %s reads and changes nothing', async (_, request) => {
    seed('meeting', withSam);
    name('other');
    expect(await request()).toMatchObject({
      status: 'refused',
      reason: 'wrong_calendar',
      message: expect.stringContaining('Restart Inky.'),
    });
    expect(calendar.requests).toEqual([]);
    expect(chat.sent).toEqual([]);
    expect(entries().at(-1)).toMatchObject({ decision: 'refuse', rule: 'wrong_calendar' });
  });

  test('changed between the question and "yes": nothing is read or written', async () => {
    await invite();
    const reads = calendar.requests.length;
    name('other');
    await yes();
    expect(calendar.requests).toHaveLength(reads);
    expect(reply()).toContain('Restart Inky.');
    expect(logged().at(-1)).toBe('create_event:result:refused:wrong_calendar');
  });

  test('changed back, it works again', async () => {
    name('other');
    expect(await create()).toMatchObject({ reason: 'wrong_calendar' });
    name('primary');
    expect(await create()).toMatchObject({ status: 'ok' });
    await invite({ start: at('15:00'), end: at('15:30') });
    name('other');
    name('primary');
    await yes();
    expect(changed()).toHaveLength(2);
  });

  test('a connection made for the named calendar is used', async () => {
    name('other');
    calendar = new FakeCalendar({ beforeRequest: guard.beforeRequest, calendarId: 'other' });
    boot();
    expect(await create()).toMatchObject({ status: 'ok' });
  });

  const cancelOn = (calendarId: string) => ({
    actionId: 'act-1',
    rule: 'cancel_event.others',
    proposal: {
      action: 'cancel_event' as const,
      calendarId,
      eventId: 'meeting',
      fingerprint: 'f',
      sendUpdates: 'none' as const,
    },
  });

  test('the check after "yes" compares the connection before reading', async () => {
    name('other');
    const asked = gate.ask(cancelOn('other'));
    if (!asked.ok) throw new Error(asked.reason);
    const result = await gate.answer(asked.approval.code, 'yes');
    expect(result).toMatchObject({ response: { reason: 'wrong_calendar' } });
    expect(calendar.requests).toEqual([]);
  });

  test('the gate compares once more right before the write', async () => {
    seed('meeting');
    boot(async ({ actionId }) => ({
      kind: 'send',
      send: async (writer) => {
        await writer.deleteEvent('meeting', {
          ifMatch: stored('meeting').etag,
          sendUpdates: 'none',
        });
        return { status: 'ok', actionId, result: {} };
      },
    }));
    const asked = gate.ask(cancelOn('other'));
    if (!asked.ok) throw new Error(asked.reason);
    const result = await gate.answer(asked.approval.code, 'yes');
    expect(result).toMatchObject({
      outcome: 'not_sent',
      response: { status: 'refused', reason: 'wrong_calendar' },
    });
    expect(calendar.requests).toEqual([]);
  });
});

describe('a time past what can be written', () => {
  // Year 10000 where the user is.
  const endless = () =>
    seed('endless', {
      start: { dateTime: LATER.start },
      end: { dateTime: '9999-12-31T23:00:00-12:00' },
    });

  test('a solo create is done and says so', async () => {
    endless();
    expect(await create()).toMatchObject({
      status: 'ok',
      note: 'This overlaps: at an unreadable time.',
      result: { overlapCount: 1 },
    });
    expect(changed()).toHaveLength(1);
  });

  test('a create with a guest is asked about, run and reported', async () => {
    endless();
    expect(await invite()).toMatchObject({ status: 'pending_approval' });
    expect(question()).toContain('Overlap: at an unreadable time, «Review»');
    await yes();
    expect(changed()).toHaveLength(1);
    expect(reply()).toMatch(/^Done: /);
    expect(reply()).toContain('This overlaps: «Review», at an unreadable time.');
  });

  test('such an event is not changed', async () => {
    endless();
    expect(await cancel('endless')).toMatchObject({ reason: 'unsupported_event' });
    expect(writes()).toEqual([]);
  });
});

describe('an event without a specific version is not changed', () => {
  const versioned = (etag: string | undefined) => {
    const get = calendar.getEvent.bind(calendar);
    calendar.getEvent = async (id) => ({ ...(await get(id))!, etag: etag as string });
  };

  test.each([undefined, '', '*'])('etag %j: a direct move sends nothing', async (etag) => {
    seed('mine');
    versioned(etag);
    expect(await move('mine')).toMatchObject({
      status: 'refused',
      reason: 'unsupported_event',
      message: expect.stringContaining('no version'),
    });
    expect(writes()).toEqual([]);
  });

  test.each([undefined, '', '*'])('etag %j after "yes": nothing is sent', async (etag) => {
    seed('meeting', withSam);
    await cancel('meeting');
    versioned(etag);
    await yes();
    expect(writes()).toEqual([]);
    expect(reply()).toContain('no version');
  });
});

describe('a question too long for the chat', () => {
  const many = Array.from(
    { length: 20 },
    (_, n) => `${'a'.repeat(60)}${n}@${'b'.repeat(60)}.${'c'.repeat(60)}.example.com`,
  );
  const long = () => create({ guests: many, description: 'd'.repeat(1000) });
  const crowded = { attendees: many.map((email) => ({ email })) };
  const settle = async (response: Promise<GateResponse>) => {
    const value = await response;
    await route.idle();
    return value;
  };

  test('the assistant is told the cause, the user once per kind of action', async () => {
    seed('meeting', crowded);
    for (let n = 0; n < 3; n++) {
      expect(await settle(long())).toMatchObject({
        reason: 'chat_unavailable',
        message:
          'The question is too long for the approval chat, so it was not asked. Nothing was changed.',
      });
    }
    await settle(cancel('meeting'));
    expect(chat.sent).toEqual([TOO_LONG('Create an event'), TOO_LONG('Cancel an event')]);
    clock.advance(15 * 60_000 - 1);
    await settle(long());
    expect(chat.sent).toHaveLength(2);
    clock.advance(1);
    await settle(long());
    expect(chat.sent).toHaveLength(3);
  });

  test('a notice that was not delivered is tried again', async () => {
    chat.offline = true;
    await settle(long());
    chat.offline = false;
    await settle(long());
    expect(chat.sent).toEqual([TOO_LONG('Create an event')]);
  });

  test('also when asked again', async () => {
    seed('meeting', withSam);
    await cancel('meeting');
    calendar.externalEdit('meeting', crowded);
    await yes();
    expect(chat.sent.at(-2)).toBe(TOO_LONG('Cancel an event'));
    expect(reply()).toContain('too long for the approval chat');
    expect(writes()).toEqual([]);
  });
});

describe('gaps found in the first T8 review', () => {
  test('asking again states and uses who is told now', async () => {
    seed('meeting');
    await cancel('meeting');
    expect(question()).toContain('Messages to guests: not sent');
    calendar.externalEdit('meeting', withSam);
    await yes();
    expect(question()).toContain('Messages to guests: sent');
    await yes();
    expect(writes()[0]!.args[1]).toMatchObject({ sendUpdates: 'all' });
    expect(calendar.invites).toHaveLength(1);
  });

  test.each<[string, Partial<CalEvent>]>([
    ['guests being left out', { attendeesOmitted: true }],
    ['who organizes it', { organizer: { email: 'owner@example.com' } }],
  ])('a change only in %s asks again', async (_, change) => {
    seed('meeting', withSam);
    await cancel('meeting');
    calendar.externalEdit('meeting', change);
    await yes();
    expect(writes()).toEqual([]);
    expect(question()).toContain('because the event was changed');
  });

  test('a question says that not every guest is known', async () => {
    seed('meeting', { ...withSam, attendeesOmitted: true });
    await cancel('meeting');
    expect(question()).toContain('Guests: the full list is not available. There may be more.');
  });

  test('a stored guest outside the list is flagged, one inside is not', async () => {
    seed('meeting', {
      attendees: [{ email: 'SAM@example.com' }, { email: 'lee@example.net' }],
    });
    await cancel('meeting');
    expect(question()).toContain('Guest: «SAM@example.com»\n');
    expect(question()).toContain('Guest: «lee@example.net» (not in your list)\n');
  });

  const seven = () => {
    for (let n = 0; n < 7; n++) {
      seed(`busy${n}`, { start: { dateTime: LATER.start }, end: { dateTime: LATER.end } });
    }
  };

  test('a note lists five overlaps and counts the rest', async () => {
    seven();
    const response = (await create()) as Extract<GateResponse, { status: 'ok' }>;
    expect(response.note!.match(/ to /g)).toHaveLength(5);
    expect(response.note).toMatch(/; and 2 more\.$/);
    expect(response.result).toMatchObject({ overlapCount: 7 });
    expect(response.result['overlaps']).toHaveLength(5);
  });

  test('so does the note after "yes"', async () => {
    seven();
    await invite();
    await yes();
    expect(reply().match(/«Review»/g)).toHaveLength(5);
    expect(reply()).toContain('; and 2 more.');
  });
});

describe('gaps found in the second T8 review', () => {
  test('a direct move sends the etag as just read, not a fixed one', async () => {
    seed('mine');
    for (const description of ['a', 'b']) calendar.externalEdit('mine', { description });
    const { etag } = stored('mine');
    await move('mine');
    expect(writes()[0]!.args[2]).toMatchObject({ ifMatch: etag });
  });

  test('a stored event with another ID is not changed', async () => {
    seed('mine');
    seed('other');
    calendar.getEvent = async () => stored('other');
    expect(await move('mine')).toMatchObject({ status: 'failed', reason: 'not_found' });
    expect(await cancel('mine')).toMatchObject({ status: 'failed', reason: 'not_found' });
    expect(writes()).toEqual([]);
  });

  // The calendar places an all-day event by its own zone, the gate by the user's.
  test.each([
    ['ahead', 'Asia/Tokyo', '23:00', '23:30'],
    ['behind', 'Pacific/Honolulu', '00:30', '01:00'],
  ])('an all-day event of a calendar %s is still an overlap', async (_, zone, from, to) => {
    calendar = new FakeCalendar({ beforeRequest: guard.beforeRequest, timeZone: zone });
    boot();
    seed('day', { start: { date: '2026-03-10' }, end: { date: '2026-03-11' } });
    const response = await create({ start: at(from, '10'), end: at(to, '10') });
    expect(response).toMatchObject({ status: 'ok', result: { overlapCount: 1 } });
  });

  test('the calendar an executor gets cannot write', async () => {
    let types: string[] = [];
    boot(async (_, reads) => {
      const cast = reads as unknown as Record<string, unknown>;
      types = ['insertEvent', 'patchEventTime', 'deleteEvent'].map((name) => typeof cast[name]);
      throw new Error('enough');
    });
    const asked = gate.ask({
      actionId: 'act-1',
      rule: 'cancel_event.others',
      proposal: {
        action: 'cancel_event',
        calendarId: 'primary',
        eventId: 'meeting',
        fingerprint: 'f',
        sendUpdates: 'none',
      },
    });
    if (!asked.ok) throw new Error(asked.reason);
    await gate.answer(asked.approval.code, 'yes');
    expect(types).toEqual(['undefined', 'undefined', 'undefined']);
  });

  test.each<[string, unknown]>([
    ['nothing', undefined],
    ['null', null],
    ['an empty object', {}],
  ])('a reply to an insert or move that holds %s is unknown, never ok', async (_, reply_) => {
    seed('mine');
    seed('meeting', withSam);
    await move('meeting');
    calendar.insertEvent = async () => reply_ as CalEvent;
    calendar.patchEventTime = async () => reply_ as CalEvent;
    expect(await create()).toMatchObject({ status: 'failed', reason: 'unknown_result' });
    expect(await move('mine')).toMatchObject({ status: 'failed', reason: 'unknown_result' });
    await yes();
    expect(reply()).toContain('its result is unknown');
    expect(reply()).not.toContain('Done');
  });
});

describe('"stop" after a write has gone out (R5.4, R8.1)', () => {
  /** After its write it sends a second request, which the guard then refuses. */
  function writesThenAsks(): void {
    const after = async <T>(write: Promise<T>): Promise<T> => {
      const value = await write;
      gate.stop('user');
      guard.beforeRequest();
      return value;
    };
    gate = new Gate({
      clock,
      log,
      guard,
      config: { policyPath, settingsPath },
      undoPath: join(folder, 'undo.json'),
      calendar: {
        calendarId: calendar.calendarId,
        getEvent: (id) => calendar.getEvent(id),
        listEvents: (query) => calendar.listEvents(query),
        insertEvent: (event, options) => after(calendar.insertEvent(event, options)),
        patchEventTime: (id, time, options) => after(calendar.patchEventTime(id, time, options)),
        deleteEvent: (id, options) => after(calendar.deleteEvent(id, options)),
      },
    });
    route = new ChatRoute({ gate, port: chat, clock, log, settingsPath });
  }
  const states = (): string[] =>
    JSON.parse(readFileSync(join(folder, 'undo.json'), 'utf8')).records.map(
      (record: { state: string }) => record.state,
    );

  test('a direct write is not said to be unsent, and its record stays', async () => {
    writesThenAsks();
    expect(await create()).toMatchObject({ status: 'failed', reason: 'unknown_result' });
    expect(changed()).toHaveLength(1);
    expect(states()).toEqual(['unknown']);
  });

  test('the same for an approved write', async () => {
    writesThenAsks();
    await invite();
    await yes();
    expect(changed()).toHaveLength(1);
    expect(states()).toEqual(['unknown']);
  });
});

// What thousands of events may cost does not depend on the machine here: zone calculations, which
// are what writing a time costs, are counted.
describe('thousands of overlapping events cost little (R3.4)', () => {
  const many = (count: number) => {
    for (let n = 0; n < count; n++) seed(`busy${n}`);
  };
  function zoneCalculations(): () => number {
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    return () => spy.mock.calls.length;
  }
  afterEach(() => vi.restoreAllMocks());

  test('only the listed ones are written out, and all are counted', async () => {
    many(5000);
    const calculations = zoneCalculations();
    const response = await create(TIMES);
    expect(calculations()).toBeLessThan(100);
    expect(response).toMatchObject({
      status: 'ok',
      result: { overlapCount: 5000 },
      note: expect.stringContaining('and 4995 more'),
    });
    expect((response as any).result.overlaps).toHaveLength(5);
  });

  test('the question knows every one, so "yes" asks again only for a new one', async () => {
    many(4000);
    const calculations = zoneCalculations();
    await invite(TIMES);
    expect(question()).toContain('\nOverlaps: 3995 more, not listed\n');
    await yes();
    expect(changed()).toHaveLength(1);
    expect(calculations()).toBeLessThan(300);
  });

  // Three rounds over all 4000: about 0.7 s, and over 5 s on a busy machine.
  test('a new one among thousands is noticed', { timeout: 30_000 }, async () => {
    many(4000);
    await invite(TIMES);
    // Later than all the others, so it would not be among those listed.
    seed('new', { start: { dateTime: at('10:15') } });
    await yes();
    expect(changed()).toEqual([]);
    expect(question()).toContain('\nOverlaps: 3996 more, not listed\n');
    await yes();
    expect(changed()).toHaveLength(1);
  });
});

test('a message the server turned down is logged, and takes no notice with it', async () => {
  await invite(TIMES);
  seed('new');
  await yes();
  expect(await gate.handle('refused_message', {}, ctx)).toMatchObject({
    status: 'refused',
    reason: 'invalid_request',
    message: expect.not.stringContaining('approval'),
  });
  expect(logged().at(-1)).toBe('refused_message:refuse:invalid_request:');
  expect(await create()).toMatchObject({
    note: expect.stringContaining('The approval did nothing'),
  });
});

// Replies of a real calendar can arrive many at once. What follows each one takes its own turn of
// the event loop, so that "stop" is read in between.
describe('requests at the same moment take turns', () => {
  const COUNT = 8;

  /** The most that `count` grew by between one turn of the event loop and the next. */
  function perTurn(count: () => number): () => number {
    let seen = count();
    let most = 0;
    let watching = true;
    const watch = () => {
      most = Math.max(most, count() - seen);
      seen = count();
      if (watching) setImmediate(watch);
    };
    setImmediate(watch);
    return () => {
      watching = false;
      return Math.max(most, count() - seen);
    };
  }
  const each = <T>(make: (n: number) => T) => Array.from({ length: COUNT }, (_, n) => make(n));
  /** How many entries of one kind have been written from now on. */
  function entriesOf(decision: string): () => number {
    let written = 0;
    const before = logFails;
    logFails = (entry) => {
      if (entry.decision === decision) written++;
      return before(entry);
    };
    return () => written;
  }

  test('before a write is sent, and again before it is recorded', async () => {
    const holds = each(() => calendar.holdReply('insertEvent'));
    const sent = perTurn(() => writes().length);
    const creating = each(() => create());
    await Promise.all(holds.map((hold) => hold.received));
    expect(sent()).toBe(1);
    const recorded = perTurn(entriesOf('result'));
    holds.forEach((hold) => hold.release());
    for (const response of await Promise.all(creating)) expect(response.status).toBe('ok');
    expect(recorded()).toBe(1);
  });

  test('after an event is read', async () => {
    each((n) => seed(`meeting${n}`, withSam));
    const asked = perTurn(entriesOf('ask'));
    await Promise.all(each((n) => cancel(`meeting${n}`)));
    expect(asked()).toBe(1);
  });

  test('before an undo is recorded', async () => {
    const made = [];
    for (let n = 0; n < COUNT; n++) made.push(await create());
    const holds = each(() => calendar.holdReply('deleteEvent'));
    const undoing = made.map(({ actionId }) => gate.handle('undo', { actionId }, ctx));
    await Promise.all(holds.map((hold) => hold.received));
    const results = entriesOf('result');
    const recorded = perTurn(results);
    holds.forEach((hold) => hold.release());
    for (const response of await Promise.all(undoing)) expect(response.status).toBe('ok');
    expect(recorded()).toBe(1);
    expect(results()).toBe(COUNT);
  });
});

describe('an event too large to compare and show is never changed', () => {
  const TOO_BIG =
    'This event holds more text or more guests than Inky can compare and show, so Inky does not change it. Change it in your calendar yourself. Nothing was changed.';
  const huge = '\u202e\n'.repeat(MAX_TEXT);
  const long = 'x'.repeat(MAX_FIELD + 1);

  /** The longest text that is gone through match by match, or written as JSON, during `work`. */
  async function longestWorked(work: () => Promise<unknown>): Promise<number> {
    let longest = 0;
    const replace = String.prototype.replace;
    const json = JSON.stringify;
    vi.spyOn(String.prototype, 'replace').mockImplementation(function (this: string, ...args) {
      longest = Math.max(longest, this.length);
      return replace.apply(this, args as Parameters<typeof replace>);
    });
    vi.spyOn(JSON, 'stringify').mockImplementation((...args) => {
      const written = json(...(args as Parameters<typeof json>));
      longest = Math.max(longest, written?.length ?? 0);
      return written;
    });
    await work();
    vi.restoreAllMocks();
    return longest;
  }

  test.each<[string, Partial<CalEvent>]>([
    ['title', { summary: huge }],
    ['description', { description: huge }],
    ['location', { location: huge }],
    ['kind', { eventType: long }],
    ['visibility', { visibility: long }],
    ['organizer address', { organizer: { email: long, self: true } }],
    ['guest address', { attendees: [{ email: long }] }],
    ['guest name', { attendees: [{ email: 'a@example.com', displayName: long }] }],
    [
      'guest list',
      { attendees: Array.from({ length: MAX_GUESTS + 1 }, () => ({ email: 'a@example.com' })) },
    ],
  ])('by its %s: refused, and not worked through', async (_, extra) => {
    seed('big', extra);
    const longest = await longestWorked(async () => {
      for (const request of [() => move('big'), () => cancel('big')]) {
        expect(await request()).toMatchObject({
          status: 'refused',
          reason: 'unsupported_event',
          message: TOO_BIG,
        });
      }
    });
    expect(longest).toBeLessThan(5000);
    expect(writes()).toEqual([]);
    expect(chat.sent).toEqual([]);
  });

  test('the longest text that is taken is compared to its last character', async () => {
    seed('big', { ...withSam, description: 'd'.repeat(MAX_TEXT) });
    expect(await cancel('big')).toMatchObject({ status: 'pending_approval' });
    expect(question()).toContain('more characters left out');
    calendar.externalEdit('big', { description: `${'d'.repeat(MAX_TEXT - 1)}e` });
    await yes();
    expect(writes()).toEqual([]);
    expect(chat.sent.join('\n')).toContain('the event was changed after you were asked');
  });

  test('one that grows too long after the question is not changed by "yes"', async () => {
    seed('big', withSam);
    expect(await cancel('big')).toMatchObject({ status: 'pending_approval' });
    calendar.externalEdit('big', { description: huge });
    await yes();
    expect(writes()).toEqual([]);
    expect(reply()).toContain(`${TOO_BIG} Its approval is used up.`);
  });

  test('an overlap with a huge title is named by its start, and said to be shortened', async () => {
    seed('busy', {
      summary: 't'.repeat(MAX_TEXT * 10),
      start: { dateTime: LATER.start },
      end: { dateTime: LATER.end },
    });
    let response: GateResponse | undefined;
    const longest = await longestWorked(async () => (response = await create()));
    expect(longest).toBeLessThan(5000);
    expect(response).toMatchObject({
      result: { overlaps: [{ untrusted: { title: `${'t'.repeat(200)} (shortened)` } }] },
    });
    await invite();
    expect(question()).toContain(`«${'t'.repeat(98)}» (shortened)`);
  });

  test('a move answered with a huge event is not undone as if it were compared', async () => {
    seed('mine');
    const patch = calendar.patchEventTime.bind(calendar);
    vi.spyOn(calendar, 'patchEventTime').mockImplementation(async (...args) => ({
      ...(await patch(...args)),
      description: huge,
    }));
    let longest = await longestWorked(async () => {
      expect(await move('mine')).toMatchObject({ status: 'ok' });
    });
    expect(longest).toBeLessThan(5000);
    longest = await longestWorked(async () => {
      expect(await gate.handle('undo', {}, ctx)).toMatchObject({ reason: 'event_changed' });
    });
    expect(longest).toBeLessThan(5000);
  });
});

describe('a read around the new time that is too much', () => {
  test('is said as such, and nothing is sent', async () => {
    seed('crowd', {
      start: { dateTime: LATER.start },
      end: { dateTime: LATER.end },
      attendees: Array.from({ length: MAX_READ_ITEMS }, () => ({ email: 'a@example.com' })),
    });
    expect(await create()).toMatchObject({
      status: 'failed',
      reason: 'internal_error',
      message:
        'Your calendar holds too much at or around that event or time to read at once, so Inky could not check it. Nothing was changed. You can make this change in your calendar yourself.',
    });
    expect(writes()).toEqual([]);
  });

  test('an overlapping event with an ID too long to be one is named without it', async () => {
    seed('b'.repeat(MAX_FIELD + 1), {
      start: { dateTime: LATER.start },
      end: { dateTime: LATER.end },
    });
    expect(await create()).toMatchObject({ result: { overlaps: [{ eventId: '' }] } });
  });
});

describe('a request under way when the gate is told to shut down', () => {
  test('asks nothing, and says why', async () => {
    const hold = calendar.holdReply('listEvents');
    const asking = invite();
    await hold.received;
    route.close();
    hold.release();
    expect(await asking).toMatchObject({
      status: 'refused',
      reason: 'chat_unavailable',
      message: 'Inky is shutting down, so the question was not sent. Nothing was changed.',
    });
    expect(chat.sent).toEqual([]);
    expect(writes()).toEqual([]);
  });
});
