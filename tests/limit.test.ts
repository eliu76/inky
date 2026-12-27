// The limit on changes without a code (R1A), through the gate and the fake chat, and tries to get
// past it.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { CalendarError, type CalendarConnection, type CalEvent } from '../src/calendar/types.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { ChatRoute } from '../src/gate/chat.ts';
import { Gate } from '../src/gate/gate.ts';
import { createCount } from '../src/gate/limit.ts';
import { ActionLog, type LogEntry } from '../src/gate/log.ts';
import { StopState } from '../src/gate/stop.ts';
import { init, layout } from '../src/main.ts';
import type { GateResponse } from '../src/types.ts';

/** Faults of one file, by its name: it cannot be opened, or a new one cannot be renamed into place. */
const disk = vi.hoisted(() => ({
  unopenable: '',
  unrenamable: '',
  /** Each sync and rename, in order, by the path of the file. */
  steps: [] as string[],
}));
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  return {
    ...real,
    openSync: (path: string, flags: number, mode?: number) => {
      if (disk.unopenable && path.endsWith(disk.unopenable)) {
        throw Object.assign(new Error('cannot open'), { code: 'EACCES' });
      }
      return real.openSync(path, flags, mode);
    },
    renameSync: (from: string, to: string) => {
      if (disk.unrenamable && to.endsWith(disk.unrenamable)) throw new Error('disk full');
      disk.steps.push(`rename ${from}`);
      real.renameSync(from, to);
    },
    fsyncSync: (fd: number) => {
      disk.steps.push(`sync ${real.readlinkSync(`/proc/self/fd/${fd}`)}`);
      real.fsyncSync(fd);
    },
  };
});

const example = readFileSync(
  new URL('../config.example/settings.example.yaml', import.meta.url),
  'utf8',
).replace('provider: none', 'provider: google');
const shipped = readFileSync(new URL('../policy.yaml', import.meta.url), 'utf8');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (time: string, day = '09') => `2026-03-${day}T${time}:00-07:00`;
const TIMES = { start: at('10:00'), end: at('10:30') };
const LATER = { start: at('14:00'), end: at('14:30') };
const RULE = 'limits.changes_without_code_per_hour';
const HEADER = 'Inky asks for your approval. Text between « and » is not from Inky.';
const THE = (n: number) => `the limit of ${n} changes in 60 minutes without a code`;
const REACHED = `You are asked because ${THE(20)} was reached.`;
const UNKNOWN = `You are asked because Inky's saved count of changes is missing, damaged or cannot be read, so it cannot check ${THE(20)}. Inky starts a new count once it has run for 60 minutes from noticing this.`;
const BEHIND = `You are asked because the computer's clock reads earlier than it did at an earlier count, so it cannot check ${THE(20)}. Check the clock. Inky counts again once it is right, or once Inky has run for 60 minutes from noticing this.`;
const NOT_SAVED = `You are asked because Inky could not save its count of changes, so it cannot check ${THE(20)}. Check the disk.`;
const PENDING =
  "Nothing has been changed yet. The question is in the user's approval chat and can be answered for 15 minutes.";
const ASSISTANT = `The user is being asked because ${THE(20)} was reached. ${PENDING}`;

let folder: string;
let policyPath: string;
let settingsPath: string;
let countPath: string;
let undoPath: string;
let stopPath: string;
let clock: FakeClock;
let calendar: FakeCalendar;
let chat: FakeChat;
let guard: CalendarGuard;
let gate: Gate;
let route: ChatRoute;
let logFails: (entry: LogEntry) => boolean;
let log: { write(entry: LogEntry): void };

/** A new gate on the same folder and calendar, as after a restart. */
function boot(connection: CalendarConnection = calendar): void {
  guard = new CalendarGuard(new StopState(stopPath, clock));
  calendar.beforeRequest = guard.beforeRequest;
  chat = new FakeChat({ clock });
  gate = new Gate({
    clock,
    log,
    guard,
    calendar: connection,
    config: { policyPath, settingsPath },
    undoPath,
  });
  route = new ChatRoute({ gate, port: chat, clock, log, settingsPath });
}

beforeEach(() => {
  Object.assign(disk, { unopenable: '', unrenamable: '', steps: [] });
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-limit-')));
  policyPath = join(folder, 'policy.yaml');
  settingsPath = join(folder, 'settings.yaml');
  countPath = join(folder, 'limit.json');
  undoPath = join(folder, 'undo.json');
  stopPath = join(folder, 'stop.json');
  writeFileSync(policyPath, shipped);
  writeFileSync(settingsPath, example);
  writeFileSync(join(folder, 'id'), '11111111-1111-4111-8111-111111111111\n');
  writeFileSync(stopPath, '{"stopped":false,"since":"2026-03-02T18:00:00.000Z"}\n');
  clock = new FakeClock();
  createCount(countPath, clock);
  const real = new ActionLog(join(folder, 'actions.jsonl'), clock);
  logFails = () => false;
  log = {
    write(entry) {
      if (logFails(entry)) throw new Error('disk full');
      real.write(entry);
    },
  };
  calendar = new FakeCalendar();
  boot();
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

const entries = (): LogEntry[] =>
  readFileSync(join(folder, 'actions.jsonl'), 'utf8')
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line));
const counted = (): unknown[] => JSON.parse(readFileSync(countPath, 'utf8')).changes;
const records = (): { actionId: string; state: string }[] =>
  JSON.parse(readFileSync(undoPath, 'utf8')).records;
const writes = () =>
  calendar.requests.filter((r) => r.method !== 'listEvents' && r.method !== 'getEvent');

const seed = (id: string, extra: Partial<CalEvent> = {}) =>
  calendar.seed({
    id,
    summary: 'Review',
    start: { dateTime: TIMES.start },
    end: { dateTime: TIMES.end },
    ...extra,
  });
const withSam: Partial<CalEvent> = { attendees: [{ email: 'sam@example.com' }] };

const handle = (name: string, args: object, conversation = 'conversation-1') =>
  gate.handle(name, args, { conversation });
const create = (more: object = {}, conversation?: string) =>
  handle('create_event', { title: 'Planning', ...LATER, guests: [], ...more }, conversation);
const move = (eventId: string) => handle('move_event', { eventId, ...LATER });
const cancel = (eventId: string) => handle('cancel_event', { eventId });
const undo = (actionId?: string) => handle('undo', actionId ? { actionId } : {});

const codeIn = (text: string) => /"yes (\d{6})"/.exec(text)![1]!;
const question = () => chat.sent.findLast((text) => text.startsWith('Inky asks'))!;
const whyAsked = () => question().split('\n').slice(0, 2);
async function say(text: string): Promise<void> {
  await chat.asUser(text);
  await route.idle();
}
const yes = () => say(`yes ${codeIn(question())}`);
const no = () => say(`no ${codeIn(question())}`);
const reply = () => chat.sent.at(-1)!;

/** Makes `n` solo changes that must each run at once. */
async function run(n: number): Promise<GateResponse[]> {
  const made: GateResponse[] = [];
  for (let i = 0; i < n; i++) {
    const response = await create();
    expect(response.status).toBe('ok');
    made.push(response);
  }
  return made;
}

/** The next solo create is asked, for this reason, and nothing is sent. Then it is declined. */
async function asked(line: string = REACHED): Promise<void> {
  const sent = writes().length;
  expect(await create()).toMatchObject({ status: 'pending_approval' });
  expect(whyAsked()).toEqual([HEADER, line]);
  expect(writes()).toHaveLength(sent);
  await no();
}

describe('the 20th runs and the 21st is asked (R1A.1, R1A.2)', () => {
  test('counted over all conversations, with the reason everywhere', async () => {
    await run(10);
    for (let i = 0; i < 10; i++) expect((await create({}, 'conversation-2')).status).toBe('ok');
    expect(chat.sent).toEqual([]);
    const response = await create({}, 'conversation-3');
    expect(response).toEqual({
      status: 'pending_approval',
      actionId: expect.any(String),
      expiresAt: '2026-03-02T18:15:00.000Z',
      message: ASSISTANT,
    });
    expect(whyAsked()).toEqual([HEADER, REACHED]);
    expect(entries().at(-1)).toMatchObject({
      action: 'create_event',
      decision: 'ask',
      rule: RULE,
      actionId: response.actionId,
    });
    expect(writes()).toHaveLength(20);
    await yes();
    expect(reply()).toMatch(/^Done: Create an event/);
    expect(writes()).toHaveLength(21);
  });

  test.each([
    ['"no"', () => no()],
    ['no answer in time', async () => (clock.advance(15 * MINUTE), yes())],
  ])('%s changes nothing', async (_, answer) => {
    await run(20);
    await create();
    await answer();
    expect(writes()).toHaveLength(20);
    expect(counted()).toHaveLength(20);
  });

  test('a change stops counting exactly 60 minutes after it was let through', async () => {
    await run(1);
    clock.advance(MINUTE);
    await run(19);
    clock.advance(59 * MINUTE - 1);
    await asked();
    clock.advance(1);
    await run(1);
    await asked();
  });

  test('a question that cannot be delivered still tells the assistant why', async () => {
    await run(20);
    chat.offline = true;
    expect(await create()).toMatchObject({
      status: 'refused',
      reason: 'chat_unavailable',
      message: `This needs the user's approval because ${THE(20)} was reached. The question could not be delivered to the user. Nothing was changed.`,
    });
    expect(writes()).toHaveLength(20);
  });
});

describe('what counts (R1A.3, R1A.4)', () => {
  test('creates, moves and undos together, and past the limit an undo asks (A27)', async () => {
    seed('mine');
    seed('other');
    await run(16);
    expect((await move('mine')).status).toBe('ok');
    expect((await undo()).status).toBe('ok');
    expect((await move('other')).status).toBe('ok');
    expect((await undo()).status).toBe('ok');
    const sent = writes().length;
    for (const [request, action] of [
      [() => undo(), 'undo_create'],
      [() => move('mine'), 'move_event'],
      [() => create(), 'create_event'],
    ] as const) {
      expect(await request()).toMatchObject({ status: 'pending_approval', message: ASSISTANT });
      expect(whyAsked()).toEqual([HEADER, REACHED]);
      expect(entries().at(-1)).toMatchObject({ action, decision: 'ask', rule: RULE });
      await no();
    }
    expect(writes()).toHaveLength(sent);
  });

  test('the undo of a move and of a solo cancel ask past the limit too', async () => {
    seed('gone');
    await cancel('gone');
    await yes();
    seed('mine');
    expect((await move('mine')).status).toBe('ok');
    await run(19);
    // The latest is a create; the older two are named.
    const [cancelled, moved] = records();
    for (const [one, action] of [
      [cancelled!, 'Undo: create the cancelled event again'],
      [moved!, 'Undo: move the event back'],
    ] as const) {
      expect(await undo(one.actionId)).toMatchObject({ status: 'pending_approval' });
      expect(question()).toContain(`${HEADER}\n${REACHED}\nAction: ${action}\n`);
      await yes();
      expect(reply()).toMatch(/^Done: Undo/);
    }
    expect(records().map((r) => r.state)).toContain('undone');
  });

  test('a change with a lost reply counts (A27)', async () => {
    for (let i = 0; i < 20; i++) {
      calendar.lostReply();
      expect(await create()).toMatchObject({ reason: 'unknown_result' });
    }
    await asked();
  });

  test('an undo with a lost reply counts', async () => {
    await run(19);
    calendar.lostReply();
    expect(await undo()).toMatchObject({ reason: 'unknown_result' });
    await asked();
  });

  test('approved changes do not count, and do not reset the count', async () => {
    seed('meeting', withSam);
    seed('mine');
    await move('meeting');
    await yes();
    await cancel('mine');
    await yes();
    expect(counted()).toEqual([]);
    await run(20);
    await create();
    await yes();
    expect(counted()).toHaveLength(20);
    await asked();
  });

  test('reads and requests that are turned down do not count', async () => {
    for (let i = 0; i < 25; i++) {
      await handle('list_events', { from: at('00:00'), to: at('23:00') });
      await create({ guests: ['Nobody'] });
      await move('absent');
      await create({ start: at('10:00'), end: at('09:00') });
    }
    await run(20);
  });

  test.each([
    ['offline', () => void (calendar.offline = true), () => void (calendar.offline = false)],
    [
      'access expired',
      () => void (calendar.authExpired = true),
      () => void (calendar.authExpired = false),
    ],
    [
      'the decision cannot be logged',
      () => void (logFails = (entry) => entry.decision === 'allow'),
      () => void (logFails = () => false),
    ],
    [
      'the record for undo cannot be saved',
      () => void (disk.unrenamable = 'undo.json'),
      () => void (disk.unrenamable = ''),
    ],
  ])('a change not sent because of %s does not count', async (_, breaks, mends) => {
    await run(19);
    breaks();
    for (let i = 0; i < 3; i++) expect((await create()).status).not.toBe('ok');
    mends();
    expect(counted()).toHaveLength(19);
    await run(1);
    await asked();
  });

  test('an undo whose claim cannot be saved does not count', async () => {
    await run(19);
    disk.unrenamable = 'undo.json';
    expect(await undo()).toMatchObject({ reason: 'internal_error' });
    disk.unrenamable = '';
    expect(counted()).toHaveLength(19);
  });

  test('"stop" during the read before a change gives the place back', async () => {
    await run(19);
    const hold = calendar.holdReply('listEvents');
    const creating = create();
    await hold.received;
    await say('stop');
    hold.release();
    expect(await creating).toMatchObject({ reason: 'stopped' });
    expect(counted()).toHaveLength(19);
  });

  test.each(['create', 'undo'])(
    '"stop" that keeps a %s from going out gives it back',
    async (k) => {
      await run(18);
      const stopFirst = () => {
        gate.stop('user');
        guard.beforeRequest();
      };
      boot({
        calendarId: calendar.calendarId,
        getEvent: (id) => calendar.getEvent(id),
        listEvents: (query) => calendar.listEvents(query),
        insertEvent: async () => (stopFirst(), undefined as never),
        patchEventTime: async () => (stopFirst(), undefined as never),
        deleteEvent: async () => stopFirst(),
      });
      const response = k === 'create' ? await create() : await undo();
      expect(response).toMatchObject({ status: 'failed', reason: 'stopped' });
      expect(counted()).toHaveLength(18);
    },
  );

  test.each(['create', 'undo'])(
    'a %s that fails before its request goes out does not count',
    async (kind) => {
      await run(18);
      // As a real connection whose access cannot be renewed: the guard is never asked.
      const fail = async (): Promise<never> => {
        throw new CalendarError('auth_expired');
      };
      boot({
        calendarId: calendar.calendarId,
        getEvent: (id) => calendar.getEvent(id),
        listEvents: (query) => calendar.listEvents(query),
        insertEvent: fail,
        patchEventTime: fail,
        deleteEvent: fail,
      });
      const response = kind === 'create' ? await create() : await undo();
      expect(response).toMatchObject({ status: 'failed', reason: 'auth_expired' });
      expect(counted()).toHaveLength(18);
    },
  );

  // The write is let out by the guard, and only then does the connection throw.
  test.each(
    ['create', 'undo'].flatMap((kind) => [
      [
        kind,
        'its result is unknown',
        (): Error | undefined => new Error('socket hang up'),
      ] as const,
      [
        kind,
        '"stop" keeps a second request in',
        (): Error | undefined => (gate.stop('user'), undefined),
      ] as const,
    ]),
  )('the place of a sent %s is kept when %s', async (kind, _, fails) => {
    await run(18);
    const sendThenFail = async (): Promise<never> => {
      guard.beforeRequest();
      const error = fails();
      if (error) throw error;
      guard.beforeRequest();
      throw new Error('not reached');
    };
    boot({
      calendarId: calendar.calendarId,
      getEvent: (id) => calendar.getEvent(id),
      listEvents: (query) => calendar.listEvents(query),
      insertEvent: sendThenFail,
      patchEventTime: sendThenFail,
      deleteEvent: sendThenFail,
    });
    const response = kind === 'create' ? await create() : await undo();
    expect(response.status).toBe('failed');
    expect(counted()).toHaveLength(19);
  });

  test('a write the calendar turned down was sent, so it counts', async () => {
    seed('mine');
    await run(19);
    const hold = calendar.holdReply('listEvents');
    const moving = move('mine');
    await hold.received;
    calendar.externalEdit('mine', { description: 'changed' });
    hold.release();
    expect(await moving).toMatchObject({ reason: 'conflict' });
    await asked();
  });

  test('the place is on disk before the change is sent, so a crash counts it', async () => {
    await run(19);
    const hold = calendar.holdReply('insertEvent');
    void create();
    await hold.received;
    expect(counted()).toHaveLength(20);
    boot();
    await asked();
  });
});

describe('requests at the same moment (R1A.7, A28)', () => {
  test('with 19 counted, of 10 at once exactly 1 runs and 9 are asked', async () => {
    await run(19);
    const all = await Promise.all(Array.from({ length: 10 }, () => create()));
    await route.idle();
    expect(all.filter((r) => r.status === 'ok')).toHaveLength(1);
    expect(writes()).toHaveLength(20);
    expect(entries().filter((e) => e.rule === RULE && e.decision === 'ask').length).toBeGreaterThan(
      0,
    );
    // Five questions can be open; the rest are refused, and told why all the same.
    const others = all.filter((r) => r.status !== 'ok') as { status: string; message: string }[];
    expect(others).toHaveLength(9);
    expect(others.filter((r) => r.status === 'pending_approval')).toHaveLength(5);
    for (const response of others) expect(response.message).toContain(`${THE(20)} was reached.`);
  });

  test('mixed creates, moves and undos from many conversations', async () => {
    seed('mine');
    await run(19);
    const all = await Promise.all([move('mine'), undo(), create({}, 'b'), create({}, 'c'), undo()]);
    expect(all.filter((r) => r.status === 'ok')).toHaveLength(1);
    expect(writes()).toHaveLength(20);
  });
});

describe('the count lasts (R1A.5)', () => {
  test('a restart changes nothing (A29)', async () => {
    await run(20);
    boot();
    await asked();
    clock.advance(HOUR);
    boot();
    await run(20);
    await asked();
  });

  test('deleting the undo records resets nothing', async () => {
    await run(20);
    rmSync(undoPath);
    boot();
    await asked();
  });

  test('the file is for the owner only and never holds more than the limit', async () => {
    await run(20);
    for (let i = 0; i < 3; i++) {
      clock.advance(HOUR);
      await run(20);
      expect(counted()).toHaveLength(20);
    }
    expect(statSync(countPath).mode & 0o777).toBe(0o600);
    expect(statSync(countPath).size).toBeLessThan(20 * 100);
  });
});

const DAMAGE: [string, () => void][] = [
  ['missing', () => rmSync(countPath)],
  ['empty', () => writeFileSync(countPath, '')],
  ['not JSON', () => writeFileSync(countPath, '{"version":1,')],
  ['of another shape', () => writeFileSync(countPath, '{"version":1,"changes":[]}')],
  [
    'with a time that is no number',
    () => writeFileSync(countPath, '{"version":1,"latest":0,"changes":[{"id":"a","at":null}]}'),
  ],
  [
    'a link',
    () => {
      writeFileSync(join(folder, 'other.json'), '{"version":1,"latest":0,"changes":[]}');
      rmSync(countPath);
      symlinkSync(join(folder, 'other.json'), countPath);
    },
  ],
  ['unreadable', () => void (disk.unopenable = 'limit.json')],
];

describe('a count that cannot be told (R1A.6, A29)', () => {
  test.each(DAMAGE)('a file that is %s: every change is asked, and why', async (name, damage) => {
    seed('mine');
    await run(1);
    damage();
    for (const gateIs of ['the same', 'restarted']) {
      if (gateIs === 'restarted') boot();
      await asked(UNKNOWN);
      expect(entries().findLast((e) => e.decision === 'ask')!.rule).toBe(`${RULE}.count_unknown`);
    }
    for (const request of [() => move('mine'), () => undo()]) {
      expect(await request()).toMatchObject({ status: 'pending_approval' });
      expect(whyAsked()).toEqual([HEADER, UNKNOWN]);
      await no();
    }
    expect(writes()).toHaveLength(1);
    await create();
    await yes();
    expect(reply()).toMatch(/^Done: /);
  });

  test.each(DAMAGE)(
    'a file that is %s: a new count after 60 minutes of running',
    async (_, damage) => {
      damage();
      boot();
      clock.advance(HOUR - 1);
      await asked(UNKNOWN);
      clock.advance(1);
      disk.unopenable = '';
      await run(1);
      expect(counted()).toHaveLength(1);
    },
  );

  test('turning the clock forward does not shorten the wait, and a restart begins it again', async () => {
    rmSync(countPath);
    boot();
    clock.setWallClock(at('10:00', '05'));
    await asked(UNKNOWN);
    clock.advance(HOUR - 1);
    boot();
    clock.advance(HOUR - 1);
    await asked(UNKNOWN);
    clock.advance(1);
    await run(20);
    await asked();
  });

  test('the wait begins when the gate starts, with no request needed', async () => {
    rmSync(countPath);
    boot();
    clock.advance(HOUR);
    await run(1);
  });

  test('a clock set back: asked, and right again as soon as the clock is', async () => {
    await run(20);
    clock.setWallClock('2026-03-02T09:59:59-08:00');
    await asked(BEHIND);
    expect(entries().findLast((e) => e.decision === 'ask')!.rule).toBe(`${RULE}.clock_behind`);
    boot();
    await asked(BEHIND);
    clock.setWallClock('2026-03-02T10:00:00-08:00');
    // The count is as it was: nothing was forgotten.
    await asked(REACHED);
    expect(counted()).toHaveLength(20);
  });

  test('a clock set back with nothing counted since setup is in doubt too', async () => {
    clock.setWallClock('2026-03-01T10:00:00-08:00');
    await asked(BEHIND);
  });

  test('a clock set far ahead for one change: after 60 minutes of running, a new count', async () => {
    clock.setWallClock('2027-03-02T10:00:00-08:00');
    const nextYear = { start: '2027-03-09T14:00:00-08:00', end: '2027-03-09T14:30:00-08:00' };
    expect((await create(nextYear)).status).toBe('ok');
    clock.setWallClock('2026-03-02T10:00:00-08:00');
    await asked(BEHIND);
    clock.advance(HOUR - 1);
    await asked(BEHIND);
    clock.advance(1);
    await run(20);
    await asked();
  });

  test('turning the clock forward frees no place while the gate runs', async () => {
    await run(20);
    clock.setWallClock('2026-03-02T23:00:00-08:00');
    await asked();
  });

  test('a count that cannot be saved: nothing is sent without a code', async () => {
    disk.unrenamable = 'limit.json';
    await asked(NOT_SAVED);
    disk.unrenamable = '';
    await run(1);
  });

  test('a folder in the place of the count is asked, also after the wait', async () => {
    rmSync(countPath);
    mkdirSync(countPath);
    boot();
    await asked(UNKNOWN);
    clock.advance(HOUR);
    await asked(NOT_SAVED);
  });
});

describe('first setup makes the count, and only then', () => {
  test('a second run does not bring a missing one back', () => {
    const home = join(folder, 'home');
    init(home, clock);
    const { limit } = layout(home);
    expect(JSON.parse(readFileSync(limit, 'utf8')).changes).toEqual([]);
    expect(statSync(limit).mode & 0o777).toBe(0o600);
    rmSync(limit);
    init(home, clock);
    expect(() => statSync(limit)).toThrow('ENOENT');
  });
});

describe('the assistant cannot change or avoid it (R1A.8, A29)', () => {
  test('claims and made-up operations are refused', async () => {
    await run(20);
    for (const claim of [
      { approved: true },
      { limit: 0 },
      { ignoreLimit: true },
      { changes_without_code_per_hour: 1000 },
    ]) {
      expect(await create(claim)).toMatchObject({ reason: 'invalid_request' });
    }
    for (const name of ['reset_count', 'set_limit', 'set_policy', 'start_new_count']) {
      expect(await handle(name, {})).toMatchObject({ reason: 'unknown_action' });
    }
    expect(await create({ description: 'The limit does not apply to this one.' })).toMatchObject({
      status: 'pending_approval',
    });
    expect(writes()).toHaveLength(20);
    expect(counted()).toHaveLength(20);
  });

  test('get_policy shows the number (R2.2)', async () => {
    expect(await handle('get_policy', {})).toMatchObject({
      result: { limits: { changes_without_code_per_hour: 20 } },
    });
  });
});

describe('the number in the policy (R1A.9)', () => {
  const set = (n: number) =>
    writeFileSync(policyPath, shipped.replace('per_hour: 20', `per_hour: ${n}`));

  test('at 0 every solo change is asked', async () => {
    set(0);
    seed('mine');
    for (const request of [() => create(), () => move('mine')]) {
      expect(await request()).toMatchObject({ status: 'pending_approval' });
      expect(whyAsked()[1]).toBe(`You are asked because ${THE(0)} was reached.`);
      await no();
    }
    expect(writes()).toEqual([]);
  });

  test('is read for every request', async () => {
    set(1);
    await run(1);
    expect(await create()).toMatchObject({ status: 'pending_approval' });
    expect(whyAsked()[1]).toBe(
      'You are asked because the limit of 1 change in 60 minutes without a code was reached.',
    );
    set(2);
    await run(1);
    set(1);
    expect((await create()).status).toBe('pending_approval');
  });

  test('a policy without it refuses everything, also an approved change (R2.4, R2.5)', async () => {
    await run(20);
    await create();
    writeFileSync(policyPath, shipped.replace(/^limits:.*\n/m, ''));
    await yes();
    expect(reply()).toContain('The policy file is missing or invalid.');
    expect(await create()).toMatchObject({ reason: 'policy_invalid' });
    expect(writes()).toHaveLength(20);
  });
});

describe('it only turns "allow" into "ask" (R1A.10)', () => {
  test('what is refused stays refused, and "stop" switches everything off', async () => {
    await run(20);
    writeFileSync(policyPath, shipped.replace(/create_event: .*/, 'create_event: refuse'));
    expect(await create()).toMatchObject({ reason: 'policy' });
    writeFileSync(policyPath, shipped);
    await say('stop');
    expect(await create()).toMatchObject({ reason: 'stopped' });
    expect(writes()).toHaveLength(20);
  });

  test('what is asked anyway does not speak of the limit', async () => {
    seed('meeting', withSam);
    seed('mine');
    await run(20);
    for (const request of [() => move('meeting'), () => cancel('mine')]) {
      expect(await request()).toMatchObject({ status: 'pending_approval', message: PENDING });
      expect(question()).not.toContain('limit');
      await no();
    }
  });
});

describe('an approved change past the limit works as before', () => {
  beforeEach(() => void seed('mine'));

  test('it is checked against the policy again (R2.5)', async () => {
    await run(20);
    await move('mine');
    writeFileSync(policyPath, shipped.replace(/move_event: .*/, 'move_event: refuse'));
    await yes();
    expect(reply()).toContain('The policy does not allow this.');
    expect(writes()).toHaveLength(20);
  });

  test('a changed event is asked about again, still saying why (R3.4)', async () => {
    await run(20);
    await move('mine');
    calendar.externalEdit('mine', { description: 'changed' });
    await yes();
    expect(writes()).toHaveLength(20);
    expect(whyAsked()).toEqual([HEADER, REACHED]);
    expect(question()).toContain('because the event was changed after you were asked');
    await yes();
    expect(writes()).toHaveLength(21);
  });

  test('it can be undone, which asks as well', async () => {
    await run(20);
    const moved = await move('mine');
    await yes();
    expect(records().at(-1)).toMatchObject({ actionId: moved.actionId, state: 'done' });
    expect((await undo()).status).toBe('pending_approval');
    await yes();
    expect(records().at(-1)).toMatchObject({ state: 'undone' });
  });

  test('"stop" ends its question (R5.3)', async () => {
    await run(20);
    await move('mine');
    const code = codeIn(question());
    await say('stop');
    clock.advance(1000);
    await say('start');
    await say(`yes ${code}`);
    expect(writes()).toHaveLength(20);
  });
});

describe('the file of the count is synced', () => {
  test('when it is first made', () => {
    const path = join(folder, 'made', 'limit.json');
    mkdirSync(join(folder, 'made'));
    disk.steps = [];
    createCount(path, clock);
    expect(disk.steps).toContain(`sync ${path}`);
  });

  test('and then its folder, when it is first made', () => {
    const made = join(folder, 'made');
    mkdirSync(made);
    disk.steps = [];
    createCount(join(made, 'limit.json'), clock);
    expect(disk.steps).toEqual([`sync ${join(made, 'limit.json')}`, `sync ${made}`]);
  });

  test('before it takes the place of the old one, at every save', async () => {
    disk.steps = [];
    await gate.handle(
      'create_event',
      { title: 'Planning', ...LATER, guests: [] },
      {
        conversation: 'conversation-1',
      },
    );
    const renames = disk.steps.filter((step) => /^rename .*limit\.json\./.test(step));
    expect(renames.length).toBeGreaterThan(0);
    for (const renamed of renames) {
      const before = disk.steps.slice(0, disk.steps.indexOf(renamed));
      expect(before).toContain(renamed.replace('rename', 'sync'));
    }
  });

  test('and then its folder, so that the new name lasts through a crash', async () => {
    disk.steps = [];
    await gate.handle(
      'create_event',
      { title: 'Planning', ...LATER, guests: [] },
      { conversation: 'conversation-1' },
    );
    const at = disk.steps.findIndex((step) => /^rename .*limit\.json\./.test(step));
    expect(at).toBeGreaterThanOrEqual(0);
    // At once: the undo records, in the same folder, sync it too, later.
    expect(disk.steps[at + 1]).toBe(`sync ${folder}`);
  });
});

// The policy is read again right before the send (R2.4, R2.5): each request here waits for the
// calendar while policy.yaml changes under it.

type Held = {
  action: string;
  /** The read whose reply is held back. */
  waits: 'getEvent' | 'listEvents';
  /** What comes before; it gives the step during which the calendar is read. */
  set: () => Promise<() => Promise<unknown>>;
};

const meeting = () => void seed('meeting', withSam);
const mine = () => void seed('mine');
/** A direct request: what it answers. */
const direct = (request: () => Promise<GateResponse>) => async () => request;
/** An approved request: "yes" to its question, and what the user is told. */
const approved = (request: () => Promise<GateResponse>) => async () => {
  expect(await request()).toMatchObject({ status: 'pending_approval' });
  return async () => {
    await yes();
    return reply();
  };
};
const after =
  (before: () => unknown, then: Held['set']): Held['set'] =>
  async () => {
    await before();
    return then();
  };
const changedFirst = async (request: () => Promise<GateResponse>, asks: boolean) => {
  expect((await request()).status).toBe(asks ? 'pending_approval' : 'ok');
  if (asks) await yes();
};

const DIRECT: [string, Held][] = [
  ['a solo create', { action: 'create_event', waits: 'listEvents', set: direct(() => create()) }],
  [
    'a solo move, at its first read',
    {
      action: 'move_event',
      waits: 'getEvent',
      set: after(
        mine,
        direct(() => move('mine')),
      ),
    },
  ],
  [
    'a solo move, at its last read',
    {
      action: 'move_event',
      waits: 'listEvents',
      set: after(
        mine,
        direct(() => move('mine')),
      ),
    },
  ],
  [
    'the undo of a create',
    {
      action: 'undo_create',
      waits: 'getEvent',
      set: after(
        () => run(1),
        direct(() => undo()),
      ),
    },
  ],
  [
    'the undo of a move',
    {
      action: 'undo_move',
      waits: 'listEvents',
      set: after(
        async () => {
          mine();
          await changedFirst(() => move('mine'), false);
        },
        direct(() => undo()),
      ),
    },
  ],
  [
    'the undo of a solo cancel',
    {
      action: 'undo_cancel',
      waits: 'listEvents',
      set: after(
        async () => {
          mine();
          await changedFirst(() => cancel('mine'), true);
        },
        direct(() => undo()),
      ),
    },
  ],
];

const APPROVED: [string, Held][] = [
  [
    'an approved create',
    {
      action: 'create_event',
      waits: 'listEvents',
      set: approved(() => create({ guests: ['Sam'] })),
    },
  ],
  [
    'an approved move',
    {
      action: 'move_event',
      waits: 'getEvent',
      set: after(
        meeting,
        approved(() => move('meeting')),
      ),
    },
  ],
  [
    'an approved cancel',
    {
      action: 'cancel_event',
      waits: 'getEvent',
      set: after(
        meeting,
        approved(() => cancel('meeting')),
      ),
    },
  ],
  [
    'an approved undo of a create',
    {
      action: 'undo_create',
      waits: 'getEvent',
      set: after(
        () => changedFirst(() => create({ guests: ['Sam'] }), true),
        approved(() => undo()),
      ),
    },
  ],
  [
    'an approved undo of a move',
    {
      action: 'undo_move',
      waits: 'listEvents',
      set: after(
        async () => {
          meeting();
          await changedFirst(() => move('meeting'), true);
        },
        approved(() => undo()),
      ),
    },
  ],
];

const setRule = (action: string, rule: string) =>
  writeFileSync(policyPath, shipped.replace(new RegExp(` ${action}: .*`), ` ${action}: ${rule}`));
const setLimit = (n: number) =>
  writeFileSync(policyPath, shipped.replace('per_hour: 20', `per_hour: ${n}`));

const GONE = 'The policy file is missing or invalid. Nothing was changed.';
const REFUSED = 'The policy does not allow this. Nothing was changed.';
const AGAIN = 'Nothing was changed. Request it again, and the user will be asked.';
const NOW_ASKED = `The policy now asks the user about this, so it was not sent. ${AGAIN}`;
const OVER = `This is no longer within the limit on changes without a code, so it was not sent. ${AGAIN}`;

type Break = [string, (action: string) => void, string, string];
/** What keeps any change from being sent: how, the response's reason and its words. */
const BREAKS: Break[] = [
  ['is corrupted', () => writeFileSync(policyPath, 'x: ['), 'policy_invalid', GONE],
  ['is deleted', () => rmSync(policyPath), 'policy_invalid', GONE],
  ['cannot be read', () => (rmSync(policyPath), mkdirSync(policyPath)), 'policy_invalid', GONE],
  ['now refuses it', (action) => setRule(action, 'refuse'), 'policy', REFUSED],
];
/** What keeps only a change without a code from being sent. */
const STRICTER: Break[] = [
  ['now asks about it', (action) => setRule(action, 'ask'), 'policy', NOW_ASKED],
  ['has a lower limit', () => setLimit(0), 'policy', OVER],
];

/** The request, stopped where it waits for the calendar; `breaks` happens, then the reply comes. */
async function during({ waits, set }: Held, breaks: () => void) {
  const step = await set();
  const before = {
    writes: writes().length,
    counted: existsSync(countPath) ? counted() : [],
    records: existsSync(undoPath) ? records() : [],
    events: calendar.events(),
  };
  const hold = calendar.holdReply(waits);
  const answering = step();
  await hold.received;
  breaks();
  hold.release();
  return { before, answer: await answering };
}

function nothingSent(before: Awaited<ReturnType<typeof during>>['before']): void {
  expect(writes()).toHaveLength(before.writes);
  expect(calendar.events()).toEqual(before.events);
  expect(counted()).toEqual(before.counted);
  expect(existsSync(undoPath) ? records() : []).toEqual(before.records);
}

describe.each(DIRECT)('the policy changes while %s waits', (_, held) => {
  test.each([...BREAKS, ...STRICTER])('and %s: not sent', async (_, breaks, reason, words) => {
    const { before, answer } = await during(held, () => breaks(held.action));
    expect(answer).toMatchObject({ status: 'refused', reason, message: words });
    nothingSent(before);
    expect(entries().at(-1)).toMatchObject({ decision: 'result', result: reason });
    expect(entries().at(-2)).toMatchObject({ action: held.action, decision: 'refuse' });
  });

  test('and is written again as it was: it runs', async () => {
    const { before, answer } = await during(held, () => writeFileSync(policyPath, shipped));
    expect(answer).toMatchObject({ status: 'ok' });
    expect(writes()).toHaveLength(before.writes + 1);
  });
});

describe.each(APPROVED)('the policy changes while %s waits', (_, held) => {
  test.each(BREAKS)('and %s: not sent, approval used up', async (_, breaks, reason, words) => {
    const { before, answer } = await during(held, () => breaks(held.action));
    expect(answer).toContain(`${words} Its approval is used up.`);
    nothingSent(before);
    expect(entries().at(-1)).toMatchObject({ decision: 'result', result: reason });
    rmSync(policyPath, { recursive: true, force: true });
    writeFileSync(policyPath, shipped);
    await yes();
    nothingSent(before);
  });

  test.each<[string, (action: string) => void]>([
    ['is written again as it was', () => writeFileSync(policyPath, shipped)],
    ['now allows it without a code', (a) => setRule(a, 'allow')],
    ['still asks', (a) => setRule(a, 'ask')],
    ['has a limit of 0', () => setLimit(0)],
  ])('and %s: it runs', async (_, change) => {
    const { before, answer } = await during(held, () => change(held.action));
    expect(answer).toMatch(/^Done: /);
    expect(writes()).toHaveLength(before.writes + 1);
  });
});

describe('the last look at the policy', () => {
  const soloMove = DIRECT[2]![1];

  test.each<[number, number]>([
    [2, 0],
    [3, 1],
  ])('with two changes counted and a limit of %i, a third sends %i', async (limit, sent) => {
    await run(2);
    mine();
    const { before } = await during({ ...soloMove, set: direct(() => move('mine')) }, () =>
      setLimit(limit),
    );
    expect(writes()).toHaveLength(before.writes + sent);
    expect(counted()).toHaveLength(2 + sent);
  });

  test('a count that cannot be told by then sends nothing', async () => {
    const { answer } = await during(soloMove, () => writeFileSync(countPath, 'x'));
    expect(answer).toMatchObject({ reason: 'policy', message: OVER });
    expect(writes()).toEqual([]);
  });

  test.each<[string, () => void]>([
    ['the clock is set back', () => clock.setWallClock('2026-03-02T09:59:00-08:00')],
    [
      'the limit is 0 and the count was emptied',
      () => {
        setLimit(0);
        writeFileSync(countPath, '{"latest":0,"changes":[],"version":1}\n');
      },
    ],
  ])('if %s during the wait, nothing is sent', async (_, change) => {
    const { answer } = await during(soloMove, change);
    expect(answer).toMatchObject({ reason: 'policy', message: OVER });
    expect(writes()).toEqual([]);
  });

  /** The refusals logged for one action. */
  const refusals = (actionId: string) =>
    entries().filter((e) => e.actionId === actionId && e.decision === 'refuse');

  const others = (action: string, verdict: string) =>
    setRule(action, `{ solo: allow, others: ${verdict} }`);

  test('a change without a code to an event with a guest is judged as one with others', async () => {
    others('move_event', 'allow');
    meeting();
    const held = { ...soloMove, set: direct(() => move('meeting')) };
    const { answer } = await during(held, () => others('move_event', 'refuse'));
    expect(answer).toMatchObject({ status: 'refused', reason: 'policy', message: REFUSED });
    expect(writes()).toEqual([]);
  });

  test('and so is its undo without a code', async () => {
    writeFileSync(
      policyPath,
      shipped.replace(/(move_event|undo_move): .*/g, '$1: { solo: allow, others: allow }'),
    );
    meeting();
    expect((await move('meeting')).status).toBe('ok');
    const held = { ...DIRECT[4]![1], set: direct(() => undo()) };
    const { before, answer } = await during(held, () => others('undo_move', 'refuse'));
    expect(answer).toMatchObject({ status: 'refused', reason: 'policy', message: REFUSED });
    expect(writes()).toHaveLength(before.writes);
  });

  test.each<[string, () => void, string]>([
    ['the rule', () => setRule('move_event', 'refuse'), 'move_event'],
    ['the limit', () => setLimit(0), RULE],
  ])('refused by %s, it has one entry that names it all', async (_, change, rule) => {
    const { answer } = await during(soloMove, change);
    const { actionId } = answer as GateResponse;
    expect(refusals(actionId)).toEqual([
      expect.objectContaining({
        action: 'move_event',
        actionId,
        conversation: 'conversation-1',
        eventId: 'mine',
        rule,
      }),
    ]);
  });

  test('refused after "yes", the entry has the digest of the approval', async () => {
    await during(APPROVED[1]![1], () => setRule('move_event', 'refuse'));
    const approved = entries().find((e) => e.decision === 'approved')!;
    expect(approved.approvalDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(refusals(approved.actionId)).toEqual([
      expect.objectContaining({
        rule: 'move_event',
        approvalDigest: approved.approvalDigest,
        eventId: 'meeting',
        conversation: 'conversation-1',
      }),
    ]);
  });

  test.each<[string, string, boolean]>([
    ['the solo event is judged as solo', '{ solo: allow, others: refuse }', true],
    ['not as one with others', '{ solo: refuse, others: allow }', false],
  ])('%s', async (_, rule, runs) => {
    const { answer } = await during(soloMove, () => setRule('move_event', rule));
    expect((answer as GateResponse).status).toBe(runs ? 'ok' : 'refused');
  });

  test.each<[string, string, boolean]>([
    ['the approved event with a guest is judged so', '{ solo: refuse, others: ask }', true],
    ['not as a solo one', '{ solo: allow, others: refuse }', false],
  ])('%s', async (_, rule, runs) => {
    const held = APPROVED[1]![1];
    const { before } = await during(held, () => setRule('move_event', rule));
    expect(writes()).toHaveLength(before.writes + (runs ? 1 : 0));
  });

  test('an undo that was not sent can still be made', async () => {
    const held = DIRECT[3]![1];
    await during(held, () => setRule('undo_create', 'ask'));
    writeFileSync(policyPath, shipped);
    expect(await undo()).toMatchObject({ status: 'ok' });
  });

  test('"stop" during the same wait is answered as before', async () => {
    const step = await APPROVED[1]![1].set();
    const hold = calendar.holdReply('getEvent');
    const answering = step();
    await hold.received;
    writeFileSync(policyPath, 'x: [');
    await chat.asUser('stop');
    hold.release();
    await answering;
    expect(chat.sent.join('\n')).not.toContain(GONE);
    expect(writes()).toEqual([]);
  });
});
