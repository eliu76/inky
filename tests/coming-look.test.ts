// The switch for reminders of events, and the look at the calendar as the gate runs it (R61, R65.3,
// R65.5, R67.1, R68.1). When a look is wanted is the block's to say, so the tests say it here.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import type { Message, Opened } from '../src/gate/block.ts';
import { calendar as block } from '../src/gate/blocks/calendar/index.ts';
import { openBlocks } from '../src/gate/open-blocks.ts';
import { recentActions } from '../src/gate/page-log.ts';
import { parseSettings } from '../src/gate/settings.ts';
import { createState, StopState } from '../src/gate/stop.ts';
import { init, layout, startGate, type RunningGate } from '../src/main.ts';
import { example, readLog } from './support/gate-folder.ts';
import { askOnce } from './support/running-gate.ts';
import { inPlace } from './support/tool-limit.ts';

const NOW = '2026-12-28T10:00:00-08:00';
const ON = 'Event reminders are on, 30 minutes before the start.';
const NOT_PERMITTED = 'The policy does not allow event reminders, so none is sent.';
const BAD =
  'eventReminderMinutes in the settings is not valid. It must be a whole number from 5 to 120.';

let home: string;
let clock: FakeClock;
let chat: FakeChat;
let calendar: FakeCalendar;
let running: RunningGate | undefined;
let said: string[];
/** What the block is made to answer. */
let wants: boolean;
let messages: Message[];

function settings(minutes?: number | string, calendarId = 'primary'): void {
  writeFileSync(
    layout(home).settings,
    `timezone: America/Los_Angeles
user: { senderId: '1000001', chatId: '1000001' }
calendar: { provider: google, id: ${calendarId} }
workHours: { days: [mon], start: '09:00', end: '17:00' }
guests: []
${minutes === undefined ? '' : `eventReminderMinutes: ${minutes}\n`}`,
  );
}

async function start(withChat = true, connected = true): Promise<void> {
  running = await startGate({
    home,
    clock,
    chat: withChat ? chat : undefined,
    say: (line) => said.push(line),
    toolLimit: inPlace,
    connector: (_, beforeRequest) => {
      calendar.beforeRequest = beforeRequest;
      return connected ? calendar : undefined;
    },
  });
}

async function restart(withChat?: boolean, connected?: boolean): Promise<void> {
  await running!.close();
  said = [];
  await start(withChat, connected);
}

async function tick(): Promise<void> {
  running!.tick();
  await running!.idle();
}

const logged = () =>
  readLog(layout(home).folders.state)
    .filter(({ action }) => ['read_calendar', 'send_event_reminder'].includes(action))
    .map(({ action, decision, rule, result }) =>
      [action, decision, rule, result].filter(Boolean).join(' '),
    );
const looks = () => calendar.requests.filter(({ method }) => method === 'listEvents');
const editPolicy = (from: string, to: string) =>
  writeFileSync(layout(home).policy, readFileSync(layout(home).policy, 'utf8').replace(from, to));

/** The real block, except that the test says when it wants to look and what is due. */
function steered(): void {
  const open = block.open.bind(block);
  vi.spyOn(block, 'open').mockImplementation((parts) => {
    const opened: Opened<never, never> = open(parts) as Opened<never, never>;
    const coming = opened.coming!;
    const look = { ...coming.look!, wanted: () => wants };
    return { ...opened, coming: { ...coming, look, due: () => messages.splice(0) } };
  });
}

/** A message of the block that notes what became of it. */
function message(done: string[] = []): Message {
  return {
    actionId: 'soon',
    text: 'Coming up',
    claim: () => true,
    done: (outcome) => done.push(outcome),
  };
}

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-coming-')));
  clock = new FakeClock(NOW);
  chat = new FakeChat({ clock });
  calendar = new FakeCalendar();
  said = [];
  wants = false;
  messages = [];
  init(home, clock);
  settings(30);
});

afterEach(async () => {
  await running?.close();
  running = undefined;
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('the switch (R61)', () => {
  const read = (line: string) => parseSettings(`${example}\n${line}\n`);

  test.each([5, 30, 120])('%s minutes', (minutes) => {
    expect(read(`eventReminderMinutes: ${minutes}`)).toMatchObject({
      settings: { eventReminderMinutes: minutes },
    });
  });

  test.each(['4', '121', '7.5', "'30'", 'true', ''])('not a number of minutes: %s', (value) => {
    expect(read(`eventReminderMinutes: ${value}`)).toEqual({
      ok: false,
      reason: 'bad_reminder_minutes',
    });
  });

  test('with another fault it is not named as the cause', () => {
    expect(read('eventReminderMinutes: 4\nunknown: 1')).toEqual({
      ok: false,
      reason: 'bad_structure',
    });
  });

  test('without the entry nothing is said, offered or read, until it is there', async () => {
    settings();
    wants = true;
    await start();
    await tick();
    expect(said.join('\n')).not.toMatch(/event reminder/i);
    const offered = () => askOnce(running!.socketPath, 'get_policy');
    expect(await offered()).not.toContain('send_event_reminder');
    expect(looks()).toEqual([]);
    settings(30);
    expect(await offered()).toContain('send_event_reminder');
  });

  test('as it is, the block wants no look', async () => {
    await start();
    await tick();
    expect(looks()).toEqual([]);
    expect(chat.sent).toEqual([]);
  });

  test('the window says at the start that they are on, and what keeps them from coming', async () => {
    await start();
    expect(said).toContain(ON);
    expect(said).not.toContain(NOT_PERMITTED);
    editPolicy('send_event_reminder: allow', 'send_event_reminder: ask');
    await restart(false, false);
    expect(said).toEqual(
      expect.arrayContaining([
        ON,
        NOT_PERMITTED,
        'No chat is connected, so event reminders cannot be sent.',
        'No calendar is connected, so event reminders cannot be sent.',
      ]),
    );
    editPolicy('send_event_reminder: ask', 'send_event_reminder: allow');
    editPolicy('read_calendar: allow', 'read_calendar: refuse');
    await restart();
    expect(said).toContain(NOT_PERMITTED);
  });

  test('a value that becomes invalid is named once, and nothing is read', async () => {
    wants = true;
    steered();
    await start();
    settings(200);
    await tick();
    await tick();
    expect(said.filter((line) => line === BAD)).toHaveLength(1);
    expect(looks()).toEqual([]);
  });
});

describe('a look at the calendar', () => {
  beforeEach(async () => {
    wants = true;
    steered();
    await start();
  });

  test('is logged, and reads from now to a little past the time of a reminder', async () => {
    await tick();
    expect(looks()[0]!.args).toEqual([
      { timeMin: '2026-12-28T18:00:00.000Z', timeMax: '2026-12-28T18:40:00.000Z' },
    ]);
    expect(logged()).toEqual(['read_calendar allow read_calendar', 'read_calendar result ok ok']);
  });

  test.each(['read_calendar', 'send_event_reminder'])(
    'is not made without "allow" for %s, which is logged once',
    async (line) => {
      for (const value of ['ask', 'refuse']) {
        editPolicy(`${line}: allow`, `${line}: ${value}`);
        await tick();
        clock.advance(60_000);
        await tick();
        editPolicy(`${line}: ${value}`, `${line}: allow`);
      }
      expect(looks()).toEqual([]);
      expect(logged()).toEqual([`${line} refuse ${line}`]);
      editPolicy(`  ${line}: allow`, '');
      clock.advance(60_000);
      await tick();
      expect(looks()).toEqual([]);
      expect(logged().at(-1)).toBe(`${line} refuse not_listed`);
    },
  );

  test('the policy is asked again before a message is sent', async () => {
    const done: string[] = [];
    wants = false;
    editPolicy('read_calendar: allow', 'read_calendar: refuse');
    messages = [message(done)];
    await tick();
    expect(chat.sent).toEqual([]);
    expect(done).toEqual([]);
    editPolicy('read_calendar: refuse', 'read_calendar: allow');
    clock.advance(60_000);
    messages = [message(done)];
    await tick();
    expect(chat.sent).toEqual(['Coming up']);
    expect(done).toEqual(['sent']);
  });

  test('is not made with an invalid policy', async () => {
    writeFileSync(layout(home).policy, 'nonsense: [');
    await tick();
    expect(looks()).toEqual([]);
    expect(logged()).toEqual(['send_event_reminder refuse policy_invalid:yaml_error']);
  });

  test('is not made if it cannot be logged', async () => {
    rmSync(layout(home).log, { force: true });
    mkdirSync(layout(home).log);
    await tick();
    expect(looks()).toEqual([]);
  });

  test('that fails is logged with why, and waits a minute', async () => {
    calendar.offline = true;
    await tick();
    await tick();
    expect(logged()).toEqual([
      'read_calendar allow read_calendar',
      'read_calendar result failed unreachable',
    ]);
    calendar.offline = false;
    clock.advance(60_000);
    await tick();
    expect(logged().at(-1)).toBe('read_calendar result ok ok');
  });

  test('that gets only part of the calendar has failed', async () => {
    calendar.pageSize = 1;
    for (let n = 0; n < 25; n++) {
      calendar.seed({
        id: `event${n}`,
        start: { dateTime: '2026-12-28T10:30:00-08:00' },
        end: { dateTime: '2026-12-28T11:00:00-08:00' },
      });
    }
    await tick();
    expect(logged().at(-1)).toBe('read_calendar result failed too_large');
  });

  test('reads no other calendar than the one the settings name', async () => {
    settings(30, 'other');
    await tick();
    expect(looks()).toEqual([]);
    expect(logged().at(-1)).toBe('read_calendar result failed not_connected');
  });

  test('is not made while stopped', async () => {
    await chat.asUser('stop');
    await tick();
    expect(looks()).toEqual([]);
  });

  test('that hangs delays neither a request nor "stop", which ends it (R65.5)', async () => {
    const hold = calendar.holdReply('listEvents');
    running!.tick();
    await hold.received;
    // None of these waits for the held reply.
    running!.tick();
    expect(
      await askOnce(running!.socketPath, 'list_events', {
        from: '2026-12-28T00:00:00-08:00',
        to: '2026-12-29T00:00:00-08:00',
      }),
    ).toContain('"ok"');
    await chat.asUser('stop');
    expect(chat.sent.at(-1)).toMatch(/^Stopped\./);
    expect(looks()).toHaveLength(2);
    hold.release();
    await running!.idle();
    expect(logged().at(-1)).toBe('read_calendar result failed stopped');
  });

  test('the page lists no look that succeeded, and a message as "Event reminder"', async () => {
    messages = [message()];
    await tick();
    const listed = recentActions(layout(home).log)(
      { ...block.page!, noun: 'your calendar', watched: 'send_event_reminder' },
      clock.now(),
      'America/Los_Angeles',
      new Set(),
    );
    expect(listed).toMatchObject({
      value: { rows: [{ what: 'Event reminder', label: 'Done' }] },
    });
  });
});

test('a block may read and send only on its own lines', () => {
  const { coming } = block.open({ clock: new FakeClock() } as never);
  const other = {
    ...block,
    open: () => ({ coming: { ...coming!, look: { ...coming!.look!, reads: 'read_mail' } } }),
  };
  const lines: string[] = [];
  const { opened } = openBlocks([other as never], {
    own: [],
    parts: () => ({}) as never,
    say: (line) => lines.push(line),
  });
  expect(opened.size).toBe(0);
  expect(lines).toEqual([
    'The block calendar is incomplete (outbox), so all it offers is refused.',
  ]);
});

test('what came due is known from the latest "start", and not while stopped', async () => {
  const folder = join(home, 'own');
  mkdirSync(folder);
  const path = join(folder, 'stop.json');
  const time = new FakeClock(NOW);
  createState(path, time);
  const state = new StopState(path, time);
  expect(state.startedAt()).toBe(Date.parse(NOW));
  state.stop();
  expect(state.startedAt()).toBeUndefined();
  time.advance(60_000);
  state.start();
  expect(new StopState(path, time).startedAt()).toBe(Date.parse(NOW) + 60_000);
  // Stopped although stop.json still says running.
  writeFileSync(join(folder, 'id'), '22222222-2222-4222-8222-222222222222\n');
  expect(state.startedAt()).toBeUndefined();
});
