// What the gate gives the web page (R36.1 to R36.4, R38.2, R38.3, R39.2 to R39.4, R41): the state,
// the open questions without codes, and the day, read through the gate like any read.

import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { BLOCKS, type AnyBlock } from '../src/gate/blocks/index.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { ChatRoute } from '../src/gate/chat.ts';
import { Gate } from '../src/gate/gate.ts';
import { pageApi } from '../src/gate/page.ts';
import { StopState } from '../src/gate/stop.ts';
import type { Verdict } from '../src/tool-limit/types.ts';
import type { View } from '../src/web/types.ts';
import { example, gateFolder, logUnless, readLog, shipped } from './support/gate-folder.ts';

const MINUTE = 60_000;
const ctx = { conversation: 'conversation-1' };
const UNREAD = 'I could not read your calendar, so I do not know what is on today.';
const SOON = 'Inky reads your calendar again within a minute.';

let files: ReturnType<typeof gateFolder>;
let clock: FakeClock;
let chat: FakeChat;
let calendar: FakeCalendar;
let gate: Gate;
let logBroken: boolean;
let verdict: Verdict | undefined;
let page: ReturnType<typeof pageApi>;

function build(options: { chat?: boolean; blocks?: AnyBlock[] } = {}) {
  const guard = new CalendarGuard(new StopState(files.stopPath, clock));
  const log = logUnless(() => logBroken, files.folder, clock);
  calendar = new FakeCalendar({ beforeRequest: guard.beforeRequest });
  const config = { policyPath: files.policyPath, settingsPath: files.settingsPath };
  gate = new Gate({
    clock,
    log,
    guard,
    config,
    calendar,
    undoPath: join(files.folder, 'undo.json'),
    blocks: options.blocks,
  });
  const route =
    options.chat === false
      ? undefined
      : new ChatRoute({ gate, port: chat, clock, log, settingsPath: files.settingsPath });
  page = pageApi({
    clock,
    gate,
    chat: route,
    config,
    logPath: join(files.folder, 'actions.jsonl'),
    logFailing: () => logBroken,
    toolLimit: () => verdict,
  });
}

beforeEach(() => {
  files = gateFolder('page-gate');
  writeFileSync(join(files.folder, 'actions.jsonl'), '', { mode: 0o600 });
  clock = new FakeClock('2026-03-02T10:00:00-08:00');
  chat = new FakeChat({ clock });
  logBroken = false;
  verdict = undefined;
  build();
});
afterEach(() => rmSync(files.folder, { recursive: true, force: true }));

/** All that a view began is finished. */
async function settled() {
  await gate.idle();
  await new Promise((resolve) => setImmediate(resolve));
}

/** A page that is opened, once the read it may have begun is over. */
async function opened(): Promise<View> {
  page.view(true);
  await settled();
  return page.view(false);
}

const reads = () => calendar.requests.filter(({ method }) => method === 'listEvents').length;
const logged = () =>
  readLog(files.folder).map(({ action, decision, rule, result }) =>
    [action, decision, rule, result].filter(Boolean).join(' '),
  );

function event(id: string, from: string, to: string, more: object = {}) {
  const at = (time: string) => ({ dateTime: `2026-03-02T${time}:00-08:00` });
  calendar.seed({ id, start: at(from), end: at(to), ...more });
}

/** The assistant asks for something that needs a "yes"; gives the code the chat was sent. */
async function ask(start = '12:30'): Promise<string> {
  const response = await gate.handle(
    'create_event',
    {
      title: 'Lunch secret',
      start: `2026-03-02T${start}:00-08:00`,
      end: '2026-03-02T23:00:00-08:00',
      guests: ['sam@example.com'],
    },
    ctx,
  );
  expect(response.status).toBe('pending_approval');
  return /\b(\d{6})\b/.exec(chat.sent.at(-1)!)![1]!;
}

describe('the state', () => {
  test('says what is wrong, each in its words', () => {
    expect(page.view(false)).toMatchObject({
      timeZone: 'America/Los_Angeles',
      date: 'Monday 2 March',
      utcNote: false,
      state: { on: true, warnings: [] },
      tabs: [],
    });
    writeFileSync(files.policyPath, 'nothing');
    writeFileSync(files.settingsPath, 'nothing');
    logBroken = true;
    verdict = { result: 'unknown', reason: 'timed_out' };
    build({ chat: false });
    const view = page.view(false);
    expect(view.state.warnings).toEqual([
      'The policy file is missing or invalid, so everything is refused.',
      'The settings file is missing or invalid, so everything is refused.',
      'The action log cannot be written, so actions are refused.',
      'No chat is connected.',
      "The assistant's tool limit is not confirmed.",
    ]);
    expect(view).toMatchObject({ timeZone: 'UTC', utcNote: true });
    expect(view.questions).toMatchObject({
      value: { list: [], none: 'No chat is connected, so Inky cannot ask you anything.' },
    });
  });

  test('is one answer for all within its second', () => {
    page.view(false);
    verdict = { result: 'unknown', reason: 'timed_out' };
    clock.advance(999);
    expect(page.view(false).state.warnings).toEqual([]);
    clock.advance(1);
    expect(page.view(false).state.warnings).toHaveLength(1);
  });
});

describe('open questions', () => {
  test('are in the gate words of the chat list, without codes or identifiers', async () => {
    const code = await ask();
    // Beside the entries of the page's own readings.
    const written = () => logged().filter((entry) => !entry.startsWith('read_calendar'));
    const before = written();
    const view = await opened();
    expect(view.questions).toEqual({
      ok: true,
      value: {
        list: [
          {
            what: 'Create an event, Monday 2026-03-02 12:30 (UTC-08:00)',
            asked: '10:00',
            expires: '10:15',
            expiresMs: clock.now().getTime() + 15 * MINUTE,
          },
        ],
        none: 'No question is open.',
      },
    });
    const { actionId, approvalDigest } = readLog(files.folder)[0]!;
    const sent = JSON.stringify(view);
    for (const secret of [code, actionId, approvalDigest!, 'conversation-1', '1000001', 'secret']) {
      expect(sent).not.toContain(secret);
    }
    expect(view.actions).toMatchObject({ value: { rows: [{ outcome: 'waiting' }] } });
    expect(written()).toEqual(before);

    // Gone at its expiry, though no tick has ended it, and looking ends nothing.
    clock.advance(15 * MINUTE);
    expect(page.view(false).questions).toMatchObject({ value: { list: [] } });
    expect(written()).toEqual(before);
  });

  test('one still being sent is not listed, and its row does not say it is closed', async () => {
    let delivered = () => {};
    const sending = new Promise<void>((begun) => {
      chat.send = () => new Promise<void>((resolve) => ((delivered = resolve), begun()));
    });
    event('mine', '15:00', '16:00', { organizer: { self: true } });
    const asking = gate.handle('cancel_event', { eventId: 'mine' }, ctx);
    await sending;
    const view = page.view(false);
    expect(view.questions).toMatchObject({ value: { list: [] } });
    expect(view.actions).toMatchObject({ value: { rows: [{ outcome: 'waiting' }] } });
    delivered();
    await asking;
  });

  test('are listed with the one that expires first on top', async () => {
    await ask('12:30');
    clock.advance(MINUTE);
    await ask('13:30');
    // The gate lists them as asked, which is also as they expire; the page does not rely on it.
    const real = ChatRoute.prototype.pageQuestions;
    const reversed = vi.spyOn(ChatRoute.prototype, 'pageQuestions').mockImplementation(function (
      this: ChatRoute,
    ) {
      return real.call(this).reverse();
    });
    expect(page.view(false).questions).toMatchObject({
      value: { list: [{ expires: '10:15' }, { expires: '10:16' }] },
    });
    reversed.mockRestore();
  });

  test('that cannot be read are said to be so, and the rest is shown', () => {
    const broken = vi.spyOn(ChatRoute.prototype, 'pageQuestions').mockImplementation(() => {
      throw new Error('secret');
    });
    expect(page.view(false)).toMatchObject({
      state: { on: true },
      questions: { ok: false, say: 'I could not read the open questions.' },
      actions: { ok: true },
    });
    broken.mockRestore();
  });

  test.each<[string, () => void]>([
    ['"stop" was sent', () => void gate.stop('user')],
    // Stopped by itself: nothing has ended the question yet.
    ['the folder of the stop state is lost', () => rmSync(join(files.folder, 'id'))],
  ])('none are listed once %s', async (_, stop) => {
    await ask();
    page.view(false);
    clock.advance(1000);
    stop();
    expect(page.view(false)).toMatchObject({
      state: { on: false },
      questions: { value: { list: [], none: 'No question is open. "Stop" cancels them all.' } },
    });
  });
});

describe('the day', () => {
  test('is read once for all pages, at most once a minute, and every 5 minutes', async () => {
    event('later-id', '14:00', '15:00', { summary: 'Dentist', location: 'Main Street' });
    calendar.seed({
      id: 'trip-id',
      start: { date: '2026-03-02' },
      end: { date: '2026-03-03' },
    });
    expect(page.view(true).day).toEqual({ kind: 'loading' });
    page.view(true);
    await settled();
    const view = page.view(false);
    expect(view.day).toEqual({
      kind: 'read',
      readAt: '10:00',
      more: 0,
      empty: 'Nothing is on your calendar today.',
      events: [
        expect.objectContaining({ group: 'all_day', when: 'All day', title: '(no title)' }),
        {
          group: 'timed',
          fromMs: Date.parse('2026-03-02T14:00:00-08:00'),
          toMs: Date.parse('2026-03-02T15:00:00-08:00'),
          when: '14:00 to 15:00',
          title: '«Dentist»',
          place: '«Main Street»',
        },
      ],
    });
    expect(JSON.stringify(view)).not.toMatch(/later-id|trip-id/);
    expect(logged()).toEqual(['read_calendar allow page', 'read_calendar result ok ok']);

    clock.advance(MINUTE - 1);
    await opened();
    expect(reads()).toBe(1);
    clock.advance(1);
    page.view(false);
    await settled();
    expect(reads()).toBe(1);
    await opened();
    expect(reads()).toBe(2);
    clock.advance(5 * MINUTE);
    page.view(false);
    await settled();
    expect(reads()).toBe(3);
  });

  test('lists 100 events and counts the rest', async () => {
    for (let index = 0; index < 107; index++) event(`e${index}`, '14:00', '15:00');
    const { day } = await opened();
    expect(day.kind === 'read' && [day.events.length, day.more]).toEqual([100, 7]);
  });

  test.each<[string, () => void, string, string]>([
    [
      'the policy does not allow it',
      () => writeFileSync(files.policyPath, shipped.replace('r: allow', 'r: ask')),
      'The policy does not allow reading your calendar.',
      'read_calendar refuse page:read_calendar',
    ],
    [
      'the settings are invalid',
      () => writeFileSync(files.settingsPath, 'nothing'),
      'The settings file is missing or invalid, so your calendar is not read.',
      'read_calendar refuse page:settings_invalid:bad_structure',
    ],
    [
      'the settings name no calendar',
      () => writeFileSync(files.settingsPath, example.replace('google', 'none')),
      'No calendar is connected.',
      'read_calendar refuse page:not_connected',
    ],
    [
      'another calendar is connected than the settings name',
      () => writeFileSync(files.settingsPath, example.replace('id: primary', 'id: other')),
      'The settings name another calendar than the one Inky is connected to. Restart Inky.',
      'read_calendar refuse page:wrong_calendar',
    ],
  ])('is not read when %s', async (_, spoil, say, entry) => {
    spoil();
    expect((await opened()).day).toEqual({ kind: 'none', say });
    expect(reads()).toBe(0);
    expect(logged()).toEqual([entry]);
  });

  test('has no time for an event whose time cannot be read', async () => {
    const start = { dateTime: 'soon' };
    const odd = { ...calendar.seed({ id: 'odd', start, end: start }) };
    calendar.listEvents = async () => ({ events: [odd] });
    const midnight = Date.parse('2026-03-02T00:00:00-08:00');
    expect((await opened()).day).toMatchObject({
      events: [{ group: 'unclear', when: 'Time unclear', fromMs: midnight, toMs: midnight }],
    });
  });

  test.each<[string, () => void]>([
    [
      'more pages than are read',
      () => {
        calendar.pageSize = 1;
        for (let index = 0; index < 21; index++) event(`e${index}`, '14:00', '15:00');
      },
    ],
    [
      'too much text',
      () => {
        const description = 'x'.repeat(1_000_000);
        for (let index = 0; index < 17; index++) {
          event(`e${index}`, '14:00', '15:00', { description });
        }
      },
    ],
  ])('shows nothing of a calendar with %s', async (_, fill) => {
    fill();
    expect((await opened()).day).toEqual({ kind: 'none', say: UNREAD });
    expect(logged().at(-1)).toBe('read_calendar result failed too_large');
  });

  test.each<[string, () => void, string]>([
    [
      'the policy is withdrawn',
      () => writeFileSync(files.policyPath, shipped.replace('r: allow', 'r: ask')),
      'The policy does not allow reading your calendar.',
    ],
    [
      'the time zone changes',
      () =>
        writeFileSync(files.settingsPath, example.replace('America/Los_Angeles', 'America/Denver')),
      SOON,
    ],
  ])('what was read is not shown once %s', async (_, change, say) => {
    event('a', '14:00', '15:00');
    await opened();
    change();
    clock.advance(1000);
    expect(page.view(false).day).toEqual({ kind: 'none', say });
  });

  test('is not read if the log cannot be written', async () => {
    logBroken = true;
    expect((await opened()).day).toEqual({ kind: 'none', say: UNREAD });
    expect(reads()).toBe(0);
  });

  test('a failed read shows no events and is logged with its reason', async () => {
    event('a', '14:00', '15:00');
    await opened();
    calendar.offline = true;
    clock.advance(MINUTE);
    expect((await opened()).day).toEqual({ kind: 'none', say: UNREAD });
    expect(logged().at(-1)).toBe('read_calendar result failed unreachable');
  });

  test('a slow read is "loading" for 20 seconds, and "stop" ends it', async () => {
    event('a', '14:00', '15:00');
    const hold = calendar.holdReply('listEvents');
    expect(page.view(true).day).toEqual({ kind: 'loading' });
    await hold.received;
    clock.advance(20_000);
    expect(page.view(false).day).toEqual({ kind: 'none', say: UNREAD });
    // No second read while one is under way, however long it takes.
    clock.advance(MINUTE);
    page.view(true);
    expect(logged()).toEqual(['read_calendar allow page']);
    gate.stop('user');
    hold.release();
    await settled();
    expect(page.view(false).day).toEqual({
      kind: 'none',
      say: 'Inky is stopped, so your calendar is not read.',
    });
    expect(logged().at(-1)).toBe('read_calendar result failed stopped');
  });

  test('nothing read before a "stop" comes back with "start"', async () => {
    event('a', '14:00', '15:00');
    await opened();
    gate.stop('user');
    gate.start();
    // Nothing failed, so the page does not say that the calendar could not be read.
    expect(page.view(false).day).toEqual({ kind: 'none', say: SOON });
    // Without a page being opened, and as soon as a minute has passed.
    clock.advance(MINUTE);
    page.view(false);
    await settled();
    expect(page.view(false).day.kind).toBe('read');
    expect(reads()).toBe(2);
  });

  test('the day before is not shown as today', async () => {
    clock.setWallClock('2026-03-02T23:59:00-08:00');
    event('a', '23:00', '23:30');
    await opened();
    clock.advance(MINUTE);
    const view = page.view(false);
    expect(view.date).toBe('Tuesday 3 March');
    expect(view.day.kind).not.toBe('read');
    await settled();
    expect(page.view(false).day).toMatchObject({ kind: 'read', events: [] });
  });
});

test('looking changes no saved state but the log (R39.2)', async () => {
  await ask();
  const saved = () =>
    readdirSync(files.folder)
      .filter((name) => name !== 'actions.jsonl')
      .map((name) => [name, readFileSync(join(files.folder, name), 'utf8')]);
  const before = saved();
  const entries = logged().length;
  await opened();
  expect(saved()).toEqual(before);
  expect(logged().slice(entries)).toEqual([
    'read_calendar allow page',
    'read_calendar result ok ok',
  ]);
});

test('a tab that fails takes nothing from the rest, and a day of another block is refused', () => {
  const calendarBlock = BLOCKS[0]!;
  const lamp: AnyBlock = {
    ...calendarBlock,
    name: 'lamp',
    noun: 'your lamp',
    operations: new Map([['lamp', calendarBlock.operations.get('cancel_event')!]]),
    actions: ['lamp'],
    connection: undefined,
    daily: undefined,
    open: () => ({ run: async () => null as never, approved: async () => null as never }),
  };
  const broken = () => {
    throw new Error('secret');
  };
  const tab = { title: 'Films', lines: broken };
  build({
    blocks: [calendarBlock, { ...lamp, page: { ...calendarBlock.page!, today: undefined, tab } }],
  });
  expect(page.view(false).tabs).toEqual([{ title: 'Films', lines: null }]);
  // The calendar's line is not the lamp's own, so the lamp is incomplete.
  build({ blocks: [calendarBlock, { ...lamp, page: { ...calendarBlock.page!, tab } }] });
  expect(page.view(false).tabs).toEqual([]);
});
