// Setting, listing, changing and deleting own reminders through the gate and the fake chat (R51,
// R52.1, R52.2, R54.6, R55, R56.3). Every text is made up.

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { approveChange } from '../src/gate/blocks/reminders/carry-out.ts';
import type { ReminderProposal } from '../src/gate/blocks/reminders/operations.ts';
import { ReminderStore } from '../src/gate/blocks/reminders/store.ts';
import type { Content, Saved } from '../src/gate/blocks/reminders/types.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { ChatRoute } from '../src/gate/chat.ts';
import { Gate } from '../src/gate/gate.ts';
import { createCount } from '../src/gate/limit.ts';
import type { LogEntry } from '../src/gate/log.ts';
import { StopState } from '../src/gate/stop.ts';
import type { GateResponse } from '../src/types.ts';
import { example, gateFolder, logUnless, readLog, shipped } from './support/gate-folder.ts';

const disk = vi.hoisted(() => ({ full: false }));
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      if (disk.full && to.endsWith('reminders.json')) throw new Error('disk full');
      real.renameSync(from, to);
    },
  };
});

const ZONE = 'America/Los_Angeles';
const RULE = 'limits.changes_without_code_per_hour';
const TEXT = 'Water the blue fern';

let folder: string;
let policyPath: string;
let settingsPath: string;
let filePath: string;
/** A Monday, 10:00. */
let clock: FakeClock;
let chat: FakeChat;
let gate: Gate;
let logFails: (entry: LogEntry) => boolean;

function boot({ connected = true } = {}): void {
  const paths = gateFolder('reminders-change', `${example}reminders: true\n`);
  ({ folder, policyPath, settingsPath } = paths);
  filePath = join(folder, 'reminders.json');
  clock = new FakeClock();
  createCount(join(folder, 'limit.json'), clock);
  logFails = () => false;
  const log = logUnless((entry) => logFails(entry), folder, clock);
  const guard = new CalendarGuard(new StopState(paths.stopPath, clock));
  chat = new FakeChat({ clock });
  gate = new Gate({
    clock,
    log,
    guard,
    calendar: new FakeCalendar({ beforeRequest: guard.beforeRequest }),
    config: paths,
    undoPath: join(folder, 'undo.json'),
  });
  if (connected) new ChatRoute({ gate, port: chat, clock, log, settingsPath });
}

beforeEach(() => {
  disk.full = false;
  boot();
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const handle = (name: string, args: object = {}) => gate.handle(name, args, { conversation: 'c' });
/** As the assistant sends it: what is `undefined` is not there. */
const set = (more: object = {}) =>
  handle(
    'set_reminder',
    JSON.parse(JSON.stringify({ text: TEXT, repeat: 'daily', time: '12:00', ...more })),
  );
const result = (response: GateResponse) =>
  (response as Extract<GateResponse, { status: 'ok' }>).result;
const idOf = (response: GateResponse) => result(response).reminderId as string;
const saved = (): Saved => new ReminderStore(filePath, clock).read();
const sent = () => chat.sent;
const settled = () => new Promise((resolve) => setImmediate(resolve));
const code = () => /"yes (\d{6})"/.exec(sent().at(-1)!)![1]!;
const yes = async (question = code()) => {
  await chat.asUser(`yes ${question}`);
  await settled();
  return sent().at(-1)!;
};
const rules = () => readLog(folder).map(({ decision, rule }) => `${decision} ${rule}`);
const policy = (line: string, verdict: string) =>
  writeFileSync(policyPath, shipped.replace(new RegExp(`${line}: allow`), `${line}: ${verdict}`));

/** Puts reminders in the file without using any of the limit. */
function seed(count: number, content: Partial<Content> = {}): void {
  new ReminderStore(filePath, clock).update((file) => {
    for (let n = file.reminders.length, end = n + count; n < end; n++) {
      const schedule = { every: 'day' as const, time: '12:00' };
      file.reminders.push({ id: `r${n}`, since: 0, text: `Made up ${n}`, schedule, ...content });
    }
  });
}

describe('setting', () => {
  test.each<[string, object, string, string]>([
    [
      'once',
      { repeat: 'once', date: '2026-03-08', time: '10:00' },
      'once',
      'Sunday 2026-03-08, 10:00',
    ],
    [
      'in minutes',
      { repeat: 'once', time: undefined, inMinutes: 90 },
      'once',
      'Monday 2026-03-02, 11:30',
    ],
    ['daily', { time: '09:00' }, 'every day', 'Tuesday 2026-03-03, 09:00'],
    [
      'weekly',
      { repeat: 'weekly', days: ['sun', 'wed', 'sun'] },
      'every Wednesday and Sunday',
      'Wednesday 2026-03-04, 12:00',
    ],
    [
      'monthly',
      { repeat: 'monthly', dayOfMonth: 31 },
      'every month on day 31',
      'Tuesday 2026-03-31, 12:00',
    ],
  ])('%s: runs, names the next time, and tells the user', async (_, args, repeat, next) => {
    const response = await set(args);
    expect(response).toMatchObject({
      status: 'ok',
      result: { repeat, next, timeZone: ZONE, untrusted: { text: TEXT } },
    });
    expect(saved().notes).toEqual([
      {
        id: response.actionId,
        text: expect.stringMatching(/^Reminder set: .*«Water the blue fern»$/),
      },
    ]);
    expect(rules()).toEqual(['allow set_reminder', 'result ok']);
    expect(saved().changes).toHaveLength(1);
  });

  test('in minutes is rounded up, and keeps the second of a time that occurs twice', async () => {
    clock.setWallClock('2026-11-01T01:10:30-07:00');
    await set({ repeat: 'once', time: undefined, inMinutes: 60 });
    // 01:11 is at night, so it is asked.
    await yes();
    expect(saved().reminders[0]!.schedule).toEqual({
      every: 'once',
      date: '2026-11-01',
      time: '01:11',
      shiftMs: 60 * 60_000,
    });
  });

  test.each<[string, object]>([
    ['reminder_text', { text: '  ' }],
    ['reminder_text', { text: 'x'.repeat(201) }],
    ['reminder_time', { time: undefined }],
    ['reminder_time', { time: '24:00' }],
    ['reminder_time', { days: ['mon'] }],
    ['reminder_time', { repeat: 'weekly' }],
    ['reminder_time', { repeat: 'monthly' }],
    ['reminder_time', { repeat: 'once' }],
    ['reminder_time', { repeat: 'once', date: '2026-02-30' }],
    ['reminder_time', { repeat: 'once', date: '2026-03-09', inMinutes: 5 }],
    ['reminder_past', { repeat: 'once', date: '2026-03-02', time: '10:00' }],
    ['reminder_far', { repeat: 'once', date: '2027-03-03' }],
    ...[
      'see https://x',
      'www.x',
      'mailto:x',
      'ask @sam',
      '/start now',
      'the #tag',
      '(/stop now)',
      '"#tag"',
      '«/start»',
      'one,#tag',
      '\u2764\uFE0F/stop',
      'buy $ABC',
      '($ABC)',
      'one,"$ABC"',
      'open report.pdf',
      'ping 10.0.0.1',
      'call 555 123 4567',
      'see cafe\u0301.com',
    ].map((text): [string, object] => ['reminder_address', { text }]),
  ])('refused as %s, with why, and nothing saved: %j', async (rule, args) => {
    const response = await set(args);
    expect(response).toMatchObject({ status: 'refused', reason: 'invalid_request' });
    expect((response as { message: string }).message).toContain('Nothing was changed.');
    expect(rules()).toEqual([`refuse ${rule}`]);
    expect(saved()).toMatchObject({ reminders: [], notes: [] });
    expect(sent()).toEqual([]);
  });

  test('a year ahead and 200 characters are still taken', async () => {
    const args = { repeat: 'once', date: '2027-03-02', text: 'x'.repeat(200) };
    expect(await set(args)).toMatchObject({ status: 'ok' });
  });

  test.each([
    'Pack and/or label',
    'Cut 1/2 of it',
    'Read the C# lesson',
    'Buy cafe\u0301/tea',
    'US$ 5',
    '($5)',
  ])('a mark inside or after a word, or before a number, is taken: %s', async (text) => {
    expect(await set({ text })).toMatchObject({ status: 'ok' });
  });

  test.each(['1–212–555–0100', '212/555/0100', 'i❤.ws', 'pay.भारत'])(
    '%j can be tapped',
    async (text) => {
      expect((await set({ text })).status).toBe('refused');
      expect(rules()).toContain('refuse reminder_address');
      expect(saved().reminders).toEqual([]);
    },
  );

  test.each([
    'Pay rent 24/12/2026',
    'Pay rent 24.12.2026.',
    'Pay rent 24-12-2026',
    'Due 12/24/2026',
    'Due 2026/12/24',
    'by 2027-01-03',
    'From 1/2/2000 to 31-12-2099',
    'Leap day 29.2.2028',
    '2026/1/3: dentist',
    '24/12/2026, 5550 and (31.12.2026)',
  ])('a full date is taken: %s', async (text) => {
    expect(await set({ text })).toMatchObject({ status: 'ok' });
    expect(saved().reminders[0]!.text).toBe(text);
  });

  test.each([
    // No such date, or not written as one.
    '31/02/2026',
    '29.2.2026',
    '02/30/2026',
    '13/13/2026',
    '2026/24/12',
    '00/12/2026',
    '24/12/1999',
    '24/12/2100',
    '024/12/2026',
    '2026/012/24',
    '24/12-2026',
    '2026.12/24',
    '24 12 2026',
    '24\u201312\u20132026',
    '24\u221512\u22152026',
    '2026/2027',
    // A date does not take part in a longer number.
    '+1 24/12/2026',
    '24/12/2026-5550',
    '24/12/2026.5',
    '24/12/20265',
    '124/12/2026',
    '5(24/12/2026',
    '24/12/2026)5',
    '24/12/2026\n5550100',
    '24/12/2026\u22125',
    '555 24/12/2026 0100',
    '24/12/2026 25/12/2026',
    '24/12/2026-25/12/2026',
    // The other rules still see the whole text.
    '24.12.2026.com',
    '24/12/2026@x',
    '24.12.2026 www.x',
    'on 24/12/2026 call 555 123 4567',
    '555 123 4567 on 24/12/2026',
  ])('a date is no way around: %j', async (text) => {
    expect((await set({ text })).status).toBe('refused');
    expect(rules()).toEqual(['refuse reminder_address']);
    expect(saved().reminders).toEqual([]);
  });

  test('a changed text may hold a date, but no longer number around it', async () => {
    seed(1);
    const change = (text: string) => handle('change_reminder', { reminderId: 'r0', text });
    expect(await change('Rent 24/12/2026 0')).toMatchObject({ status: 'refused' });
    expect(await change('Rent 24/12/2026')).toMatchObject({ status: 'ok' });
  });

  test.each(['3.50', '10:30', 'and/or', '1/2'])('%j is taken', async (text) => {
    expect((await set({ text })).status).toBe('ok');
  });

  test('the text is saved as it was given', async () => {
    expect(await set({ text: 'Cafe\u0301 at noon' })).toMatchObject({ status: 'ok' });
    expect(saved().reminders[0]!.text).toBe('Cafe\u0301 at noon');
  });

  test('the same one twice, and a 21st, are refused', async () => {
    await set();
    expect(await set()).toMatchObject({ reason: 'invalid_request' });
    seed(19);
    expect(await set({ time: '13:00' })).toMatchObject({
      message: expect.stringContaining('20 reminders'),
    });
    expect(rules().slice(-2)).toEqual(['refuse reminder_duplicate', 'refuse reminder_full']);
  });

  test('without a chat nothing is set', async () => {
    rmSync(folder, { recursive: true, force: true });
    boot({ connected: false });
    expect(await set()).toMatchObject({ reason: 'chat_unavailable' });
    expect(rules()).toEqual(['refuse no_chat']);
  });

  test('a damaged file is neither read nor overwritten', async () => {
    writeFileSync(filePath, 'not json');
    for (const response of [await set(), await handle('list_reminders')]) {
      expect(response).toMatchObject({ reason: 'internal_error' });
    }
    expect(rules()).toContain('refuse reminders_damaged');
    expect(rules()).toContain('result refused');
    expect(readFileSync(filePath, 'utf8')).toBe('not json');
  });

  test('a save that fails answers failed, and its place stays counted', async () => {
    disk.full = true;
    expect(await set()).toMatchObject({ status: 'failed', reason: 'internal_error' });
    expect(rules()).toEqual(['allow set_reminder', 'result failed']);
    expect(readLog(folder).at(-1)).toMatchObject({ result: 'not_saved' });
    expect(JSON.parse(readFileSync(join(folder, 'limit.json'), 'utf8')).changes).toHaveLength(1);
    expect(sent()).toEqual([]);
  });

  test('with no log nothing is saved', async () => {
    logFails = () => true;
    expect(await set()).toMatchObject({ reason: 'log_unavailable' });
    expect(saved().reminders).toEqual([]);
  });
});

describe('listing', () => {
  test('none', async () => {
    expect(await handle('list_reminders')).toMatchObject({
      result: { reminders: [], finished: [] },
      note: 'No reminder is set.',
    });
  });

  test('soonest first, then those ended, with the texts marked as outside text', async () => {
    seed(1, { schedule: { every: 'day', time: '09:00' } });
    seed(1, { schedule: { every: 'day', time: '11:00' } });
    seed(1);
    await handle('delete_reminder', { reminderId: 'r2' });
    const list = result(await handle('list_reminders'));
    expect(list).toMatchObject({
      timeZone: ZONE,
      reminders: [
        { reminderId: 'r1', next: 'Monday 2026-03-02, 11:00', untrusted: { text: 'Made up 1' } },
        { reminderId: 'r0', next: 'Tuesday 2026-03-03, 09:00' },
      ],
      finished: [{ reminderId: 'r2', how: 'deleted', when: 'Monday 2026-03-02, 10:00' }],
    });
    expect(Object.keys((list.reminders as object[])[0]!)).not.toContain('text');
  });
});

describe('changing and deleting', () => {
  test('what is left out stays, and the note says what it was', async () => {
    const reminderId = idOf(await set({ repeat: 'weekly', days: ['sun'] }));
    expect(await handle('change_reminder', { reminderId, time: '11:00' })).toMatchObject({
      result: { repeat: 'every Sunday', next: 'Sunday 2026-03-08, 11:00' },
    });
    expect(saved().notes.at(-1)!.text).toBe(
      `Reminder changed: every Sunday, 11:00. «${TEXT}»\nBefore: every Sunday, 12:00. «${TEXT}»`,
    );
    expect(await handle('change_reminder', { reminderId, repeat: 'daily' })).toMatchObject({
      result: { repeat: 'every day', next: 'Monday 2026-03-02, 11:00' },
    });
  });

  test('a new time forgets the date used and what was open; a new text keeps them', async () => {
    const open = { at: 1, actionId: 'a', sending: false, unsure: false };
    seed(1, { used: ['2026-03-02'], open } as Partial<Content>);
    await handle('change_reminder', { reminderId: 'r0', text: 'Another' });
    expect(saved().reminders[0]).toMatchObject({ used: ['2026-03-02'], since: 0, open });
    await handle('change_reminder', { reminderId: 'r0', time: '13:00' });
    expect(saved().reminders[0]).toMatchObject({ since: clock.now().getTime() });
    expect(saved().reminders[0]).not.toHaveProperty('used');
    expect(saved().reminders[0]).not.toHaveProperty('open');
  });

  test('delete ends exactly one', async () => {
    seed(2);
    expect(await handle('delete_reminder', { reminderId: 'r0' })).toMatchObject({
      result: { deleted: true, untrusted: { text: 'Made up 0' } },
    });
    expect(saved().reminders.map(({ ended }) => ended?.how)).toEqual(['deleted', undefined]);
  });

  test.each<[string, string, object]>([
    ['reminder_unknown', 'change_reminder', { reminderId: 'r9', time: '11:00' }],
    ['reminder_unknown', 'delete_reminder', { reminderId: 'r9' }],
    ['reminder_same', 'change_reminder', { reminderId: 'r0' }],
    ['reminder_same', 'change_reminder', { reminderId: 'r0', time: '12:00' }],
    ['reminder_duplicate', 'change_reminder', { reminderId: 'r0', text: 'Made up 1' }],
    ['reminder_address', 'change_reminder', { reminderId: 'r0', text: 'www.x' }],
  ])('refused as %s', async (rule, name, args) => {
    seed(2);
    expect(await handle(name, args)).toMatchObject({ status: 'refused' });
    expect(rules()).toEqual([`refuse ${rule}`]);
  });
});

describe('the ruling', () => {
  test.each([
    ['06:59', 'pending_approval'],
    ['07:00', 'ok'],
    ['20:59', 'ok'],
    ['21:00', 'pending_approval'],
  ])('a reminder at %s is %s', async (time, status) => {
    expect(await set({ time })).toMatchObject({ status });
  });

  test('the policy says ask, or refuse', async () => {
    policy('set_reminder', 'ask');
    expect(await set()).toMatchObject({ status: 'pending_approval' });
    policy('set_reminder', 'refuse');
    expect(await set({ time: '23:00' })).toMatchObject({ reason: 'policy' });
    expect(rules()).toEqual(['ask set_reminder', 'refuse set_reminder']);
    expect(saved().reminders).toEqual([]);
  });

  test('a night question shows the whole text and the next time; "yes" saves it', async () => {
    const response = await set({ time: '23:00' });
    expect(response).toMatchObject({
      message: expect.stringContaining('because its time is from 21:00 to 07:00'),
    });
    expect(sent()[0]).toContain(
      `Action: Set a reminder\nText: «${TEXT}»\nRepeat: every day\nNext time: Monday 2026-03-02, 23:00\nTime zone: ${ZONE}\n`,
    );
    expect(saved().reminders).toEqual([]);
    expect(await yes()).toBe('Done: Set a reminder, Monday 2026-03-02, 23:00.');
    expect(saved().reminders).toMatchObject([{ text: TEXT }]);
    // Approved: no note of it, and no place under the limit.
    expect(saved().notes).toEqual([]);
    expect(JSON.parse(readFileSync(join(folder, 'limit.json'), 'utf8')).changes).toEqual([]);
  });

  test('a new text of a night reminder asks, with the old one; deleting it does not', async () => {
    seed(1, { schedule: { every: 'day', time: '23:00' } });
    const args = { reminderId: 'r0', text: 'Another' };
    expect(await handle('change_reminder', args)).toMatchObject({ status: 'pending_approval' });
    expect(sent()[0]).toContain('Text: «Another»');
    expect(sent()[0]).toContain('Old text: «Made up 0»\nOld repeat: every day\nOld next time: ');
    expect(await handle('delete_reminder', { reminderId: 'r0' })).toMatchObject({ status: 'ok' });
  });

  test('the 21st change in an hour asks, the calendar counted with them', async () => {
    const day = (hour: string) => `2026-03-09T${hour}:00-07:00`;
    for (let n = 0; n < 10; n++) {
      await handle('create_event', {
        title: `Made up ${n}`,
        start: day(`${10 + n}:00`),
        end: day(`${10 + n}:30`),
        guests: [],
      });
      await set({ text: `Made up ${n}` });
    }
    expect(await set()).toMatchObject({ status: 'pending_approval' });
    expect(sent().at(-1)).toContain('the limit of 20 changes in 60 minutes without a code');
    expect(rules().at(-1)).toBe(`ask ${RULE}`);
  });
});

describe('after "yes" it is checked again', () => {
  const night = { repeat: 'once', date: '2026-03-02', time: '23:00' };

  test.each<[string, string, () => unknown]>([
    ['a 21st', '20 reminders are set', () => seed(20)],
    [
      'a duplicate',
      'is set already',
      () => seed(1, { text: TEXT, schedule: { every: 'once', date: '2026-03-02', time: '23:00' } }),
    ],
    ['damaged', 'damaged', () => writeFileSync(filePath, 'not json')],
  ])('%s: nothing is set', async (_, why, meanwhile) => {
    await set(night);
    meanwhile();
    const reply = await yes();
    expect(reply).toContain(why);
    expect(reply).toContain('Its approval is used up.');
  });

  test('a time that has passed by the "yes" sets nothing', async () => {
    clock.setWallClock('2026-03-02T22:55:00-08:00');
    await set({ ...night, time: '22:56' });
    clock.advance(60_000);
    expect(await yes()).toContain('That time has passed.');
    expect(saved().reminders).toEqual([]);
  });

  test('a reminder changed meanwhile is left as it is', async () => {
    seed(1, { schedule: { every: 'day', time: '23:00' } });
    await handle('change_reminder', { reminderId: 'r0', text: 'Another' });
    const question = code();
    await handle('delete_reminder', { reminderId: 'r0' });
    expect(await yes(question)).toContain('changed, sent or deleted meanwhile');
    expect(saved().reminders).toMatchObject([{ text: 'Made up 0', ended: { how: 'deleted' } }]);
  });

  test('an approved undo marks its change, keeps the date used, and runs once', async () => {
    const schedule = { every: 'day' as const, time: '12:00' };
    const before = { text: 'New', schedule };
    const after = { text: 'Old', schedule };
    seed(1, { text: 'New', used: ['2026-03-02'] } as Partial<Content>);
    const store = new ReminderStore(filePath, clock);
    store.update((file) => {
      file.changes.push({
        actionId: 'a1',
        at: clock.now().getTime(),
        reminderId: 'r0',
        before: after,
        after: before,
      });
    });
    const proposal: ReminderProposal = {
      action: 'undo_reminder',
      reminderId: 'r0',
      before,
      after,
      undoes: 'a1',
    };
    const parts = { store, clock, config: { policyPath, settingsPath } } as never;
    const approved = () => approveChange(parts, { actionId: 'a2', proposal, shownOverlapIds: [] });
    const next = (await approved()) as Extract<
      Awaited<ReturnType<typeof approved>>,
      { kind: 'send' }
    >;
    const gone = { ...proposal, undoes: 'a0' };
    const other = await approveChange(parts, {
      actionId: 'a3',
      proposal: gone,
      shownOverlapIds: [],
    });
    expect((other as typeof next).claim!()).toMatchObject({ reason: 'event_changed' });
    expect(next.claim!()).toBeNull();
    expect(await next.send(undefined as never)).toMatchObject({ result: { undone: true } });
    expect(saved()).toMatchObject({
      reminders: [{ text: 'Old', used: ['2026-03-02'], since: 0 }],
      changes: [{ actionId: 'a1', undone: true }],
    });
    expect(next.claim!()).toMatchObject({ reason: 'event_changed' });
  });
});

test('no log entry holds the text, time or repeat of a reminder', async () => {
  const reminderId = idOf(await set({ repeat: 'weekly', days: ['thu'], time: '14:37' }));
  await handle('change_reminder', { reminderId, time: '23:41' });
  await yes();
  await handle('list_reminders');
  await handle('delete_reminder', { reminderId });
  await set({ text: `${TEXT} www.x` });
  const log = readFileSync(join(folder, 'actions.jsonl'), 'utf8');
  for (const secret of [TEXT, 'fern', '14:37', '23:41', 'Thursday', 'weekly', 'every']) {
    expect(log).not.toContain(secret);
  }
});
