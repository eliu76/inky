// Undo (R8), through the gate and the fake chat.

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { CalendarError, type CalEvent } from '../src/calendar/types.ts';
import { MAX_UNDO_BYTES } from '../src/gate/blocks/calendar/bounds.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { createCount } from '../src/gate/limit.ts';
import type { FrozenProposal } from '../src/gate/blocks/calendar/operations.ts';
import { ChatRoute } from '../src/gate/chat.ts';
import { Gate } from '../src/gate/gate.ts';
import { ActionLog, RuntimeLocationError, type LogEntry } from '../src/gate/log.ts';
import { StopState } from '../src/gate/stop.ts';
import { type Outcome, UndoStore } from '../src/gate/blocks/calendar/undo-store.ts';
import type { GateResponse } from '../src/types.ts';

/**
 * Faults of `undo.json`: the rename that puts a new one in place fails after `after` good ones, the
 * folder sync after a rename fails, or it cannot be opened for reading.
 */
const disk = vi.hoisted(() => ({
  after: Number.POSITIVE_INFINITY,
  unsynced: false,
  renamed: false,
  open: '',
  /** Each sync and rename, in order, by the path of the file. */
  steps: [] as string[],
}));
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      if (to.endsWith('undo.json') && disk.after-- <= 0) throw new Error('disk full');
      disk.steps.push(`rename ${from}`);
      real.renameSync(from, to);
      disk.renamed = to.endsWith('undo.json');
    },
    fsyncSync: (fd: number) => {
      if (disk.unsynced && disk.renamed && real.fstatSync(fd).isDirectory()) {
        disk.renamed = false;
        throw new Error('input/output error');
      }
      disk.steps.push(`sync ${real.readlinkSync(`/proc/self/fd/${fd}`)}`);
      real.fsyncSync(fd);
    },
    openSync: (path: string, flags: number, mode?: number) => {
      if (disk.open && path.endsWith('undo.json')) {
        throw Object.assign(new Error('cannot open'), { code: disk.open });
      }
      return real.openSync(path, flags, mode);
    },
  };
});

const example = readFileSync(
  new URL('../config.example/settings.example.yaml', import.meta.url),
  'utf8',
).replace('provider: none', 'provider: google');
const shipped = readFileSync(new URL('../policy.yaml', import.meta.url), 'utf8');
const ctx = { conversation: 'conversation-1' };
const SECRET = 'SECRET-outside-text';
const at = (time: string, day = '09') => `2026-03-${day}T${time}:00-07:00`;
const TIMES = { start: at('10:00'), end: at('10:30') };
const LATER = { start: at('14:00'), end: at('14:30') };
const NOT_RESTORED =
  'This makes a new copy of the event. Guest responses, reminders and similar extras are not restored.';
const HOUR = 60 * 60_000;

let folder: string;
let policyPath: string;
let settingsPath: string;
let undoPath: string;
let clock: FakeClock;
let calendar: FakeCalendar;
let chat: FakeChat;
let guard: CalendarGuard;
let gate: Gate;
let route: ChatRoute;
let logFails: (entry: LogEntry) => boolean;
let log: { write(entry: LogEntry): void };

/** A new gate on the same folder and calendar, as after a restart. */
function boot(parts: { undoPath?: string } = { undoPath }): void {
  chat = new FakeChat({ clock });
  gate = new Gate({ clock, log, guard, calendar, config: { policyPath, settingsPath }, ...parts });
  route = new ChatRoute({ gate, port: chat, clock, log, settingsPath });
}

beforeEach(() => {
  Object.assign(disk, {
    after: Number.POSITIVE_INFINITY,
    unsynced: false,
    renamed: false,
    open: '',
    steps: [],
  });
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-undo-')));
  policyPath = join(folder, 'policy.yaml');
  settingsPath = join(folder, 'settings.yaml');
  undoPath = join(folder, 'undo.json');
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
const logged = () =>
  logText()
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line) as LogEntry)
    .map((e) => `${e.action}:${e.decision}:${e.rule}:${e.result ?? ''}`);
const records = (): { actionId: string; state: string; at: number; calendarId: string }[] =>
  JSON.parse(readFileSync(undoPath, 'utf8')).records;
/** The changes that count towards the limit (R1A). */
const counted = () => JSON.parse(readFileSync(join(folder, 'limit.json'), 'utf8')).changes;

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
const live = () => calendar.events().filter((event) => event.status !== 'cancelled');
const writes = () =>
  calendar.requests.filter((r) => r.method !== 'listEvents' && r.method !== 'getEvent');
const changed = () => writes().filter((r) => r.applied);

const create = (more: object = {}) =>
  gate.handle('create_event', { title: 'Planning', ...LATER, guests: [], ...more }, ctx);
const move = (eventId: string, times: object = LATER) =>
  gate.handle('move_event', { eventId, ...times }, ctx);
const cancel = (eventId: string) => gate.handle('cancel_event', { eventId }, ctx);
const undo = (actionId?: string) => gate.handle('undo', actionId ? { actionId } : {}, ctx);

const codeIn = (text: string) => /"yes (\d{6})"/.exec(text)![1]!;
const question = () => chat.sent.findLast((text) => text.startsWith('Inky asks'))!;
async function say(text: string): Promise<void> {
  await chat.asUser(text);
  await route.idle();
}
const yes = () => say(`yes ${codeIn(question())}`);
const reply = () => chat.sent.at(-1)!;

const idOf = (response: GateResponse) =>
  (response as Extract<GateResponse, { status: 'ok' }>).result['eventId'] as string;

/** Runs a request, with its "yes" if it asks for one. */
async function done(request: Promise<GateResponse>): Promise<GateResponse> {
  const response = await request;
  if (response.status === 'pending_approval') await yes();
  else expect(response).toMatchObject({ status: 'ok' });
  return response;
}

/** A response that refuses, having changed nothing since `before`. */
async function refuses(
  request: Promise<GateResponse>,
  reason: string,
  words: string,
): Promise<GateResponse> {
  const before = calendar.events();
  const sent = writes().length;
  const questions = chat.sent.length;
  const response = await request;
  expect(response).toMatchObject({ reason, message: expect.stringContaining(words) });
  expect(writes()).toHaveLength(sent);
  expect(calendar.events()).toEqual(before);
  expect(chat.sent).toHaveLength(questions);
  return response;
}

describe('a solo create or move is undone without asking (R8.2, R8.3)', () => {
  test('a create is removed, once', async () => {
    const made = await create();
    const response = await undo();
    expect(response).toMatchObject({
      status: 'ok',
      result: { eventId: idOf(made), undone: made.actionId },
    });
    expect(live()).toEqual([]);
    expect(writes().at(-1)!.args[1]).toMatchObject({ sendUpdates: 'none' });
    expect(chat.sent).toEqual([]);
    expect(logged().slice(-2)).toEqual([
      'undo_create:allow:undo_create.solo:',
      'undo_create:result:ok:ok',
    ]);
    await refuses(undo(made.actionId), 'already_undone', 'already undone');
    await refuses(undo(), 'nothing_to_undo', 'nothing to undo');
  });

  test('a move goes back to the old time, in the old zone, with the etag just read', async () => {
    seed('mine', { start: { dateTime: TIMES.start, timeZone: 'America/New_York' } });
    calendar.externalEdit('mine', { description: 'Agenda' });
    const moved = await move('mine');
    const { etag } = stored('mine');
    const response = await undo();
    expect(response).toMatchObject({
      status: 'ok',
      result: {
        eventId: 'mine',
        undone: moved.actionId,
        start: '2026-03-09T13:00:00-04:00',
        end: '2026-03-09T13:30:00-04:00',
      },
    });
    expect(writes().at(-1)!.args.slice(1)).toEqual([
      {
        start: '2026-03-09T13:00:00-04:00',
        end: '2026-03-09T13:30:00-04:00',
        timeZone: 'America/New_York',
      },
      { ifMatch: etag, sendUpdates: 'none' },
    ]);
  });

  test("an undo cannot be undone, and naming an undo's ID finds nothing (R8.5)", async () => {
    await create();
    const undone = await undo();
    await refuses(undo(undone.actionId), 'nothing_to_undo', 'no change with that ID');
    expect(records()).toHaveLength(1);
  });

  test('into a time now busy it is done and names the overlap (R7.12)', async () => {
    seed('mine');
    await move('mine');
    seed('busy', { summary: SECRET });
    const response = await undo();
    expect(response).toMatchObject({
      status: 'ok',
      note: expect.stringMatching(/^This overlaps: Monday 2026-03-09 10:00 /),
      result: { overlaps: [{ eventId: 'busy', untrusted: { title: SECRET } }] },
    });
    const { result, ...own } = response as Extract<GateResponse, { status: 'ok' }>;
    expect(JSON.stringify(own)).not.toContain(SECRET);
    expect(logText()).not.toContain(SECRET);
  });
});

describe('what involves others is asked about again (R8.3)', () => {
  test('a create with a guest', async () => {
    await done(create({ guests: ['Sam'] }));
    const response = await undo();
    expect(response).toMatchObject({ status: 'pending_approval' });
    expect(question()).toContain('Action: Undo: remove the event that was created\n');
    expect(question()).toContain('Guest: «sam@example.com»\n');
    expect(question()).toContain('Guests may be notified again.');
    expect(live()).toHaveLength(1);
    await yes();
    expect(live()).toEqual([]);
    expect(reply()).toBe(
      'Done: Undo: remove the event that was created, Monday 2026-03-09 14:00 (UTC-07:00).',
    );
    expect(calendar.invites.map((i) => i.kind)).toEqual(['invite', 'cancellation']);
    expect(logged().slice(-3)).toEqual([
      'undo_create:ask:undo_create.others:',
      'undo_create:approved:user:',
      'undo_create:result:ok:ok',
    ]);
  });

  test('a move', async () => {
    seed('meeting', withSam);
    await done(move('meeting'));
    await undo();
    expect(question()).toContain('Start: Monday 2026-03-09 10:00');
    expect(question()).toContain('Old start: Monday 2026-03-09 14:00');
    expect(question()).toContain('Guests may be notified again.');
    expect(stored('meeting').start.dateTime).toBe(LATER.start);
    await yes();
    expect(stored('meeting').start.dateTime).toBe(TIMES.start);
    expect(calendar.invites.map((i) => i.kind)).toEqual(['update', 'update']);
  });

  test.each<[string, Partial<CalEvent>, boolean]>([
    ['no one else', {}, false],
    ['guests left out, so it cannot be told', { attendeesOmitted: true }, true],
    ['an organizer that is not known', { organizer: undefined }, true],
  ])('asked about an event with %s: guests may be notified is %s', async (_, extra, said) => {
    writeFileSync(
      policyPath,
      shipped.replace(/undo_move: .*/, 'undo_move: { solo: ask, others: ask }'),
    );
    seed('e', extra);
    await done(move('e'));
    expect(await undo()).toMatchObject({ status: 'pending_approval' });
    expect(question()).toContain('Action: Undo: move the event back\n');
    expect(question().includes('Guests may be notified again.')).toBe(said);
  });

  test('a cancel makes a new copy, and both messages say what is lost (R8.2)', async () => {
    seed('meeting', {
      ...withSam,
      summary: 'Lunch',
      description: 'Food',
      location: 'Cafe',
      transparency: 'transparent',
    });
    await done(cancel('meeting'));
    const response = await undo();
    expect(response).toMatchObject({ status: 'pending_approval' });
    expect(question()).toContain(NOT_RESTORED);
    expect(question()).toContain('Guests may be notified again.');
    expect(live()).toEqual([]);
    await yes();
    const [copy] = live();
    expect(copy!.id).not.toBe('meeting');
    expect(copy).toMatchObject({
      summary: 'Lunch',
      description: 'Food',
      location: 'Cafe',
      transparency: 'transparent',
      start: { dateTime: TIMES.start, timeZone: 'America/Los_Angeles' },
      end: { dateTime: TIMES.end, timeZone: 'America/Los_Angeles' },
      attendees: [{ email: 'sam@example.com' }],
    });
    expect(reply()).toContain(`Done: Undo: create the cancelled event again`);
    expect(reply()).toContain(NOT_RESTORED);
    expect(calendar.invites.map((i) => i.kind)).toEqual(['cancellation', 'invite']);
  });

  test('a policy that allows the undo of a solo cancel still says what is lost', async () => {
    seed('mine');
    await done(cancel('mine'));
    expect(await undo()).toMatchObject({ status: 'ok', note: NOT_RESTORED });
    expect(live()).toHaveLength(1);
  });

  test('"no" changes nothing, and it can be asked again', async () => {
    await done(create({ guests: ['Sam'] }));
    await undo();
    await say(`no ${codeIn(question())}`);
    expect(live()).toHaveLength(1);
    expect(await undo()).toMatchObject({ status: 'pending_approval' });
  });

  test.each<[string, Partial<CalEvent>, Partial<CalEvent>]>([
    ['guests then but none now', withSam, { attendees: [] }],
    ['guests now but none then', {}, withSam],
  ])('a move of an event with %s is not undone', async (_, had, has) => {
    seed('e', had);
    await done(move('e'));
    calendar.externalEdit('e', has);
    await refuses(undo(), 'event_changed', 'was changed');
  });

  // The same address, so the event counts as unchanged, but it is or is no longer the user's own.
  const entry = (self: boolean) => ({ attendees: [{ email: 'owner@example.com', self }] });

  test.each([
    ['others then, solo now', false, true],
    ['solo then, others now', true, false],
  ])('%s counts as involving others', async (_, then, now) => {
    seed('e', entry(then));
    await done(move('e'));
    calendar.externalEdit('e', entry(now));
    expect(await undo()).toMatchObject({ status: 'pending_approval' });
    expect(changed()).toHaveLength(1);
  });

  test("a create with the user's own address as guest", async () => {
    await done(create({ guests: [calendar.userEmail] }));
    expect(await undo()).toMatchObject({ status: 'pending_approval' });
  });

  test.each<[string, Partial<CalEvent>, string]>([
    ['someone else organized', { organizer: { email: 'lee@example.com' } }, 'did not organize'],
    ['with no known organizer', { organizer: undefined }, 'did not organize'],
    ['with an organizer without "self"', { organizer: { email: 'owner@example.com' } }, 'organize'],
    ['with guests left out', { ...withSam, attendeesOmitted: true }, 'full guest list'],
    ['with guests left out and none listed', { attendeesOmitted: true }, 'full guest list'],
    ['with a guest of no address', { attendees: [{ email: 'x' }] }, 'full guest list'],
  ])('a cancel %s is never restored, whatever the policy says', async (_, extra, words) => {
    await create();
    seed('meeting', extra);
    await done(cancel('meeting'));
    const only = (value: string) =>
      shipped.replace(/undo_cancel: .*/, `undo_cancel: { solo: ${value}, others: ${value} }`);
    for (const policy of [shipped, only('ask'), only('allow'), only('refuse')]) {
      writeFileSync(policyPath, policy);
      await refuses(undo(), 'cannot_restore', words);
    }
  });

  test('a policy that refuses, and one that stops refusing after the question', async () => {
    await done(create({ guests: ['Sam'] }));
    const refusing = shipped.replace(/undo_create: .*/, 'undo_create: refuse');
    writeFileSync(policyPath, refusing);
    await refuses(undo(), 'policy', 'policy does not allow');
    writeFileSync(policyPath, shipped);
    await undo();
    writeFileSync(policyPath, refusing);
    await yes();
    expect(live()).toHaveLength(1);
    expect(reply()).toContain('The policy does not allow this.');
  });
});

describe('the undo of a solo cancel (Q2)', () => {
  /** Cancels a solo event, which still asks. */
  async function cancelled(extra: Partial<CalEvent> = {}): Promise<GateResponse> {
    seed('mine', extra);
    const response = await cancel('mine');
    expect(response).toMatchObject({ status: 'pending_approval' });
    await yes();
    expect(live().map((e) => e.id)).not.toContain('mine');
    return response;
  }
  const inserts = () => writes().filter((r) => r.method === 'insertEvent');

  test('makes a new copy at once, without a code, and says what is lost', async () => {
    const original = await cancelled({
      summary: 'Focus',
      start: { dateTime: TIMES.start, timeZone: 'America/New_York' },
      end: { dateTime: TIMES.end, timeZone: 'America/New_York' },
      transparency: 'transparent',
    });
    const messages = chat.sent.length;
    const response = await undo();
    expect(response).toMatchObject({
      status: 'ok',
      note: NOT_RESTORED,
      result: { undone: original.actionId },
    });
    expect(chat.sent).toHaveLength(messages);
    expect(live()).toHaveLength(1);
    const [copy] = live();
    expect(copy!.id).not.toBe('mine');
    expect(copy!.id).toBe(idOf(response));
    expect(copy).toMatchObject({ summary: 'Focus', transparency: 'transparent' });
    expect(copy!.attendees ?? []).toEqual([]);
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0]!.args).toMatchObject([
      {
        start: { dateTime: '2026-03-09T13:00:00-04:00', timeZone: 'America/New_York' },
        end: { dateTime: '2026-03-09T13:30:00-04:00', timeZone: 'America/New_York' },
      },
      { sendUpdates: 'none' },
    ]);
    expect(calendar.invites).toEqual([]);
    expect(logged().slice(-2)).toEqual([
      'undo_cancel:allow:undo_cancel.solo:',
      'undo_cancel:result:ok:ok',
    ]);
  });

  test('once, by name too', async () => {
    const original = await cancelled();
    expect(await undo()).toMatchObject({ status: 'ok' });
    await refuses(undo(original.actionId), 'already_undone', 'already undone');
    expect(inserts()).toHaveLength(1);
  });

  test('two at once make one copy', async () => {
    await cancelled();
    const both = await Promise.all([undo(), undo()]);
    expect(both.map((r) => r.status).sort()).toEqual(['ok', 'refused']);
    expect(both.find((r) => r.status === 'refused')).toMatchObject({ reason: 'already_undone' });
    expect(inserts()).toHaveLength(1);
    expect(live()).toHaveLength(1);
  });

  /** The undo asks, and creates nothing before "yes". */
  async function asks(): Promise<void> {
    expect(await undo()).toMatchObject({ status: 'pending_approval' });
    expect(question()).toContain('Action: Undo: create the cancelled event again');
    expect(inserts()).toEqual([]);
    expect(live()).toEqual([]);
  }

  test.each<[string, Partial<CalEvent>]>([
    ['a guest', withSam],
    ['only a resource as guest', { attendees: [{ email: 'room@example.com', resource: true }] }],
    ['only an attendee without "self"', { attendees: [{ email: 'owner@example.com' }] }],
  ])('of an event with %s asks', async (_, extra) => {
    await cancelled(extra);
    await asks();
  });

  test('of an event that got a guest while the cancel was asked about asks', async () => {
    seed('mine');
    await cancel('mine');
    calendar.externalEdit('mine', withSam);
    await yes();
    expect(changed()).toEqual([]);
    await yes();
    expect(changed()).toHaveLength(1);
    await asks();
  });

  test('a record that says solo but lists a guest asks', async () => {
    await cancelled();
    const file = JSON.parse(readFileSync(undoPath, 'utf8'));
    expect(file.records[0].involvedOthers).toBe(false);
    file.records[0].before.guests = ['sam@example.com'];
    writeFileSync(undoPath, JSON.stringify(file));
    await asks();
    expect(calendar.invites).toEqual([]);
  });

  test('is refused if the old event is back', async () => {
    await cancelled();
    calendar.externalEdit('mine', { status: 'confirmed' });
    await refuses(undo(), 'event_changed', 'on your calendar again');
  });

  test('is refused while stopped', async () => {
    await cancelled();
    await say('stop');
    await refuses(undo(), 'stopped', 'stopped');
  });

  test('is refused if the result of the cancel was never learned', async () => {
    seed('mine');
    await cancel('mine');
    calendar.lostReply();
    await yes();
    await refuses(undo(), 'cannot_restore', 'does not know whether');
    expect(inserts()).toEqual([]);
  });

  test('is not sent again after its reply was lost', async () => {
    await cancelled();
    calendar.lostReply();
    expect(await undo()).toMatchObject({ reason: 'unknown_result' });
    await refuses(undo(), 'already_undone', 'has not learned its result');
    expect(inserts()).toHaveLength(1);
    expect(live()).toHaveLength(1);
  });

  test('a policy that refuses it is obeyed, and nothing older is undone', async () => {
    await create();
    await cancelled();
    writeFileSync(
      policyPath,
      shipped.replace(/undo_cancel: .*/, 'undo_cancel: { solo: refuse, others: ask }'),
    );
    await refuses(undo(), 'policy', 'The policy does not allow this.');
    await refuses(undo(), 'policy', 'The policy does not allow this.');
    expect(logged().at(-1)).toBe('undo_cancel:refuse:undo_cancel.solo:');
  });
});

describe('the event changed since (R8.4)', () => {
  test.each<[string, Partial<CalEvent>]>([
    ['title', { summary: 'Other' }],
    ['description', { description: 'Other' }],
    ['location', { location: 'Other' }],
    ['time', { start: { dateTime: at('13:00') } }],
    ['guests', withSam],
    ['status', { status: 'tentative' }],
    ['organizer', { organizer: { email: 'lee@example.com' } }],
  ])('its %s: neither a create nor a move is undone', async (_, change) => {
    const made = await create();
    calendar.externalEdit(idOf(made), change);
    await refuses(undo(), 'event_changed', 'was changed');
    seed('mine', { start: { dateTime: at('11:00') }, end: { dateTime: at('11:30') } });
    await move('mine', { start: at('15:00'), end: at('15:30') });
    calendar.externalEdit('mine', change);
    await refuses(undo(), 'event_changed', 'was changed');
  });

  test("a guest's answer alone does not block it", async () => {
    seed('meeting', withSam);
    await done(move('meeting'));
    calendar.externalEdit('meeting', {
      attendees: [{ email: 'sam@example.com', responseStatus: 'accepted' }],
    });
    await done(undo());
    expect(stored('meeting').start.dateTime).toBe(TIMES.start);
  });

  test('an event that is gone, or became recurring', async () => {
    seed('mine');
    await move('mine');
    calendar.externalEdit('mine', { recurringEventId: 'series' });
    await refuses(undo(), 'recurring', 'recurring');
    calendar.externalEdit('mine', { status: 'cancelled' });
    await refuses(undo(), 'event_changed', 'no longer on your calendar');
  });

  test('a cancelled event that is back is not created a second time', async () => {
    seed('meeting', withSam);
    await done(cancel('meeting'));
    calendar.externalEdit('meeting', { status: 'confirmed' });
    await refuses(undo(), 'event_changed', 'on your calendar again');
  });

  test('changed after the question: refused, not asked again', async () => {
    seed('meeting', withSam);
    await done(move('meeting'));
    await undo();
    calendar.externalEdit('meeting', { summary: 'Other' });
    const questions = chat.sent.filter((text) => text.startsWith('Inky asks')).length;
    await yes();
    expect(changed()).toHaveLength(1);
    expect(reply()).toContain('was changed after Inky');
    expect(reply()).toContain('Its approval is used up.');
    expect(chat.sent.filter((text) => text.startsWith('Inky asks'))).toHaveLength(questions);
  });

  test.each(['move', 'cancel'])(
    'busy since the question of an undone %s: asked again (R3.4)',
    async (kind) => {
      seed('meeting', withSam);
      await done(kind === 'move' ? move('meeting') : cancel('meeting'));
      await undo();
      seed('new');
      await yes();
      expect(changed()).toHaveLength(1);
      expect(question()).toContain('because another event now takes that time');
      await yes();
      expect(changed()).toHaveLength(2);
      expect(reply()).toContain('This overlaps: «Review», Monday 2026-03-09 10:00');
    },
  );
});

describe('the old time is past (R7.7)', () => {
  test.each(['move', 'cancel'])('undo of a %s is refused, asked or not', async (kind) => {
    clock.setWallClock(at('09:00'));
    seed('meeting', withSam);
    await done(kind === 'move' ? move('meeting') : cancel('meeting'));
    clock.setWallClock(at('09:55'));
    await undo();
    const second = codeIn(question());
    clock.setWallClock(at('10:01'));
    await say(`yes ${second}`);
    expect(changed()).toHaveLength(1);
    expect(reply()).toContain('The start is in the past.');
    await refuses(undo(), 'invalid_request', 'in the past');
  });
});

describe('which action is undone (R8.1, R8.6)', () => {
  test('the latest, or the named one', async () => {
    const first = await create({ start: at('11:00'), end: at('11:30') });
    const second = await create();
    const third = await create({ start: at('15:00'), end: at('15:30') });
    await undo(second.actionId);
    expect(live().map((e) => e.id)).toEqual([idOf(first), idOf(third)]);
    await undo();
    expect(live().map((e) => e.id)).toEqual([idOf(first)]);
    await undo();
    expect(live()).toEqual([]);
  });

  test('two moves of one event are undone in turn, the older only after the newer', async () => {
    seed('mine');
    const first = await move('mine');
    await move('mine', { start: at('16:00'), end: at('16:30') });
    await refuses(undo(first.actionId), 'event_changed', 'was changed');
    await undo();
    await undo();
    expect(stored('mine').start.dateTime).toBe(TIMES.start);
  });

  test('nothing done, and an unknown ID', async () => {
    await refuses(undo(), 'nothing_to_undo', 'There is nothing to undo.');
    await refuses(undo('no-such-action'), 'nothing_to_undo', 'no change with that ID');
    expect(calendar.requests).toEqual([]);
    expect(logged().at(-1)).toBe('undo:refuse:nothing_to_undo:');
  });

  test('24 hours, not one millisecond more', async () => {
    seed('mine', { start: { dateTime: at('10:00') }, end: { dateTime: at('10:30') } });
    const moved = await move('mine');
    clock.advance(24 * HOUR - 1);
    writeFileSync(policyPath, shipped.replace(/undo_move: .*/, 'undo_move: refuse'));
    await refuses(undo(), 'policy', 'policy');
    writeFileSync(policyPath, shipped);
    clock.advance(1);
    await refuses(undo(), 'nothing_to_undo', '24 hours ago or more');
    await refuses(undo(moved.actionId), 'nothing_to_undo', '24 hours ago or more');
  });

  test('the 24 hours may end while the question is open', async () => {
    await done(create({ guests: ['Sam'] }));
    clock.advance(24 * HOUR - 60_000);
    await undo();
    clock.advance(60_000);
    await yes();
    expect(live()).toHaveLength(1);
    expect(reply()).toContain('24 hours ago or more');
  });

  test('old records are dropped when the file is next written', async () => {
    const old = await create();
    clock.advance(24 * HOUR);
    const next = await create({ start: at('15:00'), end: at('15:30') });
    expect(records().map((r) => r.actionId)).toEqual([next.actionId]);
    await refuses(undo(old.actionId), 'nothing_to_undo', 'no change with that ID');
  });

  test('a clock set back undoes nothing', async () => {
    await create();
    clock.setWallClock('2026-03-02T09:59:59-08:00');
    await refuses(undo(), 'internal_error', "computer's clock");
  });

  test('a newer action dated before an older one stays the latest', async () => {
    const first = await create({ start: at('11:00'), end: at('11:30') });
    clock.setWallClock('2026-02-27T10:00:00-08:00');
    // The clock was set back, so it is asked (R1A.6). The fake chat dates the "yes" by that clock,
    // so the gate is one that started then.
    boot();
    await done(create());
    clock.setWallClock('2026-03-02T11:00:00-08:00');
    await refuses(undo(), 'nothing_to_undo', '24 hours ago or more');
    // Writing does not drop the newer one and keep the older.
    await undo(first.actionId);
    expect(records()).toHaveLength(2);
  });
});

describe('once, also at the same time (R8.5)', () => {
  test('two direct undos', async () => {
    await create({ start: at('11:00'), end: at('11:30') });
    await create();
    const both = await Promise.all([undo(), undo()]);
    expect(both.map((r) => r.status).sort()).toEqual(['ok', 'refused']);
    expect(both.find((r) => r.status === 'refused')).toMatchObject({ reason: 'already_undone' });
    expect(changed()).toHaveLength(3);
    expect(live()).toHaveLength(1);
  });

  test.each(['create', 'move', 'cancel'])(
    'two open approvals for one %s, answered one after the other or together',
    async (kind) => {
      for (const together of [false, true]) {
        const id = `meeting${together ? 'b' : 'a'}`;
        seed(id, withSam);
        const request = {
          create: () => create({ guests: ['Sam'] }),
          move: () => move(id),
          cancel: () => cancel(id),
        }[kind]!;
        const action = await done(request());
        await undo(action.actionId);
        const first = codeIn(question());
        await undo(action.actionId);
        const second = codeIn(question());
        const sent = changed().length;
        if (together) {
          await Promise.all([chat.asUser(`yes ${first}`), chat.asUser(`yes ${second}`)]);
          await route.idle();
        } else {
          await say(`yes ${first}`);
          await say(`yes ${second}`);
        }
        expect(changed()).toHaveLength(sent + 1);
        expect(writes()).toHaveLength(sent + 1);
        expect(chat.sent.join('\n')).toContain('already');
      }
    },
  );

  test('a change is on record as unknown while it is being sent', async () => {
    const hold = calendar.holdReply('insertEvent');
    const creating = create();
    await hold.received;
    expect(records().map((r) => r.state)).toEqual(['unknown']);
    hold.release();
    await creating;
    expect(records().map((r) => r.state)).toEqual(['done']);
  });

  test('the claim is on disk before the undo is sent', async () => {
    await create();
    const hold = calendar.holdReply('deleteEvent');
    const undoing = undo();
    await hold.received;
    expect(records()[0]!.state).toBe('undoing');
    // Another gate on the same file, as after a crash at this point.
    boot();
    await refuses(undo(), 'already_undone', 'has not learned its result');
    hold.release();
    await undoing;
  });
});

describe('results that are not success (R7.10, R7.11)', () => {
  test.each(['create', 'move', 'cancel'])(
    'a %s with an unknown result is not undone, and nothing older in its place',
    async (kind) => {
      await create({ start: at('11:00'), end: at('11:30') });
      seed('meeting', withSam);
      calendar.lostReply();
      const request =
        kind === 'create' ? create() : kind === 'move' ? move('meeting') : cancel('meeting');
      const response = await request;
      if (response.status === 'pending_approval') await yes();
      const sent = writes().length;
      boot();
      await refuses(undo(), 'cannot_restore', 'does not know whether your latest change');
      await refuses(undo(response.actionId), 'cannot_restore', 'whether that change');
      expect(writes()).toHaveLength(sent);
    },
  );

  test.each(['offline', 'authExpired'] as const)(
    'a change that was certainly not made leaves no record: %s',
    async (fault) => {
      const made = await create();
      const get = calendar.insertEvent.bind(calendar);
      calendar.insertEvent = (event, options) => {
        calendar[fault] = true;
        return get(event, options);
      };
      expect(await create()).toMatchObject({ status: 'failed' });
      calendar[fault] = false;
      expect(records().map((r) => r.actionId)).toEqual([made.actionId]);
      expect(await undo()).toMatchObject({ result: { undone: made.actionId } });
    },
  );

  test('an undo that certainly failed can be tried again', async () => {
    await create();
    const remove = calendar.deleteEvent.bind(calendar);
    calendar.deleteEvent = (id, options) => {
      calendar.offline = true;
      return remove(id, options);
    };
    expect(await undo()).toMatchObject({ status: 'failed', reason: 'unreachable' });
    calendar.offline = false;
    calendar.deleteEvent = remove;
    expect(await undo()).toMatchObject({ status: 'ok' });
  });

  test.each([false, true])(
    'an undo with a lost reply is not tried again (asked: %s)',
    async (a) => {
      await create({ start: at('11:00'), end: at('11:30') });
      await done(create(a ? { guests: ['Sam'] } : {}));
      calendar.lostReply();
      const response = await undo();
      if (a) await yes();
      else expect(response).toMatchObject({ status: 'failed', reason: 'unknown_result' });
      await route.idle();
      expect(reply()).toContain('its result is unknown');
      const sent = writes().length;
      await refuses(undo(), 'already_undone', 'has not learned its result');
      expect(writes()).toHaveLength(sent);
    },
  );

  test('the calendar cannot be reached', async () => {
    await create();
    calendar.offline = true;
    expect(await undo()).toMatchObject({ status: 'failed', reason: 'unreachable' });
    calendar.offline = false;
    expect(await undo()).toMatchObject({ status: 'ok' });
  });

  test('a read that fails after a place under the limit was taken gives it back', async () => {
    seed('mine');
    await move('mine');
    let whileReading: unknown[] = [];
    vi.spyOn(calendar, 'listEvents').mockImplementationOnce(() => {
      whileReading = counted();
      return Promise.reject(new CalendarError('unreachable'));
    });
    expect(await undo()).toMatchObject({ status: 'failed', reason: 'unreachable' });
    expect(whileReading).toHaveLength(2);
    expect(counted()).toHaveLength(1);
    expect(changed()).toHaveLength(1);
  });

  test('raw error text goes nowhere', async () => {
    await create();
    calendar.getEvent = () => Promise.reject(new Error(SECRET));
    const response = await undo();
    expect(JSON.stringify(response) + logText() + chat.sent.join()).not.toContain(SECRET);
  });
});

describe('"stop" (R5.4, R5.5)', () => {
  test('refuses undo, and ends an open one for good', async () => {
    await done(create({ guests: ['Sam'] }));
    await undo();
    const code = codeIn(question());
    await say('stop');
    await refuses(undo(), 'stopped', 'stopped');
    await say('start');
    await say(`yes ${code}`);
    expect(live()).toHaveLength(1);
  });

  test('during the read sends nothing and leaves the record usable', async () => {
    await create();
    const hold = calendar.holdReply('getEvent');
    const undoing = undo();
    await hold.received;
    gate.stop('user');
    gate.start();
    hold.release();
    expect(await undoing).toMatchObject({ status: 'failed', reason: 'stopped' });
    expect(records()[0]!.state).toBe('done');
    expect(await undo()).toMatchObject({ status: 'ok' });
  });

  test('between the claim and the send gives the claim back', async () => {
    await create();
    const claim = UndoStore.prototype.claim;
    const spy = vi.spyOn(UndoStore.prototype, 'claim').mockImplementation(function (
      this: UndoStore,
      id,
    ) {
      const result = claim.call(this, id);
      gate.stop('user');
      return result;
    });
    expect(await undo()).toMatchObject({ status: 'failed', reason: 'stopped' });
    spy.mockRestore();
    expect(records()[0]!.state).toBe('done');
    expect(changed()).toHaveLength(1);
  });

  test('names an undo already sent', async () => {
    await create();
    const hold = calendar.holdReply('deleteEvent');
    const undoing = undo();
    await hold.received;
    await chat.asUser('stop');
    expect(reply()).toContain('Undo: remove the event that was created');
    hold.release();
    await undoing;
  });
});

describe('the log (R6.1, R6.3)', () => {
  test('no undo without its decision entry, and it stays undoable', async () => {
    await create();
    logFails = (entry) => entry.decision === 'allow';
    await refuses(undo(), 'log_unavailable', 'log');
    logFails = () => false;
    expect(await undo()).toMatchObject({ status: 'ok' });
  });
});

describe('the records', () => {
  test('are written whole, for their owner only, and survive a restart', async () => {
    const made = await create();
    expect(statSync(undoPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(folder).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    chmodSync(undoPath, 0o644);
    await create({ start: at('15:00'), end: at('15:30') });
    expect(statSync(undoPath).mode & 0o777).toBe(0o600);
    boot();
    expect(await undo(made.actionId)).toMatchObject({ status: 'ok' });
  });

  test('keep event text out of the log and the responses', async () => {
    writeFileSync(policyPath, shipped.replace('solo: refuse', 'solo: allow'));
    seed('mine', { summary: SECRET, description: SECRET, location: SECRET });
    const responses = [await done(cancel('mine')), await undo()];
    expect(readFileSync(undoPath, 'utf8')).toContain(SECRET);
    expect(JSON.stringify(responses)).not.toContain(SECRET);
    expect(logText()).not.toContain(SECRET);
  });

  test('of another calendar are not used', async () => {
    await create();
    writeFileSync(settingsPath, example.replace('id: primary', 'id: other'));
    calendar = new FakeCalendar({ beforeRequest: guard.beforeRequest, calendarId: 'other' });
    boot();
    await refuses(undo(), 'wrong_calendar', 'another calendar');
    expect(calendar.requests).toEqual([]);
  });

  test.each([
    ['not JSON', '{"version":1,'],
    ['of another shape', '{"version":2,"records":[]}'],
    ['with a record that is not one', '{"version":1,"records":[{}]}'],
    ['empty', ''],
  ])('a file that is %s is left alone, and says so', async (_, content) => {
    writeFileSync(undoPath, content);
    await refuses(undo(), 'internal_error', 'damaged or cannot be read');
    expect(await create()).toMatchObject({
      status: 'ok',
      note: 'Inky could not save what is needed to undo this, so it cannot be undone.',
    });
    expect(readFileSync(undoPath, 'utf8')).toBe(content);
    await refuses(undo(), 'internal_error', 'damaged or cannot be read');
  });

  test.each([
    ['missing', () => {}, 'nothing_to_undo', 'nothing to undo'],
    ['damaged', () => writeFileSync(undoPath, '{"version":1,'), 'internal_error', 'damaged'],
    ['not to be opened', () => void (disk.open = 'EACCES'), 'internal_error', 'cannot be read'],
    ['a folder', () => mkdirSync(undoPath), 'internal_error', 'cannot be read'],
  ])('a gate starts with a file that is %s, and answers as before', async (_, set, why, words) => {
    set();
    boot();
    await refuses(undo(), why, words);
  });

  test('a file that cannot be read just now at start is read when it is needed', async () => {
    await create();
    disk.open = 'EMFILE';
    boot();
    disk.open = '';
    expect(await undo()).toMatchObject({ status: 'ok' });
  });

  test('a link is not followed or replaced', async () => {
    const other = join(folder, 'other.json');
    writeFileSync(other, '{"version":1,"records":[]}');
    symlinkSync(other, undoPath);
    expect(() => new UndoStore(undoPath, clock)).not.toThrow(RuntimeLocationError);
    await refuses(undo(), 'internal_error', 'damaged or cannot be read');
  });

  test('cannot be kept inside the repository', () => {
    const inside = fileURLToPath(new URL('../undo.json', import.meta.url));
    expect(() => new UndoStore(inside, clock)).toThrow(RuntimeLocationError);
  });

  test('without a path for them a gate with a calendar is not built', () => {
    expect(() => boot({})).toThrow('a gate with a calendar needs a place for its undo records');
  });

  test('saved before the send but not after: said, and not undone', async () => {
    disk.after = 1;
    expect(await create()).toMatchObject({
      status: 'ok',
      note: expect.stringContaining('cannot be undone'),
    });
    disk.after = Number.POSITIVE_INFINITY;
    boot();
    await refuses(undo(), 'cannot_restore', 'does not know whether');
  });

  test('a claim that cannot be saved sends nothing', async () => {
    await create();
    disk.after = 0;
    await refuses(undo(), 'internal_error', 'could not save its undo records');
    disk.after = Number.POSITIVE_INFINITY;
    expect(await undo()).toMatchObject({ status: 'ok' });
  });

  test('a folder sync that fails after the claim sends nothing and keeps it usable', async () => {
    await create();
    disk.unsynced = true;
    await refuses(undo(), 'internal_error', 'so the undo was not sent');
    disk.unsynced = false;
    boot();
    expect(await undo()).toMatchObject({ status: 'ok' });
  });

  test('a folder sync that fails after the change leaves a record, and says nothing false', async () => {
    const hold = calendar.holdReply('insertEvent');
    const creating = create();
    await hold.received;
    disk.unsynced = true;
    hold.release();
    const made = await creating;
    expect(made).not.toHaveProperty('note');
    disk.unsynced = false;
    boot();
    expect(await undo()).toMatchObject({ result: { undone: made.actionId } });
  });
});

describe('a record that cannot be saved before the change (R8.1)', () => {
  const NOT_SAVED =
    'Inky could not save what it needs for undo. Nothing was changed. Check the disk.';

  test.each(['create', 'move', 'cancel'])('a solo or asked %s is not sent', async (kind) => {
    for (const asked of [false, true]) {
      // A solo cancel is asked about too.
      if (kind === 'cancel' && !asked) continue;
      const id = `meeting${asked}`;
      seed(id, asked ? withSam : {});
      const request = () =>
        ({
          create: () => create(asked ? { guests: ['Sam'] } : {}),
          move: () => move(id),
          cancel: () => cancel(id),
        })[kind]!();
      disk.after = 0;
      const before = calendar.events();
      const response = await request();
      if (asked) {
        await yes();
        expect(reply()).toContain(`${NOT_SAVED} Its approval is used up.`);
        expect(logged().at(-1)).toContain(':result:failed:internal_error');
        const code = codeIn(question());
        disk.after = Number.POSITIVE_INFINITY;
        await say(`yes ${code}`);
      } else {
        expect(response).toMatchObject({
          status: 'failed',
          reason: 'internal_error',
          message: NOT_SAVED,
        });
        expect(logged().at(-1)).toContain(':result:failed:internal_error');
      }
      expect(calendar.events()).toEqual(before);
      expect(writes()).toEqual([]);
      disk.after = Number.POSITIVE_INFINITY;
    }
  });

  test('also if the log cannot take the refusal', async () => {
    disk.after = 0;
    logFails = (entry) => entry.decision === 'result';
    expect(await create()).toMatchObject({ message: expect.stringContaining(NOT_SAVED) });
    expect(writes()).toEqual([]);
  });

  test('space freed and a restart: the older change is the latest, as nothing came after', async () => {
    const older = await create({ start: at('11:00'), end: at('11:30') });
    disk.after = 0;
    expect(await create()).toMatchObject({ status: 'failed' });
    expect(live().map((e) => e.id)).toEqual([idOf(older)]);
    disk.after = Number.POSITIVE_INFINITY;
    boot();
    expect(await undo()).toMatchObject({ result: { undone: older.actionId } });
    expect(live()).toEqual([]);
  });

  test('a folder sync that fails: nothing is sent and no record stays', async () => {
    const older = await create({ start: at('11:00'), end: at('11:30') });
    disk.unsynced = true;
    expect(await create()).toMatchObject({ status: 'failed', message: NOT_SAVED });
    expect(changed()).toHaveLength(1);
    expect(records().map((r) => r.actionId)).toEqual([older.actionId]);
    disk.unsynced = false;
    boot();
    expect(await undo()).toMatchObject({ result: { undone: older.actionId } });
  });

  test('a record that cannot be taken out again is left out, and blocks after a restart', async () => {
    const older = await create({ start: at('11:00'), end: at('11:30') });
    // The record reaches the file, its sync fails, and so does the rename that would remove it.
    Object.assign(disk, { unsynced: true, after: 1 });
    expect(await create()).toMatchObject({ status: 'failed' });
    expect(records()).toHaveLength(2);
    expect(new UndoStore(undoPath, clock).choose(undefined)).toMatchObject({
      reason: 'cannot_restore',
    });
    Object.assign(disk, { unsynced: false, after: Number.POSITIVE_INFINITY });
    expect(await undo()).toMatchObject({ result: { undone: older.actionId } });
  });

  test.each(['EMFILE', 'EIO'])('a passing failure to read (%s) sends nothing', async (code) => {
    await create({ start: at('11:00'), end: at('11:30') });
    disk.open = code;
    expect(await create()).toMatchObject({ status: 'failed', message: NOT_SAVED });
    await refuses(undo(), 'internal_error', 'cannot be read');
    expect(changed()).toHaveLength(1);
  });

  test('a file without permission to read it lets the change run, and says so', async () => {
    await create({ start: at('11:00'), end: at('11:30') });
    disk.open = 'EACCES';
    expect(await create()).toMatchObject({
      status: 'ok',
      note: expect.stringContaining('cannot be undone'),
    });
    await refuses(undo(), 'internal_error', 'damaged or cannot be read');
    // Readable again in the same run: the change that could not be saved is still the latest.
    disk.open = '';
    await refuses(undo(), 'cannot_restore', 'could not save');
  });
});

describe('a save that fails after the change (R8.1)', () => {
  test('the record stays unknown, and a new store refuses an unnamed undo', async () => {
    await create({ start: at('11:00'), end: at('11:30') });
    disk.after = 1;
    expect(await create()).toMatchObject({
      status: 'ok',
      note: expect.stringContaining('cannot be undone'),
    });
    expect(records().map((r) => r.state)).toEqual(['done', 'unknown']);
    disk.after = Number.POSITIVE_INFINITY;
    expect(new UndoStore(undoPath, clock).choose(undefined)).toMatchObject({
      reason: 'cannot_restore',
    });
  });
});

describe('a record dated later than the clock reads', () => {
  test('refuses an unnamed undo and its own, but not another named one, and is kept', async () => {
    const other = await create({ start: at('11:00'), end: at('11:30') });
    const now = clock.now().getTime();
    clock.advance(12 * HOUR);
    const ahead = await create({ start: at('15:00', '20'), end: at('15:30', '20') });
    clock.setWallClock(new Date(now + HOUR).toISOString());
    const causes = 'either the clock is wrong now, or it was wrong when the change was made';
    await refuses(undo(), 'internal_error', causes);
    await refuses(undo(ahead.actionId), 'internal_error', causes);
    // The clock reads earlier than at a counted change, so this is asked (R1A.6).
    expect(await done(undo(other.actionId))).toMatchObject({ status: 'pending_approval' });
    expect(reply()).toMatch(/^Done: /);
    expect(records().map((r) => r.actionId)).toContain(ahead.actionId);
  });
});

describe('what the review found untested', () => {
  test('an unexpected error during a change leaves it unknown', async () => {
    await create({ start: at('11:00'), end: at('11:30') });
    calendar.insertEvent = () => Promise.reject(new Error(SECRET));
    expect(await create()).toMatchObject({ reason: 'unknown_result' });
    expect(records().map((r) => r.state)).toEqual(['done', 'unknown']);
    await refuses(undo(), 'cannot_restore', 'does not know whether');
  });

  test('an unexpected error during an undo keeps the claim', async () => {
    await create();
    calendar.deleteEvent = () => Promise.reject(new Error(SECRET));
    expect(await undo()).toMatchObject({ reason: 'unknown_result' });
    expect(records()[0]!.state).toBe('undoing');
    await refuses(undo(), 'already_undone', 'has not learned its result');
  });

  test("guests in the calendar's reply to the change count as others", async () => {
    const insert = calendar.insertEvent.bind(calendar);
    calendar.insertEvent = async (event, options) => ({
      ...(await insert(event, options)),
      attendees: [{ email: 'owner@example.com' }],
    });
    const made = await create();
    // The same address, so the event counts as unchanged, and now it is solo.
    calendar.externalEdit(idOf(made), {
      attendees: [{ email: 'owner@example.com', self: true }],
    });
    expect(await undo()).toMatchObject({ status: 'pending_approval' });
  });

  test('a restored event marks guests who are not in the list, and leaves the user out', async () => {
    seed('meeting', {
      attendees: [
        { email: 'owner@example.com', self: true },
        { email: 'sam@example.com' },
        { email: 'stranger@example.net' },
      ],
    });
    await done(cancel('meeting'));
    await undo();
    expect(question()).toContain('Guest: «stranger@example.net» (not in your list)\n');
    expect(question()).toContain('Guest: «sam@example.com»\n');
    expect(question()).not.toContain('owner@example.com');
    await yes();
    expect(live()[0]!.attendees!.map((guest) => guest.email)).toEqual([
      'sam@example.com',
      'stranger@example.net',
    ]);
  });
});

describe('a cancelled event comes back with its visibility', () => {
  const COPY_PRIVATE =
    "The event's visibility could not be restored, so the copy is private. Check it in your calendar.";
  const insert = () => writes().findLast((r) => r.method === 'insertEvent')!.args[0];
  const stored = () => JSON.parse(readFileSync(undoPath, 'utf8')).records[0].before;

  async function cancelled(extra: Partial<CalEvent> = {}): Promise<void> {
    seed('mine', extra);
    await cancel('mine');
    await yes();
  }

  /** A record made before visibility was kept. */
  function forget(): void {
    const file = JSON.parse(readFileSync(undoPath, 'utf8'));
    delete file.records[0].before.visibility;
    writeFileSync(undoPath, JSON.stringify(file));
    boot();
  }

  test.each(['public', 'private', 'confidential'])('%s', async (visibility) => {
    await cancelled({ visibility });
    expect(stored()).toMatchObject({ visibility });
    expect(await undo()).toMatchObject({ status: 'ok', note: NOT_RESTORED });
    expect(insert()).toMatchObject({ visibility });
    expect(live()[0]).toMatchObject({ visibility });
  });

  test.each([undefined, 'default'])('%s is left to the calendar', async (visibility) => {
    await cancelled(visibility === undefined ? {} : { visibility });
    expect(stored()).toMatchObject({ visibility: 'default' });
    expect(await undo()).toMatchObject({ status: 'ok', note: NOT_RESTORED });
    expect(insert()).not.toHaveProperty('visibility');
  });

  test('one that is not known makes the copy private, and the user is told its name', async () => {
    await cancelled({ visibility: SECRET });
    const response = await undo();
    expect(response).toMatchObject({ status: 'ok', note: `${NOT_RESTORED} ${COPY_PRIVATE}` });
    expect(insert()).toMatchObject({ visibility: 'private' });
    expect(chat.sent.at(-1)).toBe(
      `Visibility: the cancelled event's cannot be restored, because Inky does not know the value «${SECRET}». The copy is private.`,
    );
    expect(JSON.stringify(response)).not.toContain(SECRET);
    expect(JSON.stringify(logged())).not.toContain(SECRET);
  });

  test('a record without it still loads, and the user is told', async () => {
    await cancelled({ visibility: 'private' });
    forget();
    expect(await undo()).toMatchObject({
      status: 'ok',
      note: `${NOT_RESTORED} ${COPY_PRIVATE}`,
    });
    expect(insert()).toMatchObject({ visibility: 'private' });
    expect(chat.sent.at(-1)).toContain('because Inky did not record it. The copy is private.');
  });

  const sam = { attendees: [{ email: 'sam@example.com' }] };

  test('the question of an asked undo names it, and the approval sends it', async () => {
    await cancelled({ ...sam, visibility: 'private' });
    await undo();
    expect(question()).toContain('\nVisibility: private\n');
    await yes();
    expect(live()[0]).toMatchObject({ visibility: 'private' });
  });

  test('the question says that it cannot be restored', async () => {
    await cancelled({ ...sam, visibility: 'new-kind' });
    await undo();
    expect(question()).toContain(
      'because Inky does not know the value «new-kind». The copy is private.',
    );
    await yes();
    expect(live()[0]).toMatchObject({ visibility: 'private' });
    expect(reply()).toContain(COPY_PRIVATE);
  });
});

/** A calendar on which, after a write, a second request follows that "stop" then refuses. */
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
    undoPath,
    config: { policyPath, settingsPath },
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

describe('"stop" after the write of an undo has gone out keeps the claim (R8.5)', () => {
  test('a direct undo', async () => {
    await create();
    writesThenAsks();
    expect(await undo()).toMatchObject({ status: 'failed', reason: 'unknown_result' });
    expect(changed()).toHaveLength(2);
    expect(records().map((r) => r.state)).toEqual(['undoing']);
  });

  test('an approved undo', async () => {
    await done(create({ guests: ['Sam'] }));
    writesThenAsks();
    await undo();
    await yes();
    expect(changed()).toHaveLength(2);
    expect(records().map((r) => r.state)).toEqual(['undoing']);
  });
});

/** Records a change with `begin`, and says what became of it. */
function record(store: UndoStore, id: string, proposal: FrozenProposal, outcome: Outcome): void {
  const tell = store.begin(id, proposal, undefined, 'UTC');
  if (typeof tell !== 'function') throw new Error('not recorded');
  tell(outcome);
}

describe('more gaps of the T9b review', () => {
  test('an older record dated ahead blocks an unnamed undo behind a normal latest one', async () => {
    const now = clock.now().getTime();
    clock.advance(12 * HOUR);
    await create({ start: at('15:00', '20'), end: at('15:30', '20') });
    clock.setWallClock(new Date(now + HOUR).toISOString());
    // The clock was set back, so both are asked (R1A.6).
    const latest = await done(create({ start: at('11:00'), end: at('11:30') }));
    await refuses(undo(), 'internal_error', 'dated later than');
    expect(await done(undo(latest.actionId))).toMatchObject({ status: 'pending_approval' });
    expect(reply()).toMatch(/^Done: /);
  });

  test('a record kept in memory is there once after a later save', async () => {
    writeFileSync(undoPath, 'damaged');
    const store = new UndoStore(undoPath, clock);
    const proposal = {
      action: 'cancel_event' as const,
      calendarId: 'primary',
      eventId: 'mine',
      fingerprint: 'print',
      sendUpdates: 'none' as const,
    };
    record(store, 'unsaved', proposal, { sent: 'unknown' });
    rmSync(undoPath);
    store.begin('saved', proposal, undefined, 'UTC');
    const ids = (all: { actionId: string }[]) => all.map((one) => one.actionId);
    expect(ids(store.read())).toEqual(['unsaved', 'saved']);
    expect(ids(records())).toEqual(['unsaved', 'saved']);
  });
});

// What a change costs with a full day of records does not depend on the machine here: what is parsed
// and serialized is counted.
describe('a change stays cheap when there are many records', () => {
  const COUNT = 500;
  afterEach(() => vi.restoreAllMocks());

  /** Records of about 8 KB each, as another run left them. */
  function fill(): void {
    const long = 'x'.repeat(8000);
    const times = { start: TIMES.start, end: TIMES.end, timeZone: 'America/Los_Angeles' };
    const before = {
      title: 'Old',
      description: long,
      location: '',
      ...times,
      transparency: 'opaque',
      guests: [],
      guestsComplete: true,
    };
    const all = Array.from({ length: COUNT }, (_, n) => ({
      actionId: `old${n}`,
      kind: 'move',
      calendarId: 'primary',
      eventId: `event${n}`,
      at: clock.now().getTime(),
      state: 'undone',
      involvedOthers: false,
      organizerIsUser: true,
      before,
      after: 'print',
    }));
    writeFileSync(undoPath, `${JSON.stringify({ version: 1, records: all })}\n`);
  }

  /** How often the whole file was parsed, and how many records were serialized. */
  function costs() {
    const parse = vi.spyOn(JSON, 'parse');
    const stringify = vi.spyOn(JSON, 'stringify');
    return () => ({
      parsed: parse.mock.calls.filter(([text]) => text.startsWith('{"version"')).length,
      serialized: stringify.mock.calls.filter(
        ([value]) =>
          typeof value === 'object' &&
          value !== null &&
          'actionId' in value &&
          'organizerIsUser' in value,
      ).length,
    });
  }

  const proposal = (eventId: string) => ({
    action: 'create_event' as const,
    calendarId: 'primary',
    eventId,
    title: '',
    description: '',
    location: '',
    guests: [],
    start: TIMES.start,
    end: TIMES.end,
    timeZone: 'America/Los_Angeles',
    transparency: 'opaque' as const,
    sendUpdates: 'none' as const,
  });

  test('they are read and serialized at start, not at the first change', async () => {
    fill();
    let cost = costs();
    boot();
    expect(cost()).toEqual({ parsed: 1, serialized: COUNT });
    vi.restoreAllMocks();
    cost = costs();
    expect(await create()).toMatchObject({ status: 'ok' });
    // The new record alone, before the change and after it.
    expect(cost()).toEqual({ parsed: 0, serialized: 2 });
  });

  test('neither a create, a move nor an undo reads or writes out the old ones again', async () => {
    fill();
    seed('mine');
    await create();
    const cost = costs();
    await done(move('mine', { start: at('11:00'), end: at('11:30') }));
    await done(undo());
    await create({ start: at('15:00'), end: at('15:30') });
    const { parsed, serialized } = cost();
    expect(parsed).toBe(0);
    // Each new record twice, and each of the two writes of the undo.
    expect(serialized).toBe(6);
    vi.restoreAllMocks();
    expect(records()).toHaveLength(COUNT + 3);
    expect(
      records()
        .slice(-3)
        .map((one) => one.state),
    ).toEqual(['done', 'undone', 'done']);
  });

  test('what is written is what a whole serialization would be', async () => {
    await create();
    await create({ start: at('15:00'), end: at('15:30') });
    await undo();
    const file = readFileSync(undoPath, 'utf8');
    expect(file).toBe(`${JSON.stringify(JSON.parse(file))}\n`);
  });

  test('a file changed by someone else is read again, also at the same length', () => {
    const store = new UndoStore(undoPath, clock);
    record(store, 'first', proposal('a'), { sent: 'done', written: seed('made') });
    expect(store.read().map((one) => one.eventId)).toEqual(['a']);
    const file = readFileSync(undoPath, 'utf8');
    writeFileSync(undoPath, file.replace('"eventId":"a"', '"eventId":"b"'));
    expect(store.read().map((one) => one.eventId)).toEqual(['b']);
    store.begin('second', proposal('c'), undefined, 'UTC');
    expect(records()).toMatchObject([{ eventId: 'b' }, { eventId: 'c' }]);
    writeFileSync(undoPath, 'damaged');
    expect(() => store.read()).toThrow('');
    rmSync(undoPath);
    expect(store.read()).toEqual([]);
  });

  test('a save that fails leaves nothing of itself in what is read', () => {
    const store = new UndoStore(undoPath, clock);
    record(store, 'first', proposal('a'), { sent: 'done', written: seed('made') });
    disk.after = 0;
    expect(store.claim('first')).toMatchObject({ reason: 'internal_error' });
    expect(store.begin('second', proposal('b'), undefined, 'UTC')).toBeUndefined();
    expect(store.read().map((one) => [one.actionId, one.state])).toEqual([['first', 'done']]);
    expect(records()).toHaveLength(1);
  });
});

describe('the file of records is bounded, so that writing it stays quick', () => {
  const FULL =
    'What Inky keeps to undo the changes of the last 24 hours has no room for this one. Nothing was changed. You can make this change in your calendar yourself.';
  const size = () => statSync(undoPath).size;

  /**
   * Makes the first record so large, of `filler`, that `room` bytes are left, or one more, and
   * starts a new gate.
   */
  async function fillTo(room: number, filler = 'd') {
    const older = await create({ start: at('11:00'), end: at('11:30') });
    const file = JSON.parse(readFileSync(undoPath, 'utf8'));
    const [first] = file.records;
    first.before = {
      title: '',
      description: '',
      location: '',
      ...TIMES,
      timeZone: 'America/Los_Angeles',
      transparency: 'opaque',
      guests: [],
      guestsComplete: true,
    };
    const without = `${JSON.stringify(file)}\n`.length;
    const bytes = MAX_UNDO_BYTES - room - without;
    first.before.description = filler.repeat(Math.floor(bytes / Buffer.byteLength(filler)));
    writeFileSync(undoPath, `${JSON.stringify(file)}\n`);
    boot();
    return older;
  }

  // "é" is one character of two bytes: the file is full long before it holds that many characters.
  test.each(['d', 'é'])('a change whose record of "%s" has no room is not sent', async (filler) => {
    const older = await fillTo(100, filler);
    const file = readFileSync(undoPath);
    seed('mine');
    seed('meeting', withSam);
    for (const request of [() => create(), () => move('mine')]) {
      expect(await request()).toMatchObject({
        status: 'failed',
        reason: 'internal_error',
        message: FULL,
      });
    }
    // Neither was sent, so each gave its place under the limit back: only the older one counts.
    expect(counted()).toHaveLength(1);
    await cancel('meeting');
    await yes();
    expect(reply()).toContain(`${FULL} Its approval is used up.`);
    expect(changed()).toHaveLength(1);
    expect(readFileSync(undoPath).equals(file)).toBe(true);
    // Nothing came after the older change, so it is still the latest.
    expect(await undo()).toMatchObject({ result: { undone: older.actionId } });
  });

  test('a record that just fits is kept, brought up to date and undone', async () => {
    await fillTo(2000);
    const made = await create();
    expect(made).toMatchObject({ status: 'ok' });
    expect(made).not.toHaveProperty('note');
    expect(size()).toBeLessThanOrEqual(MAX_UNDO_BYTES);
    expect(await undo()).toMatchObject({ result: { undone: made.actionId } });
  });

  test('a full file still takes what became of a change and of its undo', async () => {
    await fillTo(1000);
    const made = await create();
    const file = JSON.parse(readFileSync(undoPath, 'utf8'));
    file.records[0].before.description += 'd'.repeat(MAX_UNDO_BYTES - size());
    writeFileSync(undoPath, `${JSON.stringify(file)}\n`);
    boot();
    expect(await undo()).toMatchObject({ result: { undone: made.actionId } });
    await refuses(undo(made.actionId), 'already_undone', 'already undone');
  });

  test('there is room again once the old records are a day old', async () => {
    await fillTo(100);
    expect(await create()).toMatchObject({ message: FULL });
    clock.advance(24 * HOUR);
    const later = { start: at('14:00', '10'), end: at('14:30', '10') };
    expect(await create(later)).toMatchObject({ status: 'ok' });
    expect(size()).toBeLessThan(10_000);
  });

  test('a file far over the bound, which Inky never writes, is left alone', async () => {
    const content = `{"version":1,"records":[]}${' '.repeat(2 * MAX_UNDO_BYTES)}`;
    writeFileSync(undoPath, content);
    await refuses(undo(), 'internal_error', 'damaged or cannot be read');
    expect(await create()).toMatchObject({
      status: 'ok',
      note: expect.stringContaining('cannot be undone'),
    });
    expect(readFileSync(undoPath, 'utf8') === content).toBe(true);
  });
});

describe('a new file of records is synced before it takes the place of the old one', () => {
  test('at every save', async () => {
    disk.steps = [];
    await create();
    await undo();
    const renames = disk.steps.filter((step) => /^rename .*undo\.json\./.test(step));
    expect(renames.length).toBeGreaterThan(1);
    for (const renamed of renames) {
      const before = disk.steps.slice(0, disk.steps.indexOf(renamed));
      expect(before).toContain(renamed.replace('rename', 'sync'));
    }
  });
});
