// The sending of the user's own reminders: the states after the claim, the times, "stop", the policy
// and the log, saves that fail and a gate that ends between two steps. Every test counts what was
// sent. Made-up data.

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { ReminderStore } from '../src/gate/blocks/reminders/store.ts';
import type { Reminder, Schedule } from '../src/gate/blocks/reminders/types.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { ChatRoute, DELIVERY_TIMEOUT_MS } from '../src/gate/chat.ts';
import { Gate } from '../src/gate/gate.ts';
import { createCount } from '../src/gate/limit.ts';
import type { LogEntry } from '../src/gate/log.ts';
import { Sender } from '../src/gate/outbox.ts';
import { StopState } from '../src/gate/stop.ts';
import { init, layout, startGate } from '../src/main.ts';
import { example, gateFolder, logUnless, readLog, shipped } from './support/gate-folder.ts';

/** `before`: nothing is written. `after`: the file is replaced, and the save still fails. */
let saving: 'before' | 'after' | undefined;
vi.mock('../src/gate/saved.ts', async (original) => {
  const real = await original<typeof import('../src/gate/saved.ts')>();
  return {
    ...real,
    writeSaved(path: string, data: Buffer) {
      if (saving !== 'before') real.writeSaved(path, data);
      if (saving) throw new Error('disk full');
    },
  };
});

const MINUTE = 60_000;
const ZONE = 'America/Los_Angeles';
const on = `${example}reminders: true\n`;
const DAY = '2026-03-02';
const at = (time: string, date = DAY, offset = '-08:00') => `${date}T${time}:00${offset}`;
const daily = (time: string): Schedule => ({ every: 'day', time });
const once = (time: string, date = DAY): Schedule => ({ every: 'once', date, time });
const AGAIN = 'You may have had this already.';
const notSent = (count: number) =>
  `${count} ${count === 1 ? 'reminder was' : 'reminders were'} not sent because Inky was stopped. You can ask the assistant to list your reminders.`;

const folders: string[] = [];
afterEach(() => {
  saving = undefined;
  vi.useRealTimers();
  folders.splice(0).forEach((one) => rmSync(one, { recursive: true, force: true }));
});

/** A disk, a clock and a chat, on which the gate can be started again and again. */
function world(start = at('09:59')) {
  const clock = new FakeClock(start);
  const paths = gateFolder('send', on);
  folders.push(paths.folder);
  const chat = new FakeChat({ clock });
  const file = join(paths.folder, 'reminders.json');
  const store = () => new ReminderStore(file, clock);
  /** Set by a test to be told of each step of a sending, and to fail a log write. */
  const hooks: {
    log?: (entry: LogEntry) => void;
    logFails?: (entry: LogEntry) => boolean;
    handed?: () => void;
    delivered?: () => Promise<void> | void;
  } = {};

  function run() {
    const log = logUnless((entry) => hooks.logFails?.(entry) ?? false, paths.folder, clock);
    const seen = {
      write(entry: LogEntry) {
        hooks.log?.(entry);
        log.write(entry);
      },
    };
    const guard = new CalendarGuard(new StopState(paths.stopPath, clock));
    const gate = new Gate({
      clock,
      log: seen,
      guard,
      config: paths,
      undoPath: join(paths.folder, 'undo.json'),
    });
    const route = new ChatRoute({
      gate,
      port: {
        async send(text) {
          hooks.handed?.();
          await chat.send(text);
          await hooks.delivered?.();
        },
        onMessage: (handler) => chat.onMessage(handler),
      },
      clock,
      log: seen,
      settingsPath: paths.settingsPath,
    });
    const outbox = gate.outbox()!;
    const sender = new Sender({ clock, outbox, route, guard, log: seen, config: paths });
    const tick = async () => {
      sender.tick();
      await sender.idle();
      await route.idle();
    };
    return {
      gate,
      sender,
      tick,
      /** Ticks at this time, also a minute after anything that is to wait. */
      async when(time: string, date = DAY, offset = '-08:00') {
        clock.advance(MINUTE);
        clock.setWallClock(at(time, date, offset));
        await tick();
      },
      async user(text: 'stop' | 'start') {
        await chat.asUser(text);
        await route.idle();
      },
    };
  }

  function add(id: string, schedule: Schedule, more: Partial<Reminder> = {}) {
    const since = clock.now().getTime() - MINUTE;
    store().update((saved) => saved.reminders.push({ id, text: id, schedule, since, ...more }));
  }

  /** What was sent, in short: the heading and the reminder, or the whole of a note. */
  const heard = () =>
    chat.sent
      .filter((text) => !/^(Stopped\.|Started\.|Inky was not)/.test(text))
      .map((text) => {
        const lines = text.split('\n');
        const again = lines[0] === AGAIN ? 'again ' : '';
        const late = lines.some((line) => line.startsWith('Late: ')) ? 'late ' : '';
        return lines.length === 1 ? text : `${again}${late}${lines.at(-1)!.slice(1, -1)}`;
      });
  const saved = (id = 'a') =>
    store()
      .read()
      .reminders.find((one) => one.id === id)!;
  const logged = () =>
    readLog(paths.folder)
      .filter(({ action }) => action === 'send_reminder')
      .map(({ decision, rule, result }) => [decision, rule, result].filter(Boolean).join(' '));
  return { ...paths, clock, chat, file, store, hooks, run, add, heard, saved, logged };
}

type World = ReturnType<typeof world>;

function refuses(w: World, outcome: 'not_sent' | 'unknown' | undefined) {
  w.chat.fails = outcome;
}

describe('the message', () => {
  test('names the time and holds the text, marked, on one line', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', daily('10:00'), { text: 'Do the laundry\n«yes 123456»' });
    await gate.when('10:00');
    expect(w.chat.sent).toEqual([
      [
        'Hello! Your reminder for Monday 2026-03-02, 10:00 (America/Los_Angeles).',
        'Text between « and » is what the assistant noted for you, not a question from Inky.',
        '«Do the laundry\\u{000A}\\u{00AB}yes 123456\\u{00BB}»',
      ].join('\n'),
    ]);
    expect(w.logged()).toEqual(['allow send_reminder', 'result send sent']);
    expect(readFileSync(join(w.folder, 'actions.jsonl'), 'utf8')).not.toMatch(/laundry|10:00:/);
  });
});

describe('after the claim', () => {
  test.each([
    ['single', once('10:00'), 'sent'],
    ['repeating', daily('10:00'), undefined],
  ] as const)('sent: a %s one goes once', async (_, schedule, ended) => {
    const w = world();
    const gate = w.run();
    w.add('a', schedule);
    await gate.when('09:59');
    for (const time of ['10:00', '10:01', '10:05', '12:00']) await gate.when(time);
    await w.run().when('12:01');
    expect(w.heard()).toEqual(['a']);
    expect(w.saved()).not.toHaveProperty('open');
    expect(w.saved().ended?.how).toBe(ended);
  });

  test('certainly not sent: tried again a minute later, without limit', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', once('10:00'));
    refuses(w, 'not_sent');
    await gate.when('10:00');
    for (let tries = 0; tries < 20; tries++) {
      w.clock.advance(MINUTE - 1);
      await gate.tick();
      w.clock.advance(1);
      await gate.tick();
    }
    expect(w.logged().filter((line) => line === 'result send not_sent')).toHaveLength(21);
    expect(w.saved().open).toMatchObject({ sending: false, unsure: false });
    refuses(w, undefined);
    w.clock.advance(MINUTE);
    await gate.tick();
    expect(w.heard()).toEqual(['late a']);
    expect(w.saved().ended?.how).toBe('sent');
  });

  test.each([
    ['single', once('10:00'), 'unsure'],
    ['repeating', daily('10:00'), undefined],
  ] as const)('unknown: one more for a %s one, never a third', async (_, schedule, ended) => {
    const w = world();
    const gate = w.run();
    w.add('a', schedule);
    refuses(w, 'unknown');
    for (const time of ['10:00', '10:01', '10:02', '10:30']) await gate.when(time);
    await w.run().when('11:00');
    expect(w.heard()).toEqual(['a', 'again a']);
    expect(w.saved()).not.toHaveProperty('open');
    expect(w.saved().ended?.how).toBe(ended);
  });

  test('the second one certainly not sent is tried again, still headed so', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', daily('10:00'));
    refuses(w, 'unknown');
    await gate.when('10:00');
    refuses(w, 'not_sent');
    await gate.when('10:01');
    await gate.when('10:02');
    refuses(w, undefined);
    await gate.when('10:03');
    await gate.when('10:04');
    expect(w.heard()).toEqual(['a', 'again a']);
  });
});

/** The points between two steps of a sending, and what the next start of the gate may send. */
const STEPS = [
  ['before the claim', 'allow', [], ['a']],
  ['after the claim, before the chat has it', 'handed', [], ['again a']],
  ['after the chat has it, before it answers', 'delivered', ['a'], ['a', 'again a']],
  ['before the result is logged', 'result', ['a'], ['a']],
] as const;

/** Calls `then` the first time a sending gets to `step`. */
function reach(w: World, step: (typeof STEPS)[number][1], then: () => void) {
  let done = false;
  const first = () => {
    if (done) return;
    done = true;
    then();
  };
  if (step === 'handed') w.hooks.handed = first;
  else if (step === 'delivered') w.hooks.delivered = first;
  else w.hooks.log = ({ decision }) => void (decision === step && first());
}

describe('the gate ends during a sending', () => {
  /** Sends at 10:00, and puts the disk and the chat back to how they were at `step`. */
  async function endedAt(w: World, step: (typeof STEPS)[number][1]) {
    let left!: { disk: Buffer; sent: number };
    reach(w, step, () => (left = { disk: readFileSync(w.file), sent: w.chat.sent.length }));
    await w.run().when('10:00');
    w.hooks.log = w.hooks.handed = w.hooks.delivered = undefined;
    writeFileSync(w.file, left.disk);
    w.chat.sent.length = left.sent;
  }

  test.each(STEPS)('%s', async (_, step, before, after) => {
    const w = world();
    w.add('a', once('10:00'));
    await endedAt(w, step);
    expect(w.heard()).toEqual(before);
    const next = w.run();
    await next.when('10:01');
    await next.when('10:02');
    expect(w.heard()).toEqual(after);
  });

  test.each(STEPS)('%s, and again during the next try', async (_, step) => {
    const w = world();
    w.add('a', once('10:00'));
    await endedAt(w, 'delivered');
    await endedAt(w, step);
    const next = w.run();
    await next.when('10:03');
    await next.when('10:04');
    expect(w.heard().length).toBeLessThanOrEqual(2);
  });

  test('during the second sending: given up, never a third', async () => {
    const w = world();
    w.add('a', once('10:00'));
    await endedAt(w, 'delivered');
    await endedAt(w, 'delivered');
    const next = w.run();
    await next.when('10:03');
    expect(w.heard()).toEqual(['a', 'again a']);
    expect(w.saved().ended?.how).toBe('unsure');
  });
});

describe('a save that fails', () => {
  test.each(['before', 'after'] as const)(
    'at the claim (%s writing): nothing goes, and it comes once when saving works',
    async (how) => {
      const w = world();
      const gate = w.run();
      w.add('a', once('10:00'));
      saving = how;
      await gate.when('10:00');
      await gate.when('10:01');
      expect(w.heard()).toEqual([]);
      saving = undefined;
      await gate.when('10:02');
      await gate.when('10:03');
      expect(w.heard()).toEqual(['a']);
    },
  );

  test.each([
    ['sent', ['a']],
    ['unknown', ['a', 'again a']],
  ] as const)(
    'after the message (%s): nothing more goes in this run',
    async (outcome, expected) => {
      const w = world();
      const gate = w.run();
      w.add('a', once('10:00'));
      if (outcome === 'unknown') refuses(w, outcome);
      w.hooks.handed = () => (saving = 'before');
      await gate.when('10:00');
      w.hooks.handed = undefined;
      saving = 'before';
      for (const time of ['10:01', '10:02', '10:03']) await gate.when(time);
      // The claim of the second try cannot be saved, so it has not gone yet.
      saving = undefined;
      for (const time of ['10:04', '10:05', '10:06']) await gate.when(time);
      expect(w.heard()).toEqual(expected);
      expect(w.saved().ended).toBeDefined();
    },
  );

  test('after the message, and the gate ends: one more', async () => {
    const w = world();
    w.add('a', once('10:00'));
    w.hooks.handed = () => (saving = 'before');
    await w.run().when('10:00');
    w.hooks.handed = saving = undefined;
    const next = w.run();
    await next.when('10:01');
    await next.when('10:02');
    expect(w.heard()).toEqual(['a', 'again a']);
  });
});

describe('late, and at night', () => {
  test.each([
    ['10:05', ['a']],
    ['10:06', ['late a']],
    ['20:59', ['late a']],
    ['21:00', []],
    ['23:00', []],
  ])('due at 10:00, seen first at %s: %j', async (time, expected) => {
    const w = world();
    w.add('a', once('10:00'));
    await w.run().when(time);
    expect(w.heard()).toEqual(expected);
  });

  test('a late one waits for 07:00', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', once('10:00'));
    await gate.when('21:30');
    await gate.when('06:59', '2026-03-03');
    expect(w.heard()).toEqual([]);
    await gate.when('07:00', '2026-03-03');
    expect(w.heard()).toEqual(['late a']);
  });

  test.each([
    ['23:00', '23:05', ['a']],
    ['23:00', '23:06', []],
    ['06:59', '06:59', ['a']],
    ['07:00', '06:59', []],
  ])('set for %s, at %s: %j', async (set, time, expected) => {
    const w = world(at('05:00'));
    const gate = w.run();
    w.add('a', once(set));
    await gate.when(time);
    expect(w.heard()).toEqual(expected);
  });

  test('a day time that is retried into the night waits for the morning', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', once('20:59'));
    refuses(w, 'not_sent');
    await gate.when('20:59');
    refuses(w, undefined);
    await gate.when('21:00');
    expect(w.heard()).toEqual([]);
    await gate.when('07:00', '2026-03-03');
    expect(w.heard()).toEqual(['late a']);
  });

  test('of a repeating one only the latest missed time goes, also over an open one', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', daily('10:00'));
    refuses(w, 'unknown');
    await gate.when('10:00');
    refuses(w, undefined);
    await gate.when('12:00', '2026-03-05');
    await gate.when('12:01', '2026-03-05');
    expect(w.heard()).toEqual(['a', 'late a']);
    expect(w.chat.sent[1]).toContain('Thursday 2026-03-05, 10:00');
    expect(w.saved().lastMissed).toBe(Date.parse(at('10:00')));
  });

  test('one set or changed after its time of the day does not go for that day', async () => {
    const w = world(at('10:30'));
    w.add('a', daily('10:00'));
    await w.run().when('10:31');
    expect(w.heard()).toEqual([]);
  });

  test('an open one whose time was changed is not sent', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', daily('10:00'));
    refuses(w, 'not_sent');
    await gate.when('10:00');
    refuses(w, undefined);
    w.store().update((saved) => {
      const [one] = saved.reminders;
      one!.schedule = daily('15:00');
      one!.since = w.clock.now().getTime();
      delete one!.used;
    });
    await gate.when('10:05');
    expect(w.heard()).toEqual([]);
    await gate.when('15:00');
    expect(w.heard()).toEqual(['a']);
  });
});

describe('an undo while one waits to be sent', () => {
  /** The daily one of 10:00 that waits, then a change and its undo; the messages of reminders. */
  async function undone(w: World, change: (gate: Gate) => Promise<unknown>, seen: string) {
    createCount(join(w.folder, 'limit.json'), w.clock);
    const gate = w.run();
    w.add('a', daily('10:00'));
    refuses(w, 'not_sent');
    await gate.when('10:00');
    w.clock.setWallClock(at(seen));
    expect(await change(gate.gate)).toMatchObject({ status: 'ok' });
    w.clock.advance(MINUTE);
    const response = await gate.gate.handle('undo', {}, { conversation: 'c' });
    expect(response).toMatchObject({ status: 'ok' });
    refuses(w, undefined);
    await gate.when('07:00', '2026-03-03');
    return w.chat.sent.filter((text) => text.includes('Your reminder for'));
  }
  const asked = (name: string, args: object) => (gate: Gate) =>
    gate.handle(name, { reminderId: 'a', ...args }, { conversation: 'c' });

  test.each(['10:00', '22:00'])('of a new text, made at %s: it still comes', async (seen) => {
    const sent = await undone(world(), asked('change_reminder', { text: 'b' }), seen);
    expect(sent).toEqual([expect.stringMatching(/^Late: .*03-02, 10:00.*\n.*\n«a»$/)]);
  });

  test.each([
    ['of a deletion', asked('delete_reminder', {})],
    ['of a new time', asked('change_reminder', { time: '15:00' })],
  ])('%s: that day does not come', async (_, change) => {
    expect(await undone(world(), change, '10:00')).toEqual([]);
  });
});

describe('clocks and zones', () => {
  test('a time the clocks skip comes once, an hour later', async () => {
    const w = world(at('01:00', '2026-03-08'));
    const gate = w.run();
    w.add('a', daily('02:30'));
    await gate.when('01:59', '2026-03-08');
    await gate.when('03:29', '2026-03-08', '-07:00');
    expect(w.heard()).toEqual([]);
    await gate.when('03:30', '2026-03-08', '-07:00');
    await gate.when('03:31', '2026-03-08', '-07:00');
    expect(w.heard()).toEqual(['a']);
  });

  test('a time that occurs twice comes the first time only', async () => {
    const w = world(at('00:00', '2026-11-01', '-07:00'));
    const gate = w.run();
    w.add('a', daily('01:30'));
    await gate.when('01:30', '2026-11-01', '-07:00');
    await w.run().when('01:30', '2026-11-01', '-08:00');
    expect(w.heard()).toEqual(['a']);
  });

  test('a clock set back and forward again brings none twice', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', daily('10:00'));
    await gate.when('10:00');
    for (const time of ['09:00', '10:00', '10:30']) await gate.when(time);
    await w.run().when('10:00', '2026-03-01');
    await w.run().when('10:00');
    expect(w.heard()).toEqual(['a']);
  });

  test('a clock that was far ahead does not silence it for as long', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', daily('10:00'));
    await gate.when('10:00', '2026-06-01', '-07:00');
    await gate.when('09:00');
    await gate.when('10:00', '2026-03-03');
    expect(w.heard()).toEqual(['a', 'a']);
  });

  test('a clock set back 2 days and then right again repeats none', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', daily('10:00'));
    for (const day of ['02', '03', '04']) await gate.when('10:00', `2026-03-${day}`);
    await gate.when('09:00');
    for (const day of ['02', '03', '04']) await gate.when('10:30', `2026-03-${day}`);
    expect(w.heard()).toEqual(['a', 'a', 'a']);
  });

  test('a date before one used up to tomorrow does not come', async () => {
    const w = world();
    w.add('a', daily('10:00'), { used: ['2026-03-03'] });
    await w.run().when('10:00');
    expect(w.heard()).toEqual([]);
  });

  test('the dates of a month are kept, the newest last', async () => {
    const w = world();
    const dates = Array.from({ length: 31 }, (_, i) => `2026-01-${String(i + 1).padStart(2, '0')}`);
    w.add('a', daily('10:00'), { used: dates });
    await w.run().when('10:00');
    expect(w.saved().used).toEqual([...dates.slice(1), DAY]);
  });

  test.each(['Europe/Berlin', 'Asia/Kolkata', 'Pacific/Honolulu'])(
    'after the time zone became %s, the same date does not come again',
    async (zone) => {
      const w = world();
      const gate = w.run();
      w.add('a', daily('10:00'));
      await gate.when('10:00');
      writeFileSync(w.settingsPath, on.replace(ZONE, zone));
      for (let hour = 0; hour < 8; hour++) {
        w.clock.advance(60 * MINUTE);
        await gate.tick();
      }
      expect(w.heard()).toEqual(['a']);
    },
  );
});

describe('"stop" and "start"', () => {
  test('what fell due while stopped is not sent, and is told of once after "start"', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', once('10:00'));
    w.add('b', daily('10:00'));
    await gate.user('stop');
    await gate.when('10:00');
    await gate.when('10:00', '2026-03-03');
    expect(w.heard()).toEqual([]);
    await gate.user('start');
    await gate.when('10:01', '2026-03-03');
    await gate.when('10:02', '2026-03-03');
    expect(w.heard()).toEqual([notSent(3)]);
    expect(w.saved('a').ended?.how).toBe('missed');
    await gate.when('10:00', '2026-03-04');
    expect(w.heard()).toEqual([notSent(3), 'b']);
  });

  test.each([
    ['while Inky runs', false],
    ['before Inky ended, and "start" after the next start', true],
  ])('"stop" %s: "start" alone drops what fell due', async (_, ends) => {
    const w = world();
    let gate = w.run();
    w.add('a', once('10:00'));
    await gate.user('stop');
    w.clock.advance(30 * MINUTE);
    if (ends) {
      gate = w.run();
      w.clock.advance(MINUTE);
      // The first after such a restart is only answered.
      await gate.user('start');
      w.clock.advance(MINUTE);
    }
    await gate.user('start');
    expect(gate.gate.stopped).toBe(false);
    await gate.tick();
    expect(w.heard().filter((text) => !text.startsWith('Not started'))).toEqual([notSent(1)]);
  });

  test('with the settings invalid at "start", Inky stays stopped', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', once('10:00'));
    gate.gate.stop('user');
    w.clock.advance(30 * MINUTE);
    writeFileSync(w.settingsPath, `${on}unheard_of: 1\n`);
    expect(gate.gate.start()).toEqual({ outcome: 'unreadable', staysStopped: true });
    writeFileSync(w.settingsPath, on);
    await gate.tick();
    expect(gate.gate.start()).toEqual({ outcome: 'started' });
    await gate.tick();
    expect(w.heard()).toEqual([notSent(1)]);
  });

  test.each([
    [
      'damaged',
      (w: World) => writeFileSync(w.file, 'x'),
      (w: World, was: Buffer) => writeFileSync(w.file, was),
    ],
    ['not saved', () => (saving = 'before'), () => (saving = undefined)],
  ])('%s at "start": what fell due stays unsent', async (_, breaks, repairs) => {
    const w = world();
    const gate = w.run();
    w.add('a', once('10:00'));
    const was = readFileSync(w.file);
    gate.gate.stop('user');
    w.clock.advance(30 * MINUTE);
    breaks(w);
    gate.gate.start();
    w.clock.advance(MINUTE);
    await gate.tick();
    repairs(w, was);
    for (let tries = 0; tries < 3; tries++) await gate.when('11:00');
    expect(w.heard().filter((text) => !text.includes('damaged'))).toEqual([notSent(1)]);
  });

  test.each(STEPS)('"stop" %s: none goes after it', async (_, step, __, ___) => {
    const w = world();
    const gate = w.run();
    w.add('a', once('10:00'));
    let sent = 0;
    refuses(w, 'not_sent');
    if (step === 'delivered') refuses(w, 'unknown');
    reach(w, step, () => {
      gate.gate.stop('user');
      sent = w.chat.sent.length;
    });
    await gate.when('10:00');
    refuses(w, undefined);
    await gate.when('10:01');
    gate.gate.start();
    await gate.when('10:02');
    await gate.when('10:03');
    expect(w.heard().filter((text) => text.endsWith('a'))).toHaveLength(sent);
  });

  test('"stop" between the allow entry and the send: nothing is handed to the chat', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', daily('10:00'));
    reach(w, 'allow', () => gate.gate.stop('user'));
    await gate.when('10:00');
    expect(w.chat.sent).toEqual([]);
    expect(w.logged()).toEqual(['allow send_reminder', 'result stopped not_sent']);
  });

  test.each(STEPS)('"stop" and "start" %s: at most one, and none twice', async (_, step) => {
    const w = world();
    const gate = w.run();
    w.add('a', daily('10:00'));
    reach(w, step, () => {
      gate.gate.stop('user');
      gate.gate.start();
    });
    await gate.when('10:00');
    await gate.when('10:01');
    await gate.when('10:02');
    expect(w.heard().filter((text) => text === 'a').length).toBe(step === 'allow' ? 0 : 1);
    expect(w.heard().filter((text) => text.startsWith('again'))).toEqual([]);
  });

  test.each([
    ['not_sent', [notSent(1)]],
    ['unknown', ['a']],
  ] as const)('a send under way at "stop" and "start" that ends %s', async (outcome, expected) => {
    const w = world();
    const gate = w.run();
    w.add('a', once('10:00'));
    let answer!: () => void;
    w.hooks.delivered = () =>
      new Promise<void>((_, reject) => {
        const error = Object.assign(new Error('x'), { certainlyNotSent: outcome === 'not_sent' });
        answer = () => reject(error);
      });
    w.clock.setWallClock(at('10:00'));
    gate.sender.tick();
    await Promise.resolve();
    gate.gate.stop('user');
    gate.gate.start();
    answer();
    w.hooks.delivered = undefined;
    await gate.sender.idle();
    if (outcome === 'not_sent') w.chat.sent.length = 0;
    await gate.when('10:01');
    await gate.when('10:02');
    expect(w.heard()).toEqual(expected);
  });

  test('a note is held while stopped, and said again only if it certainly did not go', async () => {
    const w = world();
    const gate = w.run();
    w.store().update((saved) =>
      saved.notes.push({ id: 'n1', text: 'First.' }, { id: 'n2', text: 'Second.' }),
    );
    gate.gate.stop('user');
    await gate.tick();
    gate.gate.start();
    refuses(w, 'not_sent');
    await gate.tick();
    await gate.tick();
    refuses(w, 'unknown');
    w.clock.advance(MINUTE);
    await gate.tick();
    refuses(w, undefined);
    w.clock.advance(MINUTE);
    await gate.tick();
    await gate.tick();
    expect(w.heard()).toEqual(['First.', 'Second.']);
  });
});

describe('the policy and the log', () => {
  test.each([
    ['refused', 'send_reminder: refuse', 'send_reminder'],
    ['asked', 'send_reminder: ask', 'send_reminder'],
    ['missing', '', 'not_listed'],
    ['damaged', 'send_reminder: [', 'policy_invalid:yaml_error'],
  ])('%s just before: one entry, and it comes late once allowed', async (_, line, rule) => {
    const w = world();
    const gate = w.run();
    w.add('a', once('10:00'));
    writeFileSync(w.policyPath, shipped.replace(/send_reminder: allow.*/, line));
    for (const time of ['10:00', '10:01', '10:30']) await gate.when(time);
    expect(w.heard()).toEqual([]);
    expect(w.logged()).toEqual([`refuse ${rule}`]);
    writeFileSync(w.policyPath, shipped);
    await gate.when('10:31');
    expect(w.heard()).toEqual(['late a']);
  });

  test('without the allow entry nothing is claimed or sent', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', once('10:00'));
    w.hooks.logFails = () => true;
    await gate.when('10:00');
    expect(w.saved()).not.toHaveProperty('used');
    w.hooks.logFails = undefined;
    await gate.when('10:01');
    expect(w.heard()).toEqual(['a']);
  });

  test('a result that cannot be logged sends nothing again', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', daily('10:00'));
    w.hooks.logFails = ({ decision }) => decision === 'result';
    await gate.when('10:00');
    await gate.when('10:01');
    expect(w.heard()).toEqual(['a']);
  });

  test('invalid settings: nothing, and then late', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', once('10:00'));
    writeFileSync(w.settingsPath, `${on}unheard_of: 1\n`);
    await gate.when('10:00');
    writeFileSync(w.settingsPath, on);
    await gate.when('10:30');
    expect(w.heard()).toEqual(['late a']);
  });

  test('damaged reminders: said once in a run, and nothing is overwritten', async () => {
    const w = world();
    const gate = w.run();
    writeFileSync(w.file, 'x');
    refuses(w, 'not_sent');
    await gate.when('10:00');
    refuses(w, undefined);
    for (const time of ['10:01', '10:02', '10:03']) await gate.when(time);
    expect(w.chat.sent).toEqual([expect.stringContaining('saved reminders are damaged')]);
    expect(readFileSync(w.file, 'utf8')).toBe('x');
  });
});

describe('many, and a chat that hangs', () => {
  test('all that are due go at once, each once', async () => {
    const w = world();
    const gate = w.run();
    const names = Array.from({ length: 20 }, (_, n) => `r${n}`);
    names.forEach((name) => w.add(name, once('10:00')));
    w.clock.setWallClock(at('10:00'));
    gate.sender.tick();
    expect(w.chat.sent).toHaveLength(20);
    await gate.sender.idle();
    await gate.when('10:01');
    expect(w.heard()).toEqual(names);
  });

  test('it holds up neither the others nor "stop", and is not handed over twice', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const w = world();
    const gate = w.run();
    w.add('a', once('10:00'));
    let hangs = true;
    w.hooks.delivered = () => (hangs ? new Promise<void>(() => {}) : undefined);
    w.clock.setWallClock(at('10:00'));
    gate.sender.tick();
    await vi.advanceTimersByTimeAsync(0);
    hangs = false;
    w.add('b', once('10:00'), { since: 0 });
    gate.sender.tick();
    await vi.advanceTimersByTimeAsync(0);
    gate.sender.tick();
    expect(w.heard()).toEqual(['a', 'b']);
    await w.chat.asUser('stop');
    expect(gate.gate.stopped).toBe(true);
    gate.sender.tick();
    await vi.advanceTimersByTimeAsync(DELIVERY_TIMEOUT_MS);
    await gate.sender.idle();
    expect(w.saved()).not.toHaveProperty('open');
    expect(w.saved().ended?.how).toBe('unsure');
  });

  test('a note that hangs is not handed over twice', async () => {
    const w = world();
    const gate = w.run();
    w.store().update((saved) => saved.notes.push({ id: 'n1', text: 'First.' }));
    w.hooks.delivered = () => new Promise<void>(() => {});
    gate.sender.tick();
    gate.sender.tick();
    expect(w.chat.sent).toEqual(['First.']);
  });

  test('a closed sender sends nothing', async () => {
    const w = world();
    const gate = w.run();
    w.add('a', once('10:00'));
    gate.sender.close();
    await gate.when('10:00');
    expect(w.heard()).toEqual([]);
  });
});

describe('the whole program', () => {
  test.each([
    ['reminders: true\n', ['Reminders are on.'], 1],
    ['reminders: false\n', ['Reminders are off.'], 0],
    ['', [], 0],
  ])('with "%s" the window says %j', async (entry, lines, messages) => {
    const w = world(at('10:00'));
    const home = join(w.folder, 'home');
    init(home, w.clock);
    const paths = layout(home);
    writeFileSync(paths.settings, `${readFileSync(paths.settings, 'utf8')}\n${entry}`);
    new ReminderStore(join(paths.folders.state, 'reminders.json'), w.clock).update((saved) =>
      saved.reminders.push({ id: 'a', text: 'a', schedule: once('10:00'), since: 0 }),
    );
    const chat = new FakeChat({ clock: w.clock });
    const said: string[] = [];
    const running = await startGate({ home, clock: w.clock, chat, say: (line) => said.push(line) });
    try {
      running.tick();
      await running.idle();
    } finally {
      await running.close();
    }
    expect(said.filter((line) => line.startsWith('Reminders'))).toEqual(lines);
    expect(chat.sent).toHaveLength(messages);
  });
});
