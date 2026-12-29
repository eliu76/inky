// Sending each reminder of an event once: what is saved before and after a send, 5 messages a day
// and 2 for an event, when the calendar is looked at, night, "stop" and "start", clocks, the saved
// file, and the row on the page. Every test counts what was sent. Made-up data.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import type { Source } from '../src/gate/block.ts';
import { comingOutbox } from '../src/gate/blocks/calendar/coming-outbox.ts';
import { calendar as block } from '../src/gate/blocks/calendar/index.ts';
import { recentActions } from '../src/gate/page-log.ts';
import { init, layout, startGate, type RunningGate } from '../src/main.ts';
import { readLog } from './support/gate-folder.ts';
import { inPlace } from './support/tool-limit.ts';

/** `before`: nothing is written. `after`: the file is replaced, and the save still fails. */
let saving: 'before' | 'after' | undefined;
/** Called once, as soon as the record of event reminders is saved. */
let onSave: (() => void) | undefined;
vi.mock('../src/gate/saved.ts', async (original) => {
  const real = await original<typeof import('../src/gate/saved.ts')>();
  return {
    ...real,
    writeSaved(path: string, data: Buffer) {
      const ours = path.endsWith('event-reminders.json');
      if (!ours || saving !== 'before') real.writeSaved(path, data);
      if (ours && saving) throw new Error('disk full');
      if (ours) {
        const seen = onSave;
        onSave = undefined;
        seen?.();
      }
    },
  };
});

const MINUTE = 60_000;
const DAY = '2026-12-28';
const at = (time: string, date = DAY) => `${date}T${time}:00-08:00`;
const CANNOT = 'I cannot read your calendar, so event reminders may be missing.';
const LAST = 'This was the last event reminder today';

let home: string;
let clock: FakeClock;
let chat: FakeChat;
let calendar: FakeCalendar;
let running: RunningGate | undefined;
let zone: string;

function settings(minutes: number | null = 30, timezone = zone): void {
  zone = timezone;
  writeFileSync(
    layout(home).settings,
    `timezone: ${timezone}
user: { senderId: '1000001', chatId: '1000001' }
calendar: { provider: google, id: primary }
workHours: { days: [mon], start: '09:00', end: '17:00' }
guests: []
${minutes === null ? '' : `eventReminderMinutes: ${minutes}\n`}`,
  );
}

async function start(withChat = true): Promise<void> {
  running = await startGate({
    home,
    clock,
    chat: withChat ? chat : undefined,
    say: () => {},
    toolLimit: inPlace,
    connector: (_, beforeRequest) => {
      calendar.beforeRequest = beforeRequest;
      return calendar;
    },
  });
}

async function restart(withChat?: boolean): Promise<void> {
  await running!.close();
  await start(withChat);
}

async function tick(): Promise<void> {
  running!.tick();
  await running!.idle();
}

/** What one minute of the gate's ticks does: a look, and the sending of what it found. */
async function twice(): Promise<void> {
  await tick();
  await tick();
}

async function pass(minutes: number, step = 1): Promise<void> {
  for (let left = minutes; left > 0; left -= step) {
    clock.advance(Math.min(step, left) * MINUTE);
    await twice();
  }
}

/** Up to this time of the computer's clock. */
async function to(time: string, date = DAY, step = 1): Promise<void> {
  await pass((Date.parse(at(time, date)) - clock.now().getTime()) / MINUTE, step);
  await twice();
}

/** The computer's clock is changed; the monotonic one does not move. */
async function jump(time: string, date = DAY): Promise<void> {
  clock.setWallClock(at(time, date));
  await tick();
  await tick();
}

function add(id: string, time: string, date = DAY, title = id, place = ''): void {
  const start = at(time, date);
  calendar.seed({
    id,
    summary: title,
    location: place,
    organizer: { self: true },
    start: { dateTime: start },
    end: { dateTime: start },
  });
}

/** The user in their own calendar, not through the gate. */
async function byUser(change: () => Promise<unknown>): Promise<void> {
  const { beforeRequest } = calendar;
  calendar.beforeRequest = () => {};
  try {
    await change();
  } finally {
    calendar.beforeRequest = beforeRequest;
  }
}

const move = (id: string, time: string) =>
  byUser(async () => {
    const { etag } = (await calendar.getEvent(id))!;
    const end = new Date(Date.parse(at(time)) + 30 * MINUTE).toISOString();
    const when = { start: at(time), end, timeZone: zone };
    await calendar.patchEventTime(id, when, { ifMatch: etag, sendUpdates: 'none' });
  });

const cancel = (id: string) =>
  byUser(async () => {
    const { etag } = (await calendar.getEvent(id))!;
    await calendar.deleteEvent(id, { ifMatch: etag, sendUpdates: 'none' });
  });

const path = () => join(layout(home).folders.state, 'event-reminders.json');
const saved = () => JSON.parse(readFileSync(path(), 'utf8'));
/** The titles of each reminder message, or the whole of another one. */
const heard = () =>
  chat.sent
    .filter((text) => !/^(Stopped\.|Started\.|Inky was not)/.test(text))
    .map((text) => {
      if (!text.startsWith('Hello!')) return text;
      const titles = [...text.matchAll(/^\d\d:\d\d: «(.*?)»/gm)].map((found) => found[1]);
      return titles.join(' ');
    });
const looks = () => calendar.requests.filter(({ method }) => method === 'listEvents').length;
const logged = () =>
  readLog(layout(home).folders.state)
    .filter(({ action }) => action === 'send_event_reminder')
    .map(({ decision, rule, result }) => [decision, rule, result].filter(Boolean).join(' '));

/** Each message of the chat, seen as it is handed over. */
function onSend(seen: (text: string) => void | Promise<void>) {
  const send = chat.send.bind(chat);
  vi.spyOn(chat, 'send').mockImplementation(async (text) => {
    await seen(text);
    await send(text);
  });
}

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-send-events-')));
  clock = new FakeClock(at('09:00'));
  chat = new FakeChat({ clock });
  calendar = new FakeCalendar();
  zone = 'America/Los_Angeles';
  init(home, clock);
  settings();
});

afterEach(async () => {
  saving = undefined;
  onSave = undefined;
  await running?.close();
  running = undefined;
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('after the claim (R66.1)', () => {
  beforeEach(async () => {
    add('a', '10:00');
    await start();
  });

  test.each([undefined, 'unknown'] as const)('%s: never again', async (fails) => {
    chat.fails = fails;
    await to('09:30');
    chat.fails = undefined;
    await to('09:45');
    await restart();
    await to('10:30');
    expect(heard()).toEqual(['a']);
    expect(saved()).toMatchObject({ count: 1 });
  });

  test('is saved before it goes out, so a gate that ends while sending sends no second', async () => {
    let atSend: unknown;
    onSend(() => {
      atSend = saved();
      // As after an end here: the file stays as it is, whatever becomes of the message.
      saving = 'before';
    });
    await to('09:30');
    expect(atSend).toMatchObject({ count: 1, sent: [{ on: DAY }] });
    saving = undefined;
    await restart();
    await to('10:30');
    expect(heard()).toEqual(['a']);
  });

  test('a gate that ends between saving and sending sends none', async () => {
    await to('09:29');
    saving = 'after';
    await to('09:30');
    saving = undefined;
    await restart();
    await to('10:30');
    expect(heard()).toEqual([]);
    expect(saved()).toMatchObject({ count: 1 });
  });

  test('a gate that ends between a look and saving sends it once', async () => {
    await to('09:29');
    running!.tick();
    await restart();
    await to('10:30');
    expect(heard()).toEqual(['a']);
  });

  test('certainly not sent: taken back, and tried after a minute while ahead', async () => {
    chat.fails = 'not_sent';
    await to('09:30');
    expect(saved()).toMatchObject({ count: 0, sent: [] });
    const tries = () => logged().filter((line) => line === 'result send not_sent').length;
    expect(tries()).toBe(1);
    await tick();
    expect(tries()).toBe(1);
    await to('09:35');
    expect(tries()).toBeGreaterThan(2);
    chat.fails = undefined;
    await to('10:30');
    expect(heard()).toEqual(['a']);
    expect(saved()).toMatchObject({ count: 1 });
  });

  test('certainly not sent until it began: never', async () => {
    chat.fails = 'not_sent';
    await to('10:00');
    chat.fails = undefined;
    await to('10:30');
    expect(heard()).toEqual([]);
  });

  test('not sent, and that cannot be saved: it stays used', async () => {
    onSend(() => {
      saving = 'before';
    });
    chat.fails = 'not_sent';
    await to('09:30');
    saving = undefined;
    chat.fails = undefined;
    await to('10:30');
    expect(heard()).toEqual([]);
  });

  test('cannot be saved: nothing is sent until it can', async () => {
    saving = 'before';
    await to('09:40');
    expect(heard()).toEqual([]);
    expect(logged()).toContain('result not_claimed not_sent');
    saving = undefined;
    await to('10:30');
    expect(heard()).toEqual(['a']);
  });
});

describe('few (R66.1, R66.2)', () => {
  test('all that is due comes in one message, and each is used', async () => {
    add('b', '07:20');
    add('a', '07:10');
    clock.setWallClock(at('06:30'));
    await start();
    await to('08:00');
    expect(heard()).toEqual(['a b']);
    expect(saved()).toMatchObject({ count: 1, sent: [{}, {}] });
  });

  test('5 messages a day, the fifth says so, and the next day counts anew', async () => {
    ['10:00', '11:00', '12:00', '13:00', '14:00', '15:00'].forEach((time, n) => add(`e${n}`, time));
    add('next', '10:00', '2026-12-29');
    await start();
    // In steps of 10 minutes: each is long enough for a look, and each reminder lasts 30.
    await to('15:00', DAY, 10);
    expect(heard()).toEqual(['e0', 'e1', 'e2', 'e3', 'e4']);
    expect(chat.sent.filter((text) => text.includes(LAST))).toEqual([chat.sent[4]]);
    const used = looks();
    await to('20:00', DAY, 10);
    expect(looks()).toBe(used);
    await restart();
    await jump('07:00', '2026-12-29');
    await to('10:00', '2026-12-29', 10);
    expect(heard().at(-1)).toBe('next');
    expect(chat.sent.at(-1)).not.toContain(LAST);
    expect(saved()).toMatchObject({ day: '2026-12-29', count: 1 });
  });

  test('an event moved to and fro gets one for each start, and 2 a day', async () => {
    add('a', '10:00');
    await start();
    await to('09:30');
    await move('a', '10:30');
    await to('10:05');
    expect(heard()).toEqual(['a', 'a']);
    for (const time of ['10:40', '11:00', '10:30', '12:00']) {
      await move('a', time);
      await pass(6);
    }
    await to('12:30');
    expect(heard()).toEqual(['a', 'a']);
  });
});

describe('the look (R63.4, R65)', () => {
  test('an ordinary day with 5 events needs under 250 (R65.1)', async () => {
    ['09:40', '11:00', '13:00', '16:00', '20:00'].forEach((time, n) => add(`e${n}`, time));
    clock.setWallClock(at('00:00'));
    await start();
    await to('00:00', '2026-12-29');
    expect(heard()).toHaveLength(5);
    expect(looks()).toBeGreaterThan(100);
    expect(looks()).toBeLessThan(250);
  }, 30_000);

  test.each([
    ['at night', () => clock.setWallClock(at('21:00'))],
    ['while stopped', () => chat.asUser('stop')],
    ['switched off', () => settings(null)],
  ])('none is made %s', async (_, arrange) => {
    add('a', '10:00');
    await start();
    await arrange();
    await to(clock.now().getTime() < Date.parse(at('21:00')) ? '10:30' : '23:00');
    expect(looks()).toBe(0);
    expect(heard()).toEqual([]);
  });

  test('none is made without a chat', async () => {
    await start(false);
    await to('10:30');
    expect(looks()).toBe(0);
  });

  test.each([
    ['cancelled', () => cancel('a')],
    ['moved later', () => move('a', '12:00')],
  ])('what was %s after the last look is not announced for its old time', async (_, change) => {
    add('a', '10:00');
    await start();
    await to('09:28');
    await change();
    await to('10:30');
    expect(heard()).toEqual([]);
  });

  test('a computer that slept looks again before it says anything', async () => {
    add('a', '12:00');
    await start();
    await to('09:02');
    await move('a', '14:00');
    // The monotonic clock stood still.
    await jump('11:45');
    expect(heard()).toEqual([]);
    await jump('13:45');
    expect(heard()).toEqual(['a']);
  });

  test('what is older than a minute is not sent from', async () => {
    add('a', '10:00');
    await start();
    await to('09:29');
    const looked = looks();
    clock.advance(MINUTE);
    calendar.offline = true;
    await tick();
    await tick();
    expect(looks()).toBeGreaterThan(looked);
    expect(heard()).toEqual([]);
  });
});

describe('night and lateness (R63.2, R63.3)', () => {
  test('a computer that wakes before its network looks again after a minute (R65.1)', async () => {
    add('a', '12:00');
    await start();
    await twice();
    calendar.offline = true;
    // The monotonic clock stood still.
    await jump('11:56');
    const failed = looks();
    clock.advance(10_000);
    calendar.offline = false;
    await twice();
    expect(looks()).toBe(failed);
    await pass(1);
    expect(heard()).toEqual(['a']);
    // After one that succeeded, 5 minutes again.
    const succeeded = looks();
    await pass(4);
    expect(looks()).toBe(succeeded);
  });

  test('07:10 comes at 07:00, and 21:40 not at all', async () => {
    add('late', '21:40');
    add('early', '07:10', '2026-12-29');
    add('dawn', '06:50', '2026-12-29');
    clock.setWallClock(at('20:30'));
    await start();
    // Through the night in steps: each reminder lasts 30 minutes.
    await to('06:50', '2026-12-29', 10);
    await to('06:59', '2026-12-29');
    expect(heard()).toEqual([]);
    await to('07:00', '2026-12-29');
    expect(heard()).toEqual(['early']);
  });

  test('the setup is no "start": what came due before it is sent', async () => {
    // Due at 08:50, and set up at 09:00.
    add('a', '09:20');
    await start();
    await twice();
    expect(heard()).toEqual(['a']);
  });

  test('one added shortly before comes at once, and none after it began', async () => {
    await start();
    await to('09:30');
    add('soon', '09:40');
    add('gone', '09:30');
    await to('09:36');
    expect(heard()).toEqual(['soon']);
  });
});

describe('"stop" and "start" (R67.2)', () => {
  beforeEach(async () => {
    add('a', '10:00');
    await start();
  });

  const resume = async () => {
    await chat.asUser('start');
    await to('10:30');
  };

  test('a stop between the look and the sending', async () => {
    await to('09:29');
    const hold = calendar.holdReply('listEvents');
    clock.advance(MINUTE);
    running!.tick();
    await hold.received;
    await chat.asUser('stop');
    hold.release();
    await to('09:40');
    await resume();
    expect(heard()).toEqual([]);
  });

  test('a stop between the claim and the send', async () => {
    await to('09:29');
    let stopped: Promise<unknown> | undefined;
    onSave = () => {
      stopped = chat.asUser('stop');
    };
    await to('09:30');
    await stopped;
    expect(heard()).toEqual([]);
    expect(logged()).toContain('result stopped not_sent');
    expect(saved()).toMatchObject({ count: 0, sent: [] });
  });

  test('one that came due while stopped is dropped, also after a restart', async () => {
    await to('09:00');
    await chat.asUser('stop');
    await to('09:40');
    await chat.asUser('start');
    await restart();
    await to('10:30');
    expect(heard()).toEqual([]);
  });

  test('one that was not sent before the stop is dropped', async () => {
    chat.fails = 'not_sent';
    await to('09:30');
    chat.fails = undefined;
    await chat.asUser('stop');
    await to('09:35');
    await resume();
    expect(heard()).toEqual([]);
  });

  test('one whose time comes after the start is sent', async () => {
    await chat.asUser('stop');
    await to('09:10');
    await resume();
    expect(heard()).toEqual(['a']);
  });
});

describe('clocks and settings (R66.1)', () => {
  beforeEach(async () => {
    add('a', '10:00');
    await start();
    await to('09:30');
  });

  test.each([
    ['a clock set back', () => jump('09:00')],
    ['other minutes', async () => settings(60)],
    ['another time zone', async () => settings(30, 'America/New_York')],
    ['another time zone, a day ahead', async () => settings(30, 'Asia/Tokyo')],
  ])('%s brings no second one', async (_, change) => {
    await change();
    await restart();
    await to('09:59');
    expect(heard()).toEqual(['a']);
  });

  test('a day ahead keeps the count, also back and forth', async () => {
    settings(30, 'Asia/Tokyo');
    await tick();
    settings(30, 'America/Los_Angeles');
    await tick();
    expect(saved()).toMatchObject({ day: DAY, count: 1 });
  });
});

describe('the saved file (R66.3, R68.3)', () => {
  const window = () => vi.spyOn(console, 'error').mockImplementation(() => {});
  const record = (more: object) =>
    JSON.stringify({ version: 1, day: DAY, count: 0, unreadSaid: false, sent: [], ...more });

  test.each([
    ['damaged', () => writeFileSync(path(), '{')],
    ['too large', () => writeFileSync(path(), record({}) + ' '.repeat(512 * 1024))],
    ['two days ahead', () => writeFileSync(path(), record({ day: '2026-12-30' }))],
    [
      'a link',
      () => {
        writeFileSync(join(home, 'elsewhere'), record({}));
        symlinkSync(join(home, 'elsewhere'), path());
      },
    ],
  ])('%s: nothing until the next day, and said once', async (_, damage) => {
    const said = window();
    add('a', '10:00');
    add('b', '10:00', '2026-12-29');
    damage();
    await start();
    await to('10:30');
    expect(heard()).toEqual([]);
    expect(looks()).toBe(0);
    expect(saved()).toMatchObject({ day: DAY, count: 5 });
    expect(lstatSync(path()).isFile()).toBe(true);
    expect(said.mock.calls.flat().filter((line) => /event reminder/.test(line))).toHaveLength(1);
    await jump('09:00', '2026-12-29');
    await to('10:00', '2026-12-29');
    expect(heard()).toEqual(['b']);
  });

  test('a clock set back by days and right again forgets nothing that was used', async () => {
    window();
    add('a', '12:00');
    await start();
    await to('11:30');
    await jump('11:31', '2026-12-26');
    await jump('11:32');
    await restart();
    await to('11:59');
    expect(heard()).toEqual(['a']);
    expect(saved()).toMatchObject({ day: DAY, count: 1, sent: [{ on: DAY }] });
  });

  test('a clock that was set brings a look at once', async () => {
    await start();
    await twice();
    const looked = looks();
    await jump('09:03');
    expect(looks()).toBe(looked + 1);
  });

  test("nor does it begin the day's count anew", async () => {
    window();
    writeFileSync(path(), record({ count: 5, unreadSaid: true }));
    add('a', '10:00');
    await start();
    await jump('09:00', '2026-12-26');
    await jump('09:01', '2026-12-20');
    await jump('09:02');
    expect(saved()).toMatchObject({ day: DAY, count: 5, unreadSaid: true });
    await to('10:00');
    expect(heard()).toEqual([]);
  });

  test('a clock that was far ahead silences until the next day, and no longer', async () => {
    window();
    const far = '2027-03-01';
    add('b', '10:00', '2026-12-29');
    add('far', '10:00', far);
    clock.setWallClock(at('09:30', far));
    writeFileSync(path(), record({ day: far }));
    await start();
    await twice();
    expect(heard()).toEqual(['far']);
    await jump('09:00');
    await to('10:00');
    await jump('09:00', '2026-12-29');
    await to('10:00', '2026-12-29');
    expect(heard()).toEqual(['far', 'b']);
    // What was used there counts again on its date.
    await jump('09:30', far);
    await twice();
    expect(heard()).toEqual(['far', 'b']);
    expect(saved()).toMatchObject({ day: far, count: 1 });
  });

  test('what was used comes back on the next day, its count only on its own date', async () => {
    window();
    const later = '2026-12-31';
    add('a', '10:00', later);
    const event = createHash('sha256').update('a').digest('hex');
    const sent = [{ event, start: Date.parse(at('10:00', later)), on: later }];
    writeFileSync(path(), record({ day: later, count: 4, sent }));
    await start();
    await twice();
    expect(saved()).toMatchObject({ day: DAY, count: 5, sent: [] });
    await jump('09:00', '2026-12-29');
    expect(saved()).toMatchObject({ day: '2026-12-29', count: 0, sent });
    add('b', '10:00', '2026-12-29');
    await to('09:30', '2026-12-29');
    expect(saved()).toMatchObject({ day: '2026-12-29', count: 1 });
    add('c', '10:10', later);
    await jump('09:40', later);
    await twice();
    expect(heard()).toEqual(['b', 'c']);
    expect(chat.sent.at(-1)).toContain(LAST);
    expect(saved()).toMatchObject({ day: later, count: 5 });
  });

  test('that cannot be replaced: nothing is sent, and said once', async () => {
    const said = window();
    add('a', '10:00');
    mkdirSync(path());
    await start();
    await to('10:30');
    expect(heard()).toEqual([]);
    expect(looks()).toBe(0);
    expect(said.mock.calls.flat().filter((line) => /event reminder/.test(line))).toHaveLength(1);
    rmSync(path(), { recursive: true });
  });

  test('a day ahead is used as it is', async () => {
    writeFileSync(path(), record({ day: '2026-12-29', count: 4 }));
    add('a', '10:00');
    await start();
    await to('10:30');
    expect(chat.sent).toEqual([expect.stringContaining(LAST)]);
    expect(saved()).toMatchObject({ day: '2026-12-29', count: 5, sent: [{ on: '2026-12-29' }] });
  });

  test('holds a hash and the start, for 2 days, and nothing else of an event', async () => {
    add('secret-id', '10:00', DAY, 'Plum tasting', 'Cellar 9');
    await start();
    await to('09:30');
    const event = createHash('sha256').update('secret-id').digest('hex');
    expect(saved().sent).toEqual([{ event, start: Date.parse(at('10:00')), on: DAY }]);
    expect(lstatSync(path()).mode & 0o777).toBe(0o600);
    const kept = [path(), join(dirname(path()), 'actions.jsonl')].map((one) =>
      readFileSync(one, 'utf8'),
    );
    expect(kept.join()).not.toMatch(/secret-id|Plum|Cellar|10:00/);
    await jump('09:00', '2026-12-30');
    expect(saved().sent).toHaveLength(1);
    await jump('09:00', '2026-12-31');
    expect(saved().sent).toEqual([]);
  });

  test('old entries are erased also while stopped, without a look (R68.3)', async () => {
    add('a', '10:00');
    await start();
    await to('09:30');
    await chat.asUser('stop');
    const looked = looks();
    await jump('09:00', '2026-12-31');
    expect(saved().sent).toEqual([]);
    expect(looks()).toBe(looked);
  });

  test('is excluded from version control', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const args = ['check-ignore', '--no-index', 'state/event-reminders.json'];
    expect(spawnSync('git', args, { cwd: root }).status).toBe(0);
  });

  test('is not made before there is something to save', async () => {
    await start();
    await to('09:10');
    expect(existsSync(path())).toBe(false);
  });
});

describe('cannot read (R65.4)', () => {
  beforeEach(async () => {
    await start();
    await tick();
    calendar.offline = true;
  });

  test('is said after 30 minutes, once a day, and counted', async () => {
    await to('09:29');
    expect(heard()).toEqual([]);
    await to('09:36');
    expect(heard()).toEqual([CANNOT]);
    await restart();
    await to('12:00');
    expect(heard()).toEqual([CANNOT]);
    expect(saved()).toMatchObject({ count: 1, unreadSaid: true });
    // A failed look is waited out for a minute, which a set clock does not shorten.
    clock.advance(MINUTE);
    await jump('09:00', '2026-12-29');
    await to('09:30', '2026-12-29');
    expect(heard()).toEqual([CANNOT, CANNOT]);
  });

  test('certainly not sent: tried again, still once', async () => {
    chat.fails = 'not_sent';
    await to('09:36');
    chat.fails = undefined;
    await to('10:00');
    expect(heard()).toEqual([CANNOT]);
  });

  test('not after a success in between', async () => {
    await to('09:20');
    calendar.offline = false;
    await to('09:26');
    calendar.offline = true;
    await to('09:54');
    expect(heard()).toEqual([]);
    await to('10:02');
    expect(heard()).toEqual([CANNOT]);
  });

  test.each([
    [
      'stop',
      async () => {
        await chat.asUser('stop');
        await chat.asUser('start');
      },
    ],
    ['a time in which Inky did not run', async () => clock.advance(20 * MINUTE)],
  ])('the 30 minutes begin anew after %s', async (_, pause) => {
    await to('09:20');
    clock.advance(1);
    await pause();
    await pass(29);
    expect(heard()).toEqual([]);
  });

  test('the fifth message says that it is the last', async () => {
    writeFileSync(
      path(),
      JSON.stringify({ version: 1, day: DAY, count: 4, unreadSaid: false, sent: [] }),
    );
    await to('09:40');
    expect(heard()).toEqual([expect.stringMatching(new RegExp(`^${CANNOT}\n${LAST}`))]);
    expect(saved().count).toBe(5);
    unlinkSync(path());
  });
});

describe('the outbox by itself', () => {
  async function looked(hasChat = true) {
    add('a', '10:00');
    clock.setWallClock(at('09:30'));
    const outbox = comingOutbox({
      clock,
      config: { settingsPath: layout(home).settings, policyPath: layout(home).policy },
      undoPath: join(layout(home).folders.state, 'undo.json'),
      hasChat: () => hasChat,
      startedAt: () => Date.parse(at('09:00')),
      say: () => {},
    } as never);
    const wanted = outbox.look!.wanted(clock.now(), zone);
    const operation = { run: (work: () => unknown) => work(), assertLive: () => {} };
    calendar.beforeRequest = () => {};
    const source = { reader: calendar, operation } as unknown as Source<never>;
    await outbox.look!.run(source, clock.now(), zone);
    return { wanted, message: outbox.due(clock.now(), zone)[0]! };
  }

  test('wants no look without a chat', async () => {
    expect((await looked(false)).wanted).toBe(false);
    expect((await looked()).wanted).toBe(true);
  });

  test.each([
    ['it is night', () => clock.setWallClock(at('06:59'))],
    ['the event has begun', () => clock.setWallClock(at('10:00'))],
    ['they are switched off', () => settings(null)],
    [
      'another message has gone meanwhile',
      () =>
        writeFileSync(
          path(),
          JSON.stringify({ version: 1, day: DAY, count: 4, unreadSaid: false, sent: [] }),
        ),
    ],
  ])('claims nothing once %s', async (_, change) => {
    const { message } = await looked();
    change();
    expect(message.claim()).toBe(false);
  });

  test('claims what is still to be sent, once', async () => {
    const { message } = await looked();
    expect(message.claim()).toBe(true);
    expect(message.claim()).toBe(false);
  });
});

test.each([
  [undefined, 'Done'],
  ['not_sent', 'Not sent'],
  ['unknown', 'Result unknown'],
] as const)('the page lists a message as "Event reminder": %s (R68.2)', async (fails, label) => {
  add('a', '10:00', DAY, 'Plum tasting');
  chat.fails = fails;
  await start();
  await to('09:30');
  const listed = recentActions(join(layout(home).folders.state, 'actions.jsonl'))(
    { ...block.page!, noun: 'your calendar', watched: 'send_event_reminder' },
    clock.now(),
    zone,
    new Set(),
  );
  expect(listed).toMatchObject({ value: { rows: [{ what: 'Event reminder', label }] } });
  expect(JSON.stringify(listed)).not.toContain('Plum');
});
