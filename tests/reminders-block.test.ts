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

function boot(settings = on, more: { blocks?: AnyBlock[]; toolLimit?: Look } = {}) {
  const clock = new FakeClock();
  const paths = gateFolder('reminders', settings);
  folders.push(paths.folder);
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
    expect(view().tabs).toEqual([{ title: 'Reminders', lines: null }]);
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

describe('the log rows of the page', () => {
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
