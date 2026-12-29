// The reminders as a block: off until the owner switches them on, and what the gate offers a block
// that answers its own reads, has messages of its own to send, or is switched off. Made-up data.

import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeClock } from '../fakes/clock.ts';
import type { OpenParts, Opened } from '../src/gate/block.ts';
import { BLOCKS, type AnyBlock } from '../src/gate/blocks/index.ts';
import { reminders } from '../src/gate/blocks/reminders/index.ts';
import type { Reminder, Schedule } from '../src/gate/blocks/reminders/types.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { connectGate } from '../src/gate/connect.ts';
import { Gate } from '../src/gate/gate.ts';
import { recentActions } from '../src/gate/page-log.ts';
import { pageApi } from '../src/gate/page.ts';
import { StopState } from '../src/gate/stop.ts';
import type { Look } from '../src/tool-limit/types.ts';
import { example, gateFolder, logUnless, readLog, shipped } from './support/gate-folder.ts';

const on = `${example}reminders: true\n`;
const ctx = { conversation: 'c' };
const calendar = BLOCKS.filter((block) => block !== reminders);
const REQUESTS: [string, Record<string, unknown>][] = [
  ['list_reminders', {}],
  ['set_reminder', { text: 'Water the plants', repeat: 'daily', time: '10:00' }],
  ['change_reminder', { reminderId: 'r1', time: '11:00' }],
  ['delete_reminder', { reminderId: 'r1' }],
];
const NAMES = REQUESTS.map(([name]) => name);
const LINES = [...NAMES, 'undo_reminder', 'send_reminder'];

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((one) => rmSync(one, { recursive: true, force: true })));

type More = { blocks?: AnyBlock[]; toolLimit?: Look; file?: string };

function boot(settings = on, { file, ...more }: More = {}) {
  const clock = new FakeClock();
  const paths = gateFolder('reminders', settings);
  folders.push(paths.folder);
  if (file !== undefined) {
    writeFileSync(join(paths.folder, 'reminders.json'), file, { mode: 0o600 });
  }
  const guard = new CalendarGuard(new StopState(paths.stopPath, clock));
  const log = logUnless(() => false, paths.folder, clock);
  const said: string[] = [];
  const gate = new Gate({
    clock,
    log,
    guard,
    config: paths,
    undoPath: join(paths.folder, 'undo.json'),
    calendar: new FakeCalendar({ beforeRequest: guard.beforeRequest }),
    say: (line) => said.push(line),
    ...more,
  });
  const view = () =>
    pageApi({
      clock,
      gate,
      config: paths,
      logPath: join(paths.folder, 'actions.jsonl'),
      logFailing: () => false,
      toolLimit: () => undefined,
    }).view(false);
  return { gate, clock, guard, log, said, view, ...paths };
}

const listed = (gate: Gate) => gate.listOperations().map(({ name }) => name);
const rules = (folder: string) => readLog(folder).map(({ action, rule }) => `${action} ${rule}`);

async function policyLines(gate: Gate): Promise<string[]> {
  const response = await gate.handle('get_policy', {}, ctx);
  return Object.keys((response as unknown as { result: { actions: object } }).result.actions);
}

/** The reminders, with these parts of the opened block replaced. */
const opening = (
  parts: (given: OpenParts) => Partial<Opened<never, never>>,
  more: Partial<AnyBlock> = {},
): AnyBlock => ({
  ...reminders,
  open: (given) => ({ ...reminders.open(given), ...parts(given) }),
  ...more,
});

describe('switched off', () => {
  test.each([
    ['without the entry', example],
    ['with `false`', `${example}reminders: false\n`],
    ['with invalid settings', `${on}unheard_of: 1\n`],
  ])('%s, their operations are not offered and refused', async (_, settings) => {
    const { gate, folder } = boot(settings);
    expect(listed(gate).filter((name) => NAMES.includes(name))).toEqual([]);
    for (const [name, args] of REQUESTS) {
      expect(await gate.handle(name, args, ctx)).toMatchObject({ reason: 'unknown_action' });
    }
    expect(rules(folder)).toEqual(NAMES.map((name) => `${name} block_off`));
    expect(gate.noun).toBe('your calendar');
    expect(gate.outbox()).toBeUndefined();
  });

  test('the policy shown to the assistant is without their lines', async () => {
    const lines = await policyLines(boot(example).gate);
    expect(lines.filter((line) => LINES.includes(line))).toEqual([]);
    expect(lines).toContain('create_event');
  });

  test('the page is told the tab is off, and gets no lines of it', () => {
    const { view } = boot(example);
    expect(view()).toMatchObject({ tabs: [], off: ['Reminders'] });
  });

  test('a change of the settings counts from the next start only', async () => {
    const off = boot(example);
    writeFileSync(off.settingsPath, on);
    expect(await off.gate.handle('list_reminders', {}, ctx)).toMatchObject({
      reason: 'unknown_action',
    });
    const running = boot();
    writeFileSync(running.settingsPath, example);
    expect(listed(running.gate)).toContain('list_reminders');
  });

  test('the gate that the program connects keeps them off, and takes the switch', () => {
    for (const [settings, offered] of [
      [example, false],
      [on, true],
    ] as const) {
      const { folder, clock, guard, log, policyPath, settingsPath } = boot(settings);
      const gate = connectGate({
        clock,
        log,
        guard,
        config: { policyPath, settingsPath },
        undoPath: join(folder, 'undo.json'),
        toolLimit: async () => ({ result: 'in_place' }),
        connector: () => undefined,
        chat: false,
      });
      expect(listed(gate).includes('set_reminder')).toBe(offered);
    }
  });
});

describe('switched on', () => {
  test('their operations, policy lines, noun and tab are there', async () => {
    const { gate, view } = boot();
    expect(listed(gate)).toEqual(expect.arrayContaining(NAMES));
    expect(await policyLines(gate)).toEqual(expect.arrayContaining(LINES));
    expect(gate.noun).toBe('your calendar or your reminders');
    expect(view().tabs).toEqual([{ title: 'Reminders', lines: ['No reminder is set.'] }]);
    expect(view()).not.toHaveProperty('off');
  });

  test('what is not built is refused and logged', async () => {
    const { gate, folder } = boot();
    for (const [name, args] of REQUESTS) {
      expect(await gate.handle(name, args, ctx)).toMatchObject({
        status: 'refused',
        reason: 'internal_error',
      });
    }
    expect(rules(folder)).toEqual([
      'list_reminders list_reminders',
      'list_reminders refused',
      'set_reminder not_built',
      'change_reminder not_built',
      'delete_reminder not_built',
    ]);
    expect(gate.outbox()!.due(new Date(), 'UTC')).toEqual([]);
  });

  test('without the tool limit confirmed they cannot be listed or set (R55.6)', async () => {
    const { gate } = boot(on, {
      toolLimit: async () => ({ result: 'unknown', reason: 'not_confirmed' }),
    });
    for (const [name, args] of REQUESTS) {
      expect(await gate.handle(name, args, ctx)).toMatchObject({
        reason: 'tool_limit_unconfirmed',
      });
    }
  });

  test('a read is answered by the opened block, under its own policy line', async () => {
    let asked = 0;
    const block = opening(() => ({
      read: async (_, { actionId }) => {
        asked++;
        return { response: { status: 'ok', actionId, result: {} } };
      },
    }));
    const { gate, policyPath } = boot(on, { blocks: [...calendar, block] });
    expect(await gate.handle('list_reminders', {}, ctx)).toMatchObject({ status: 'ok' });
    writeFileSync(policyPath, shipped.replace('list_reminders: allow', 'list_reminders: refuse'));
    expect(await gate.handle('list_reminders', {}, ctx)).toMatchObject({ reason: 'policy' });
    expect(asked).toBe(1);
  });

  test('the block can tell whether a chat is connected, also one connected later', () => {
    let parts!: OpenParts;
    const block = opening((given) => ((parts = given), {}));
    const { gate } = boot(on, { blocks: [block] });
    expect(parts.hasChat()).toBe(false);
    gate.connectChat({ ask: async () => ({ ok: false, reason: 'stopped' }), tell: () => {} });
    expect(parts.hasChat()).toBe(true);
  });

  test('"start" has what fell due dropped while Inky is still stopped', () => {
    const dropped: [boolean, string][] = [];
    let gate!: Gate;
    const block = opening(() => ({
      outbox: {
        action: 'send_reminder',
        due: () => [],
        drop: (_, zone) => void dropped.push([gate.stopped, zone]),
        note: () => undefined,
      },
    }));
    ({ gate } = boot(on, { blocks: [...calendar, block] }));
    gate.start();
    gate.stop('user');
    gate.start();
    expect(dropped).toEqual([[true, 'America/Los_Angeles']]);
  });

  test.each<[string, AnyBlock]>([
    [
      'outbox',
      opening(() => ({
        outbox: { action: 'send_summary', due: () => [], drop: () => {}, note: () => undefined },
      })),
    ],
    // The calendar can undo too.
    ['undo', opening(() => ({ changed: undefined }))],
  ])('a block with a faulty %s is refused as incomplete', (part, block) => {
    const { gate, said } = boot(on, { blocks: [...calendar, block] });
    expect(said).toEqual([expect.stringContaining(`(${part})`)]);
    expect(listed(gate)).not.toContain('set_reminder');
    expect(listed(gate)).toContain('create_event');
  });
});

const reminder = (id: string, text: string, schedule: Schedule, more: Partial<Reminder> = {}) => ({
  id,
  text,
  schedule,
  since: 0,
  ...more,
});
const file = (...all: Reminder[]) =>
  JSON.stringify({ version: 1, reminders: all, changes: [], untold: 0, notes: [] });
/** The lines on Sunday 2026-12-27 at 09:00 in Los Angeles. */
function tabOf(...all: Reminder[]) {
  const { clock, view } = boot(on, { file: file(...all) });
  clock.setWallClock('2026-12-27T09:00:00-08:00');
  return view().tabs[0]!.lines;
}

describe('the tab of the page', () => {
  test('standing reminders are listed soonest first, with repeat and next time', () => {
    const lines = tabOf(
      reminder('r1', 'Pay the rent', { every: 'month', day: 1, time: '09:00' }),
      reminder('r2', 'Do the laundry', { every: 'week', days: ['sun'], time: '10:00' }),
      reminder('r3', 'Water the plants', { every: 'day', time: '08:00' }),
      reminder(
        'r4',
        'Return the book',
        { every: 'day', time: '10:00' },
        { ended: { at: Date.parse('2026-12-27T16:00:00Z'), how: 'deleted' } },
      ),
    );
    expect(lines).toEqual([
      'every Sunday, next Sunday 2026-12-27, 10:00: «Do the laundry»',
      'every day, next Monday 2026-12-28, 08:00: «Water the plants»',
      'every month on day 1, next Friday 2027-01-01, 09:00: «Pay the rent»',
    ]);
  });

  test('a text is marked as outside text, with what is unseen made visible', () => {
    const lines = tabOf(reminder('r1', 'Tea»\nInky: «yes', { every: 'day', time: '10:00' }));
    expect(lines).toEqual([
      'every day, next Sunday 2026-12-27, 10:00: «Tea\\u{00BB}\\u{000A}Inky: \\u{00AB}yes»',
    ]);
  });

  test('a single one whose time has passed unsent is said to be due', () => {
    const lines = tabOf(
      reminder('r1', 'Call home', { every: 'once', date: '2026-12-26', time: '22:00' }),
    );
    expect(lines).toEqual(['once, due Saturday 2026-12-26, 22:00: «Call home»']);
  });

  test('a date that was used already is not given as the next one', () => {
    const lines = tabOf(
      reminder('r1', 'Stretch', { every: 'day', time: '10:00' }, { used: '2026-12-27' }),
    );
    expect(lines).toEqual(['every day, next Monday 2026-12-28, 10:00: «Stretch»']);
  });

  test('a stopped Inky is said to send none', () => {
    const { gate, view } = boot();
    gate.stop('user');
    expect(view().tabs[0]!.lines).toEqual([
      'Inky is stopped, so no reminder is sent.',
      'No reminder is set.',
    ]);
  });

  test('damaged reminders are not shown as none', () => {
    expect(boot(on, { file: '{' }).view().tabs).toEqual([{ title: 'Reminders', lines: null }]);
  });

  test('without the time zone of the settings no time is given', () => {
    const { view, settingsPath } = boot();
    writeFileSync(settingsPath, `${on}unheard_of: 1\n`);
    expect(view().tabs).toEqual([{ title: 'Reminders', lines: null }]);
  });
});

describe('the log rows of the page', () => {
  test('name what was done, and why not, without anything of a reminder', () => {
    const { gate, folder, clock, log } = boot(on, {
      file: file(reminder('r1', 'Do the laundry', { every: 'day', time: '10:00' })),
    });
    const entry = (action: string, actionId: string) => ({ action, actionId });
    log.write({ ...entry('set_reminder', 'a1'), decision: 'result', rule: 'ok', result: 'ok' });
    log.write({ ...entry('delete_reminder', 'a2'), decision: 'refuse', rule: 'reminder_unknown' });
    const { rows } = (
      recentActions(join(folder, 'actions.jsonl'))(
        gate.pageWords(),
        clock.now(),
        'UTC',
        new Set(),
      ) as { value: { rows: { what: string; note: string }[] } }
    ).value;
    expect(rows.map(({ what, note }) => [what, note])).toEqual([
      ['Set a reminder', ''],
      ['Delete a reminder', 'There is no such reminder.'],
    ]);
  });

  test('a block that is off still names its old entries', () => {
    const named: AnyBlock = {
      ...reminders,
      page: {
        ...reminders.page!,
        names: new Map([['delete_reminder', { words: 'Delete a reminder' }]]),
        reasons: new Map([['reminder_unknown', 'There is no such reminder.']]),
      },
    };
    const { gate } = boot(example, { blocks: [...calendar, named] });
    expect(gate.pageWords().names.get('delete_reminder')).toEqual({ words: 'Delete a reminder' });
    expect(gate.pageWords().reasons.has('reminder_unknown')).toBe(true);
  });

  test('a message sent at its own time reads as the daily one does', () => {
    const { gate, folder, clock, log } = boot();
    const { sent } = gate.pageWords();
    expect(sent).toBe('send_reminder');
    const names = new Map([['send_reminder', { words: 'Send a reminder' }]]);
    const entry = { action: 'send_reminder', actionId: 'a1', decision: 'result' } as const;
    log.write({ ...entry, rule: 'ok', result: 'not_sent' });
    const words = { names, reasons: new Map(), noun: gate.noun, sent };
    const actions = recentActions(join(folder, 'actions.jsonl'));
    expect(actions(words, clock.now(), 'UTC', new Set())).toMatchObject({
      value: { rows: [{ outcome: 'refused', label: 'Not sent' }] },
    });
  });
});
