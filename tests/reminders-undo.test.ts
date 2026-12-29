// One "undo" for the calendar and the reminders (R52.3, R54.6, R55): which change it takes back, and
// what it refuses. Every text is made up.

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { ReminderStore } from '../src/gate/blocks/reminders/store.ts';
import type { Saved, Schedule } from '../src/gate/blocks/reminders/types.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { ChatRoute } from '../src/gate/chat.ts';
import { Gate } from '../src/gate/gate.ts';
import { createCount } from '../src/gate/limit.ts';
import { StopState } from '../src/gate/stop.ts';
import type { GateResponse } from '../src/types.ts';
import { example, gateFolder, logUnless, readLog, shipped } from './support/gate-folder.ts';

const HOUR = 60 * 60_000;
const TEXT = 'Water the blue fern';

let folder: string;
let policyPath: string;
let remindersPath: string;
let undoPath: string;
/** A Monday, 10:00. */
let clock: FakeClock;
let chat: FakeChat;
let calendar: FakeCalendar;
let gate: Gate;

function boot({ connected = true } = {}): void {
  const paths = gateFolder('reminders-undo', `${example}reminders: true\n`);
  ({ folder, policyPath } = paths);
  remindersPath = join(folder, 'reminders.json');
  undoPath = join(folder, 'undo.json');
  clock = new FakeClock();
  createCount(join(folder, 'limit.json'), clock);
  const log = logUnless(() => false, folder, clock);
  const guard = new CalendarGuard(new StopState(paths.stopPath, clock));
  chat = new FakeChat({ clock });
  calendar = new FakeCalendar({ beforeRequest: guard.beforeRequest });
  gate = new Gate({ clock, log, guard, calendar, config: paths, undoPath });
  const { settingsPath } = paths;
  if (connected) new ChatRoute({ gate, port: chat, clock, log, settingsPath });
}

beforeEach(() => boot());
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const handle = (name: string, args: object = {}) => gate.handle(name, args, { conversation: 'c' });
const undo = (actionId?: string) => handle('undo', actionId ? { actionId } : {});
/** Each request a minute after the last, so that one is later than the other. */
const later = <T>(request: () => T): T => {
  clock.advance(60_000);
  return request();
};
const ok = (response: GateResponse) => {
  expect(response).toMatchObject({ status: 'ok' });
  return response as Extract<GateResponse, { status: 'ok' }>;
};
const set = async (more: object = {}) => {
  const args = { text: TEXT, repeat: 'daily', time: '12:00', ...more };
  const response = ok(await later(() => handle('set_reminder', JSON.parse(JSON.stringify(args)))));
  return { actionId: response.actionId, reminderId: response.result.reminderId as string };
};
const change = async (reminderId: string, more: object) =>
  ok(await later(() => handle('change_reminder', { reminderId, ...more })));
const remove = async (reminderId: string) =>
  ok(await later(() => handle('delete_reminder', { reminderId })));
const create = async () =>
  ok(
    await later(() =>
      handle('create_event', {
        title: 'Made up visit',
        start: '2026-03-09T10:00:00-07:00',
        end: '2026-03-09T10:30:00-07:00',
        guests: [],
      }),
    ),
  );
const saved = (): Saved => new ReminderStore(remindersPath, clock).read();
const standing = () =>
  saved()
    .reminders.filter((one) => !one.ended)
    .map(({ text }) => text);
const events = () => calendar.events().filter((one) => one.status !== 'cancelled').length;
const edit = (change: (file: Saved) => void) =>
  new ReminderStore(remindersPath, clock).update(change);
const lastRule = () => {
  const { action, decision, rule } = readLog(folder).at(-1)!;
  return `${action} ${decision} ${rule}`;
};
const settled = () => new Promise((resolve) => setImmediate(resolve));
const yes = async () => {
  const code = /"yes (\d{6})"/.exec(chat.sent.at(-1)!)![1]!;
  await chat.asUser(`yes ${code}`);
  await settled();
  return chat.sent.at(-1)!;
};

describe('which change is taken back', () => {
  test('a deleted reminder comes back and the older calendar change stays', async () => {
    await create();
    const { reminderId } = await set();
    await remove(reminderId);
    const response = ok(await later(() => undo()));
    expect(response.result).toMatchObject({ reminderId, undone: true });
    expect(standing()).toEqual([TEXT]);
    expect(events()).toBe(1);
    expect(saved().notes.at(-1)!.text).toBe(`Undone. Reminder set: every day, 12:00. «${TEXT}»`);
    // Then the setting of it, and then the calendar's.
    expect(ok(await later(() => undo())).result).toMatchObject({ deleted: true, undone: true });
    expect(standing()).toEqual([]);
    expect(events()).toBe(1);
    ok(await later(() => undo()));
    expect(events()).toBe(0);
    expect(await undo()).toMatchObject({ reason: 'nothing_to_undo' });
  });

  test('a later calendar change is taken back before a reminder', async () => {
    await set();
    await create();
    ok(await later(() => undo()));
    expect(events()).toBe(0);
    expect(standing()).toEqual([TEXT]);
    ok(await later(() => undo()));
    expect(standing()).toEqual([]);
  });

  test('a named one is found in either block', async () => {
    const event = await create();
    const { actionId } = await set();
    await create();
    ok(await later(() => undo(actionId)));
    expect(standing()).toEqual([]);
    expect(await undo(actionId)).toMatchObject({ reason: 'already_undone' });
    ok(await later(() => undo(event.actionId)));
    expect(events()).toBe(1);
    expect(await undo('unheard-of')).toMatchObject({ reason: 'nothing_to_undo' });
  });

  test.each<[string, () => string]>([
    ['the reminders', () => remindersPath],
    ['the calendar records', () => undoPath],
  ])('with %s damaged, only a named change of the other is taken back', async (_, path) => {
    const event = await create();
    const reminder = await set();
    const [other, intact] =
      path() === undoPath ? [reminder.actionId, undoPath] : [event.actionId, remindersPath];
    writeFileSync(intact, 'not json');
    expect(await later(() => undo())).toMatchObject({ reason: 'internal_error' });
    expect(events()).toBe(1);
    expect(readFileSync(intact, 'utf8')).toBe('not json');
    const lost = other === event.actionId ? reminder.actionId : event.actionId;
    expect(await undo(lost)).toMatchObject({ reason: 'internal_error' });
    ok(await later(() => undo(other)));
  });

  test('a change dated ahead of the clock is refused, not passed over', async () => {
    await create();
    await set();
    edit((file) => void (file.changes[0]!.at += HOUR));
    expect(await undo()).toMatchObject({ reason: 'internal_error' });
    expect(lastRule()).toBe('undo_reminder refuse internal_error');
    expect(standing()).toEqual([TEXT]);
    expect(events()).toBe(1);
  });

  test('a calendar change dated ahead of the clock is refused by the calendar', async () => {
    await set();
    await create();
    clock.setWallClock('2026-03-02T10:01:30-08:00');
    expect(await undo()).toMatchObject({ reason: 'internal_error' });
    expect(standing()).toEqual([TEXT]);
    expect(events()).toBe(1);
  });

  test('any change dated ahead counts as the latest, also one that is not the last', async () => {
    await create();
    await set();
    await create();
    ok(await later(() => undo()));
    // The undone event is now ahead; the reminder is later than the event that still stands.
    clock.setWallClock('2026-03-02T10:02:30-08:00');
    expect(await undo()).toMatchObject({ reason: 'internal_error' });
    expect(standing()).toEqual([TEXT]);

    rmSync(folder, { recursive: true, force: true });
    boot();
    await set();
    await create();
    await set({ text: 'Another' });
    edit((file) => void (file.changes[0]!.at += HOUR));
    expect(await undo()).toMatchObject({ reason: 'internal_error' });
    expect(events()).toBe(1);
    expect(standing()).toContain(TEXT);
  });

  test('a change of 24 hours ago is not taken back', async () => {
    const { actionId } = await set();
    clock.advance(24 * HOUR);
    for (const response of [await undo(), await undo(actionId)]) {
      expect(response).toMatchObject({ reason: 'nothing_to_undo' });
    }
    expect(standing()).toEqual([TEXT]);
  });
});

describe('what is restored', () => {
  test('a change is taken back, with the date used kept, and the next time after it', async () => {
    const { reminderId } = await set({ time: '16:00' });
    await change(reminderId, { time: '11:00', text: 'Another' });
    edit((file) => void (file.reminders[0]!.used = ['2026-03-02']));
    const response = ok(await later(() => undo()));
    expect(response.result).toMatchObject({ next: 'Tuesday 2026-03-03, 16:00' });
    expect(saved().reminders[0]).toMatchObject({
      text: TEXT,
      schedule: { time: '16:00' },
      used: ['2026-03-02'],
      since: clock.now().getTime(),
    });
  });

  test.each<[string, string, () => unknown]>([
    [
      'changed since',
      'reminder_changed',
      () => edit((file) => void (file.reminders[0]!.text = 'Edited')),
    ],
    [
      'sent',
      'reminder_past',
      () =>
        edit((file) => {
          file.reminders[0]!.ended = { at: clock.now().getTime(), how: 'sent' };
        }),
    ],
    ['due and not sent', 'reminder_past', () => clock.advance(2 * HOUR)],
  ])('a single one %s is left as it is', async (_, rule, meanwhile) => {
    await set({ repeat: 'once', date: '2026-03-02', time: '11:00' });
    meanwhile();
    const before = saved().reminders;
    expect(await undo()).toMatchObject({ status: 'refused' });
    expect(lastRule()).toBe(`undo_reminder refuse ${rule}`);
    expect(saved().reminders).toEqual(before);
  });

  test.each<[string, string, Schedule]>([
    [
      'whose time has passed',
      'reminder_past',
      { every: 'once', date: '2026-03-02', time: '09:00' },
    ],
    ['that is set again', 'reminder_duplicate', { every: 'day', time: '12:00' }],
    ['as the 21st', 'reminder_full', { every: 'day', time: '13:00' }],
  ])('a deleted one %s is not restored', async (_, rule, schedule) => {
    const { reminderId } = await set();
    await remove(reminderId);
    edit((file) => {
      file.changes.at(-1)!.before!.schedule = schedule;
      const count = rule === 'reminder_full' ? 20 : rule === 'reminder_duplicate' ? 1 : 0;
      for (let n = 0; n < count; n++) {
        const text = n === 0 ? TEXT : `Made up ${n}`;
        const same = { every: 'day' as const, time: '12:00' };
        file.reminders.push({ id: `r${n}`, since: 0, text, schedule: same });
      }
    });
    expect(await undo()).toMatchObject({ status: 'refused' });
    expect(lastRule()).toBe(`undo_reminder refuse ${rule}`);
  });

  test('without a chat nothing is undone', async () => {
    await set();
    const file = readFileSync(remindersPath);
    rmSync(folder, { recursive: true, force: true });
    boot({ connected: false });
    writeFileSync(remindersPath, file, { mode: 0o600 });
    expect(await undo()).toMatchObject({ reason: 'chat_unavailable' });
    expect(standing()).toEqual([TEXT]);
  });
});

describe('the ruling of an undo', () => {
  test('one that restores a night time is asked, and runs after "yes"', async () => {
    seedNight();
    await remove('r0');
    expect(await later(() => undo())).toMatchObject({
      status: 'pending_approval',
      message: expect.stringContaining('from 21:00 to 07:00'),
    });
    expect(standing()).toEqual([]);
    expect(await yes()).toContain('Done: Bring a deleted reminder back (undo)');
    expect(standing()).toEqual(['Made up']);
  });

  test.each<[string, (reminderId: string) => unknown]>([
    ['Bring a deleted reminder back (undo)', (id) => remove(id)],
    ['Delete a reminder (undo)', () => undefined],
    ['Change a reminder back (undo)', (id) => change(id, { time: '13:00' })],
  ])('the question and its short form say what "yes" does: %s', async (what, meanwhile) => {
    writeFileSync(policyPath, shipped.replace('undo_reminder: allow', 'undo_reminder: ask'));
    await meanwhile((await set()).reminderId);
    expect(await later(() => undo())).toMatchObject({ status: 'pending_approval' });
    expect(chat.sent.at(-1)).toContain(`Action: ${what}\n`);
    expect(await yes()).toContain(`Done: ${what}, `);
  });

  test('a single one that fell due before the "yes" is not deleted', async () => {
    writeFileSync(policyPath, shipped.replace('undo_reminder: allow', 'undo_reminder: ask'));
    await set({ repeat: 'once', date: '2026-03-02', time: '10:05' });
    expect(await undo()).toMatchObject({ status: 'pending_approval' });
    clock.advance(5 * 60_000);
    expect(await yes()).toContain('That time has passed.');
    expect(standing()).toEqual([TEXT]);
  });

  test('it takes a place under the limit, shared with the calendar', async () => {
    for (let n = 0; n < 20; n++) await set({ text: `Made up ${n}` });
    expect(await undo()).toMatchObject({ status: 'pending_approval' });
    expect(chat.sent.at(-1)).toContain('the limit of 20 changes in 60 minutes without a code');
  });

  test('the policy refuses it', async () => {
    await set();
    writeFileSync(policyPath, shipped.replace('undo_reminder: allow', 'undo_reminder: refuse'));
    expect(await undo()).toMatchObject({ reason: 'policy' });
    expect(standing()).toEqual([TEXT]);
  });
});

function seedNight(): void {
  edit((file) => {
    const schedule = { every: 'day' as const, time: '23:00' };
    file.reminders.push({ id: 'r0', since: 0, text: 'Made up', schedule });
  });
}
