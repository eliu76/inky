// The morning summary in the whole gate (R29 to R31): when it is sent, that it is sent once, what
// ends it, and what the log holds. Its text is tested in summary-text.test.ts.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { BLOCKS } from '../src/gate/blocks/index.ts';
import { openBlocks } from '../src/gate/open-blocks.ts';
import { init, layout, startGate, type RunningGate } from '../src/main.ts';
import { readLog } from './support/gate-folder.ts';
import { askOnce } from './support/running-gate.ts';
import { inPlace } from './support/tool-limit.ts';

const DAY = '2026-12-28';
const HELLO = `Hello! Your day, Monday ${DAY} (America/Los_Angeles).`;
const EMPTY = `${HELLO}\nNothing is on your calendar today.`;
const UNREAD = `${HELLO}\nI could not read your calendar, so I do not know what is on today.`;
const SECRET = 'xylophone';
const MINUTE = 60_000;
const at = (time: string, date = DAY) => `${date}T${time}:00-08:00`;

let home: string;
let clock: FakeClock;
let chat: FakeChat;
let calendar: FakeCalendar;
let running: RunningGate | undefined;
let said: string[];

function settings(summaryTime?: string): void {
  writeFileSync(
    layout(home).settings,
    `timezone: America/Los_Angeles
user: { senderId: '1000001', chatId: '1000001' }
calendar: { provider: google, id: primary }
workHours: { days: [mon], start: '09:00', end: '17:00' }
guests:
  - { name: Sam, email: sam@example.com }
${summaryTime ? `summaryTime: '${summaryTime}'\n` : ''}`,
  );
}

async function start(): Promise<void> {
  running = await startGate({
    home,
    clock,
    chat,
    say: (line) => said.push(line),
    toolLimit: inPlace,
    connector: (_, beforeRequest) => {
      calendar.beforeRequest = beforeRequest;
      return calendar;
    },
  });
}

async function restart(): Promise<void> {
  await running!.close();
  await start();
}

/** One tick, and all that it began. */
async function tick(): Promise<void> {
  running!.tick();
  await running!.idle();
}

/** Ticks at this time of the day. */
async function when(time: string, date = DAY): Promise<void> {
  clock.setWallClock(at(time, date));
  await tick();
}

/** Ticks when the second try is due. */
async function twoMinutesLater(): Promise<void> {
  clock.advance(2 * MINUTE);
  await tick();
}

/** Begins the summary and stops it where the calendar has not yet answered. */
async function held() {
  const hold = calendar.holdReply('listEvents');
  running!.tick();
  await hold.received;
  return hold;
}

const logged = () =>
  (existsSync(layout(home).log) ? readLog(layout(home).folders.state) : [])
    .filter(({ action }) => action === 'send_summary')
    .map(({ decision, rule, result }) => [decision, rule, result].filter(Boolean).join(' '));
const dates = () => readFileSync(layout(home).summaryDates, 'utf8');
const editPolicy = (from: string, to: string) =>
  writeFileSync(layout(home).policy, readFileSync(layout(home).policy, 'utf8').replace(from, to));

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-summary-')));
  clock = new FakeClock(at('07:30'));
  chat = new FakeChat({ clock });
  calendar = new FakeCalendar();
  said = [];
  init(home, clock);
  settings('07:30');
  await start();
});

afterEach(async () => {
  await running?.close();
  running = undefined;
  rmSync(home, { recursive: true, force: true });
});

describe('when it is sent (R27.3, R29)', () => {
  test.each([
    ['07:29', 0],
    ['07:30', 1],
    ['07:44', 1],
    ['07:45', 0],
  ])('at %s: %i message', async (time, messages) => {
    await when(time);
    await tick();
    expect(chat.sent).toEqual(messages ? [EMPTY] : []);
    expect(logged()).toEqual(messages ? ['allow send_summary', 'result read sent'] : []);
  });

  test('the window says whether it is on, and a new time counts without a restart', async () => {
    expect(said).toContain('The morning summary is on, at 07:30 (America/Los_Angeles).');
    settings();
    editPolicy('send_summary: allow', 'send_summary: ask');
    await restart();
    expect(said).toContain('The morning summary is off.');
    await tick();
    expect(chat.sent).toEqual([]);
    settings('07:30');
    await restart();
    expect(said).toContain('The policy does not allow the morning summary, so none is sent.');
    editPolicy('send_summary: ask', 'send_summary: allow');
    settings('06:59');
    await tick();
    await tick();
    expect(said.filter((line) => line.startsWith('The summary time'))).toHaveLength(1);
    settings('07:30');
    await tick();
    expect(chat.sent).toEqual([EMPTY]);
  });

  test('the date is saved before the calendar is read, and only once per date', async () => {
    const hold = await held();
    expect(dates()).toBe(`{"dates":["${DAY}"]}\n`);
    hold.release();
    await running!.idle();
    await restart();
    await tick();
    clock.setWallClock(at('07:00'));
    settings('07:05');
    await restart();
    await when('07:05');
    expect(chat.sent).toEqual([EMPTY]);
    await when('07:05', '2026-12-29');
    expect(chat.sent).toHaveLength(2);
  });

  test('nothing is read or sent if the date cannot be saved', async () => {
    mkdirSync(layout(home).summaryDates);
    await tick();
    await tick();
    expect(calendar.requests).toEqual([]);
    expect(chat.sent).toEqual([]);
    expect(logged()).toEqual(['refuse date_not_saved not_sent']);
  });

  test.each([
    ['damaged', '{"dates":["2026-12', 'date_unreadable'],
    ['far ahead', '{"dates":["2027-01-05"]}\n', 'date_ahead'],
  ])('a saved date that is %s uses up today only', async (_, content, rule) => {
    writeFileSync(layout(home).summaryDates, content);
    await tick();
    expect(chat.sent).toEqual([]);
    expect(logged()).toEqual([`refuse ${rule} not_sent`]);
    await when('07:30', '2026-12-29');
    expect(chat.sent).toHaveLength(1);
  });
});

describe('the second try (R29.5)', () => {
  test('after two failed reads it says so, also just past the 15 minutes', async () => {
    calendar.offline = true;
    await when('07:44');
    expect(chat.sent).toEqual([]);
    clock.advance(MINUTE);
    await tick();
    expect(calendar.requests).toHaveLength(1);
    clock.advance(MINUTE);
    await tick();
    expect(calendar.requests).toHaveLength(2);
    expect(chat.sent).toEqual([UNREAD]);
    expect(logged().at(-1)).toBe('result unread sent');
  });

  test('another calendar than the connected one is not read', async () => {
    const other = readFileSync(layout(home).settings, 'utf8').replace('id: primary', 'id: other');
    writeFileSync(layout(home).settings, other);
    await tick();
    await twoMinutesLater();
    expect(calendar.requests).toEqual([]);
    expect(chat.sent).toEqual([UNREAD]);
  });

  test('a message that certainly did not arrive is sent once more, never a third time', async () => {
    chat.fails = 'not_sent';
    await tick();
    chat.fails = undefined;
    await twoMinutesLater();
    expect(chat.sent).toEqual([EMPTY]);
    expect(calendar.requests).toHaveLength(1);

    chat.fails = 'not_sent';
    await when('07:30', '2026-12-29');
    await twoMinutesLater();
    chat.fails = undefined;
    await twoMinutesLater();
    expect(chat.sent).toHaveLength(1);
    expect(logged().at(-1)).toBe('result read not_sent');
  });

  test('a message that may have arrived is not repeated', async () => {
    chat.fails = 'unknown';
    await tick();
    chat.fails = undefined;
    await twoMinutesLater();
    expect(chat.sent).toEqual([EMPTY]);
    expect(logged().at(-1)).toBe('result read unknown');
  });
});

describe('what ends it (R30)', () => {
  test('"stop" before the time or while waiting, and "start" revives neither', async () => {
    chat.fails = 'not_sent';
    await tick();
    chat.fails = undefined;
    await chat.asUser('stop');
    await chat.asUser('start');
    await twoMinutesLater();
    expect(logged().at(-1)).toBe('refuse stopped not_sent');

    clock.setWallClock(at('07:29', '2026-12-29'));
    await chat.asUser('stop');
    await when('07:30', '2026-12-29');
    await chat.asUser('start');
    await tick();
    expect(logged().at(-1)).toBe('refuse stopped not_sent');
    expect(chat.sent.filter((text) => text.startsWith('Hello'))).toEqual([]);
    expect(calendar.requests).toHaveLength(1);
  });

  test('"stop" is answered while the calendar is read, and nothing follows', async () => {
    const hold = await held();
    await chat.asUser('stop');
    expect(chat.sent.join()).toMatch(/^Stopped/);
    await chat.asUser('start');
    hold.release();
    await running!.idle();
    await twoMinutesLater();
    expect(chat.sent.filter((text) => text.startsWith('Hello'))).toEqual([]);
    expect(logged()).toEqual(['allow send_summary', 'refuse stopped not_sent']);
  });

  test.each([
    ['the policy line is gone', () => editPolicy('  send_summary', '  # '), 'not_listed'],
    ['reading is refused', () => editPolicy('calendar: allow', 'calendar: ask'), 'read_calendar'],
    ['the time is removed', () => settings(), 'summary_off'],
    ['the calendar answers late', () => clock.advance(15 * MINUTE), 'late'],
    ['quiet hours begin', () => clock.setWallClock(at('21:00')), 'quiet_hours'],
  ])('checked again right before sending: %s', async (_, change, rule) => {
    const hold = await held();
    change();
    hold.release();
    await running!.idle();
    expect(chat.sent).toEqual([]);
    expect(logged()).toEqual(['allow send_summary', `refuse ${rule} not_sent`]);
  });

  test('a policy that does not allow it stops the reading too', async () => {
    editPolicy('send_summary: allow', 'send_summary: ask');
    await tick();
    expect(calendar.requests).toEqual([]);
    expect(logged()).toEqual(['refuse send_summary not_sent']);
  });

  test('a log that cannot be written stops the reading', async () => {
    rmSync(layout(home).log, { force: true });
    mkdirSync(layout(home).log);
    await tick();
    expect(calendar.requests).toEqual([]);
    expect(chat.sent).toEqual([]);
  });

  test('closing during a read, or before the second try, sends nothing and logs it', async () => {
    const hold = await held();
    const closing = running!.close();
    hold.release();
    await closing;
    expect(logged().at(-1)).toBe('refuse closing not_sent');

    clock.setWallClock(at('07:30', '2026-12-29'));
    await start();
    calendar.offline = true;
    await tick();
    await running!.close();
    expect(logged().at(-1)).toBe('result not_read not_sent');
    expect(chat.sent).toEqual([]);
  });
});

describe('beside the rest of the gate (R28.8, R31.2)', () => {
  test('an open question stays open, and "yes" still works', async () => {
    const event = { title: 'Lunch', start: at('12:00'), end: at('13:00'), guests: ['Sam'] };
    await askOnce(running!.socketPath, 'create_event', event);
    const code = /"yes (\d{6})"/.exec(chat.sent[0]!)![1];
    await tick();
    expect(chat.sent[1]).toBe(EMPTY);
    await chat.asUser(`yes ${code}`);
    await running!.idle();
    expect(calendar.events()).toHaveLength(1);
  });

  test('no event text and no outside error is in the log or the window', async () => {
    calendar.seed({
      id: SECRET,
      summary: SECRET,
      location: SECRET,
      description: SECRET,
      attendees: [{ email: `${SECRET}@example.com`, displayName: SECRET }],
      start: { dateTime: at('09:00') },
      end: { dateTime: at('10:00') },
    });
    await tick();
    expect(chat.sent[0]).toContain(SECRET);
    for (const [day, fails] of [
      ['29', 'not_sent'],
      ['30', 'unknown'],
    ] as const) {
      chat.fails = fails;
      await when('07:30', `2026-12-${day}`);
      await twoMinutesLater();
    }
    calendar.listEvents = () => Promise.reject(new Error(SECRET));
    await when('07:30', '2026-12-31');
    await twoMinutesLater();
    const log = readFileSync(layout(home).log, 'utf8');
    expect(log + said.join()).not.toMatch(new RegExp(`${SECRET}|fake |Nothing is on`));
  });
});

test('a block whose daily message has no policy lines of its own is incomplete', () => {
  const calendarBlock = BLOCKS[0]!;
  const lines: string[] = [];
  const { refused } = openBlocks(
    [{ ...calendarBlock, daily: { ...calendarBlock.daily!, action: 'send_news' } }],
    {
      own: [],
      parts: () => {
        throw new Error('not opened');
      },
      say: (line) => lines.push(line),
    },
  );
  expect(refused.get('list_events')).toBe('block_incomplete:daily');
  expect(lines).toHaveLength(1);
});
