// Where own reminders are kept and when each is next due (R51.2, R52.1, R54.2, R56.1, R56.4).
// Every text is made up.

import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import { ReminderStore } from '../src/gate/blocks/reminders/store.ts';
import {
  isNight,
  latestUpTo,
  nextAfter,
  repeatInWords,
  whenInWords,
} from '../src/gate/blocks/reminders/times.ts';
import type { Reminder, Saved, Schedule } from '../src/gate/blocks/reminders/types.ts';

/** The step of a save that fails. */
const disk = vi.hoisted(() => ({ fails: undefined as 'rename' | 'folder sync' | undefined }));
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      if (disk.fails === 'rename') throw new Error('disk full');
      real.renameSync(from, to);
    },
    fsyncSync: (fd: number) => {
      if (disk.fails === 'folder sync' && real.fstatSync(fd).isDirectory()) {
        throw new Error('input/output error');
      }
      real.fsyncSync(fd);
    },
  };
});

const LA = 'America/Los_Angeles';
const ms = (instant: string) => Date.parse(instant);
const DAY = 24 * 60 * 60_000;

/** The next `count` occurrences after `from`, as "date | when it comes". */
function coming(schedule: Schedule, from: string, count: number, zone = LA): string[] {
  const found: string[] = [];
  let after = ms(from);
  while (found.length < count) {
    const next = nextAfter(schedule, after, zone);
    if (!next) break;
    found.push(`${next.date} | ${whenInWords(next.at, zone)}`);
    after = next.at;
  }
  return found;
}

describe('the next time', () => {
  test('once, only until it has come', () => {
    const once: Schedule = { every: 'once', date: '2027-01-03', time: '10:00' };
    const at = ms('2027-01-03T10:00:00-08:00');
    expect(nextAfter(once, at - 1, LA)).toEqual({ at, date: '2027-01-03' });
    expect(nextAfter(once, at, LA)).toBeUndefined();
    expect(latestUpTo(once, at, LA)).toEqual({ at, date: '2027-01-03' });
    expect(latestUpTo(once, at - 1, LA)).toBeUndefined();
  });

  test('every day, over the end of a year', () => {
    expect(coming({ every: 'day', time: '10:00' }, '2026-12-31T09:00:00-08:00', 2)).toEqual([
      '2026-12-31 | Thursday 2026-12-31, 10:00',
      '2027-01-01 | Friday 2027-01-01, 10:00',
    ]);
  });

  test('every week on the chosen days', () => {
    const weekly: Schedule = { every: 'week', days: ['sun', 'wed'], time: '10:00' };
    expect(coming(weekly, '2026-12-30T10:00:00-08:00', 3)).toEqual([
      '2027-01-03 | Sunday 2027-01-03, 10:00',
      '2027-01-06 | Wednesday 2027-01-06, 10:00',
      '2027-01-10 | Sunday 2027-01-10, 10:00',
    ]);
    expect(latestUpTo(weekly, ms('2027-01-06T09:59:00-08:00'), LA)?.date).toBe('2027-01-03');
  });

  test.each<[number, string, string[]]>([
    [31, '2027-01-01', ['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31']],
    [30, '2027-01-31', ['2027-02-28', '2027-03-30', '2027-04-30']],
    [29, '2027-02-01', ['2027-02-28', '2027-03-29']],
    [29, '2028-02-01', ['2028-02-29', '2028-03-29']],
    [31, '2028-02-01', ['2028-02-29', '2028-03-31']],
    [1, '2026-12-02', ['2027-01-01', '2027-02-01']],
  ])('every month on day %i from %s', (day, from, dates) => {
    const found = coming({ every: 'month', day, time: '10:00' }, `${from}T00:00:00Z`, dates.length);
    expect(found.map((one) => one.slice(0, 10))).toEqual(dates);
  });

  test('the latest of a month, across a short one', () => {
    const monthly: Schedule = { every: 'month', day: 31, time: '10:00' };
    expect(latestUpTo(monthly, ms('2027-03-31T09:59:00-07:00'), LA)?.date).toBe('2027-02-28');
    expect(latestUpTo(monthly, ms('2027-02-28T09:59:00-08:00'), LA)?.date).toBe('2027-01-31');
  });

  test('the clock time stays when the clocks change', () => {
    const daily: Schedule = { every: 'day', time: '10:00' };
    for (const [from, hours] of [
      ['2027-03-13T11:00:00-08:00', 23],
      ['2027-11-06T11:00:00-07:00', 25],
    ] as const) {
      const before = latestUpTo(daily, ms(from), LA)!;
      const after = nextAfter(daily, ms(from), LA)!;
      expect(after.at - before.at).toBe(hours * 60 * 60_000);
      expect(whenInWords(after.at, LA)).toContain(', 10:00');
    }
  });

  test('a time the clocks skip comes an hour later, once', () => {
    expect(coming({ every: 'day', time: '02:30' }, '2027-03-13T03:00:00-08:00', 2)).toEqual([
      '2027-03-14 | Sunday 2027-03-14, 03:30',
      '2027-03-15 | Monday 2027-03-15, 02:30',
    ]);
  });

  test('a time that occurs twice comes the first time only', () => {
    const daily: Schedule = { every: 'day', time: '01:30' };
    const first = ms('2027-11-07T01:30:00-07:00');
    expect(nextAfter(daily, first - 1, LA)).toEqual({ at: first, date: '2027-11-07' });
    expect(nextAfter(daily, first, LA)?.date).toBe('2027-11-08');
    expect(latestUpTo(daily, ms('2027-11-07T01:30:00-08:00'), LA)?.at).toBe(first);
  });

  test('"once" can mean the second time', () => {
    const once: Schedule = {
      every: 'once',
      date: '2027-11-07',
      time: '01:30',
      shiftMs: 60 * 60_000,
    };
    const second = ms('2027-11-07T01:30:00-08:00');
    expect(nextAfter(once, second - 1, LA)?.at).toBe(second);
    expect(latestUpTo(once, second - 1, LA)).toBeUndefined();
  });

  test('a skipped time that comes on the next date keeps the date of its schedule', () => {
    // In Nuuk the clocks go from 23:00 on 2027-03-27 to midnight.
    const zone = 'America/Nuuk';
    const daily: Schedule = { every: 'day', time: '23:30' };
    const at = ms('2027-03-28T00:30:00-01:00');
    expect(nextAfter(daily, at - 1, zone)).toEqual({ at, date: '2027-03-27' });
    expect(latestUpTo(daily, at, zone)).toEqual({ at, date: '2027-03-27' });
  });

  test('another time zone keeps the clock time, and the date that names it', () => {
    const daily: Schedule = { every: 'day', time: '10:00' };
    const now = ms('2027-01-05T12:00:00Z');
    expect(nextAfter(daily, now, LA)).toEqual({
      at: ms('2027-01-05T10:00:00-08:00'),
      date: '2027-01-05',
    });
    expect(latestUpTo(daily, now, 'Asia/Tokyo')).toEqual({
      at: ms('2027-01-05T10:00:00+09:00'),
      date: '2027-01-05',
    });
  });
});

describe('words for a time', () => {
  test.each<[string, boolean]>([
    ['20:59', false],
    ['21:00', true],
    ['00:00', true],
    ['06:59', true],
    ['07:00', false],
  ])('%s is night: %s', (time, night) => {
    expect(isNight(time)).toBe(night);
  });

  test.each<[Schedule, string]>([
    [{ every: 'once', date: '2027-01-03', time: '10:00' }, 'once'],
    [{ every: 'day', time: '10:00' }, 'every day'],
    [{ every: 'week', days: ['sun'], time: '10:00' }, 'every Sunday'],
    [{ every: 'week', days: ['sun', 'mon'], time: '10:00' }, 'every Monday and Sunday'],
    [
      { every: 'week', days: ['fri', 'mon', 'wed', 'mon'], time: '10:00' },
      'every Monday, Wednesday and Friday',
    ],
    [{ every: 'month', day: 31, time: '10:00' }, 'every month on day 31'],
  ])('%j is "%s"', (schedule, words) => {
    expect(repeatInWords(schedule)).toBe(words);
  });

  test('the weekday, date and time of the zone', () => {
    expect(whenInWords(ms('2027-01-01T00:05:00+09:00'), 'Asia/Tokyo')).toBe(
      'Friday 2027-01-01, 00:05',
    );
  });
});

let folder: string;
let path: string;
let clock: FakeClock;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'inky-reminders-'));
  path = join(folder, 'reminders.json');
  clock = new FakeClock();
});
afterEach(() => {
  disk.fails = undefined;
  rmSync(folder, { recursive: true, force: true });
});

const EMPTY: Saved = { version: 1, reminders: [], changes: [], untold: 0, notes: [] };
const laundry = (more: Partial<Reminder> = {}): Reminder => ({
  id: 'r1',
  text: 'Do the laundry',
  schedule: { every: 'week', days: ['sun'], time: '10:00' },
  since: clock.now().getTime(),
  ...more,
});
const add =
  (reminder = laundry()) =>
  (saved: Saved) =>
    void saved.reminders.push(reminder);
const store = () => new ReminderStore(path, clock);
const onDisk = () => JSON.parse(readFileSync(path, 'utf8')) as Saved;

describe('the file', () => {
  test('a missing one holds nothing, and is not made by reading', () => {
    expect(store().read()).toEqual(EMPTY);
    expect(store().last()).toEqual(EMPTY);
    expect(existsSync(path)).toBe(false);
  });

  test('a save is for the owner alone, and is there after a restart', () => {
    const full: Saved = {
      version: 1,
      reminders: [
        laundry({
          used: ['2027-01-03'],
          open: { at: 1, actionId: 'a', sending: true, unsure: false },
          lastMissed: 2,
        }),
        laundry({ id: 'r2', schedule: { every: 'once', date: '2027-01-03', time: '10:00' } }),
      ],
      changes: [
        {
          actionId: 'a',
          at: clock.now().getTime(),
          reminderId: 'r1',
          after: { text: 'Do the laundry', schedule: { every: 'day', time: '10:00' } },
          undone: true,
        },
      ],
      untold: 1,
      notes: [{ id: 'n', text: 'Reminder set.' }],
    };
    store().update((saved) => void Object.assign(saved, full), true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(folder)).toEqual(['reminders.json']);
    expect(store().read()).toEqual(full);
  });

  test('gives what the edit returns', () => {
    expect(store().update(() => 'done')).toBe('done');
  });

  test('a change of the bytes by another is seen', () => {
    const made = store();
    made.update(add());
    writeFileSync(path, JSON.stringify(EMPTY));
    expect(made.read()).toEqual(EMPTY);
  });

  test('what a caller does with what it got changes nothing', () => {
    const made = store();
    made.update(add());
    made.read().reminders.length = 0;
    (made.last() as Saved).reminders[0]!.text = 'other';
    expect(made.last()).toEqual(onDisk());
  });

  test('an edit that throws saves nothing', () => {
    const made = store();
    made.update(add());
    expect(() =>
      made.update((saved) => {
        saved.reminders.length = 0;
        throw new Error('no');
      }),
    ).toThrow('no');
    expect(made.read()).toEqual(onDisk());
    expect(onDisk().reminders).toHaveLength(1);
  });

  test('an edit that would leave the file damaged is not saved', () => {
    const made = store();
    made.update(add());
    expect(() => made.update(add(laundry({ since: Number.NaN })))).toThrow();
    expect(made.read()).toEqual(onDisk());
    expect(onDisk().reminders).toHaveLength(1);
  });

  test.each(['rename', 'folder sync'] as const)(
    'a save that fails at the %s throws, and memory holds what the file holds',
    (step) => {
      const made = store();
      made.update(add());
      disk.fails = step;
      expect(() => made.update(add(laundry({ id: 'r2' })))).toThrow();
      expect(made.last()).toEqual(onDisk());
      expect(onDisk().reminders).toHaveLength(step === 'rename' ? 1 : 2);
      expect(readdirSync(folder)).toEqual(['reminders.json']);
    },
  );

  test('without a path nothing is saved', () => {
    const made = new ReminderStore(undefined, clock);
    expect(made.read()).toEqual(EMPTY);
    expect(() => made.update(add())).toThrow();
    expect(made.last()).toEqual(EMPTY);
  });

  const valid = () => JSON.stringify({ ...EMPTY, reminders: [laundry()] });
  const wrong = (schedule: object) =>
    JSON.stringify({ ...EMPTY, reminders: [{ ...laundry(), schedule }] });

  test.each<[string, () => void]>([
    ['empty', () => writeFileSync(path, '')],
    ['half written', () => writeFileSync(path, valid().slice(0, 40))],
    ['of another version', () => writeFileSync(path, valid().replace(':1,', ':2,'))],
    ['with an unknown field', () => writeFileSync(path, valid().replace('{', '{"more":1,'))],
    [
      'with an impossible date',
      () => writeFileSync(path, wrong({ every: 'once', date: '2027-02-30', time: '10:00' })),
    ],
    ['with an impossible time', () => writeFileSync(path, wrong({ every: 'day', time: '24:00' }))],
    [
      'with no weekday',
      () => writeFileSync(path, wrong({ every: 'week', days: [], time: '10:00' })),
    ],
    ['a folder', () => mkdirSync(path)],
    [
      'a link to a good file',
      () => {
        writeFileSync(join(folder, 'other'), valid());
        symlinkSync(join(folder, 'other'), path);
      },
    ],
    ['a link to nothing', () => symlinkSync(join(folder, 'nothing'), path)],
    [
      'a link into the repository',
      () => symlinkSync(fileURLToPath(new URL('../package.json', import.meta.url)), path),
    ],
    ['over 4 MiB', () => writeFileSync(path, valid().padEnd(4 * 1024 * 1024 + 1))],
  ])('%s: damaged, and left as it is', (_, damage) => {
    damage();
    const found = () => {
      const stats = lstatSync(path);
      return [stats.ino, stats.size, stats.mtimeMs];
    };
    const before = found();
    const made = store();
    expect(made.last()).toBe('damaged');
    expect(() => made.read()).toThrow();
    expect(() => made.update(add())).toThrow();
    expect(found()).toEqual(before);
    expect(readdirSync(folder)).toContain('reminders.json');
  });

  test('a pipe, even one that gives a good file: damaged', () => {
    expect(spawnSync('mkfifo', [path]).status).toBe(0);
    const writer = openSync(path, 'r+');
    try {
      writeSync(writer, valid());
      const made = store();
      expect(() => made.read()).toThrow();
      expect(made.last()).toBe('damaged');
    } finally {
      closeSync(writer);
    }
  });

  test('an error holds nothing of the file', () => {
    writeFileSync(path, '{"text":"a made-up secret');
    let thrown: Error | undefined;
    try {
      store().read();
    } catch (error) {
      thrown = error as Error;
    }
    expect([thrown?.message, thrown?.cause]).toEqual(['', undefined]);
  });

  test('4 MiB is still read, and a repaired file is used again', () => {
    writeFileSync(path, valid().padEnd(4 * 1024 * 1024));
    const made = store();
    expect(made.read().reminders).toHaveLength(1);
    writeFileSync(path, 'x');
    expect(() => made.read()).toThrow();
    writeFileSync(path, valid());
    expect(made.read().reminders).toHaveLength(1);
    expect(made.last()).not.toBe('damaged');
  });

  test('what grows it stops at 2 MiB, a mark does not', () => {
    const made = store();
    made.update(add());
    const big = add(laundry({ id: 'r2', text: 'x'.repeat(2 * 1024 * 1024) }));
    expect(() => made.update(big, true)).toThrow();
    expect(made.read().reminders).toHaveLength(1);
    made.update(big);
    expect(made.read().reminders).toHaveLength(2);
    // Over 4 MiB it would not be read again.
    expect(() => made.update(big)).toThrow();
    expect(made.read().reminders).toHaveLength(2);
  });
});

describe('what is old is erased', () => {
  function seeded(): ReminderStore {
    const at = clock.now().getTime();
    const made = store();
    made.update((saved) => {
      saved.reminders.push(laundry(), laundry({ id: 'sent', ended: { at, how: 'sent' } }));
      saved.changes.push({ actionId: 'a', at, reminderId: 'r1' });
    });
    return made;
  }
  const ids = ({ reminders, changes }: Saved) => [
    ...reminders.map((one) => one.id),
    ...changes.map((one) => one.actionId),
  ];

  test('a change after 24 hours, an ended reminder after 7 days, by reading', () => {
    const made = seeded();
    clock.advance(DAY - 1);
    expect(ids(made.read())).toEqual(['r1', 'sent', 'a']);
    clock.advance(1);
    expect(ids(made.read())).toEqual(['r1', 'sent']);
    expect(ids(onDisk())).toEqual(['r1', 'sent']);
    clock.advance(6 * DAY);
    expect(ids(made.read())).toEqual(['r1']);
    expect(ids(onDisk())).toEqual(['r1']);
  });

  test('and by saving', () => {
    const made = seeded();
    clock.advance(7 * DAY);
    made.update(() => {});
    expect(ids(onDisk())).toEqual(['r1']);
  });

  test('if it cannot be saved, memory keeps what the file keeps', () => {
    const made = seeded();
    clock.advance(7 * DAY);
    disk.fails = 'rename';
    expect(ids(made.read())).toEqual(['r1', 'sent', 'a']);
    expect(made.last()).toEqual(onDisk());
  });
});

test('version control ignores the file (R56.1)', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  for (const file of ['reminders.json', 'state/reminders.json']) {
    const run = spawnSync(
      'git',
      ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '--no-index', '-v', file],
      { cwd: root, encoding: 'utf8' },
    );
    expect(run.stdout).toMatch(/^\.gitignore:/);
  }
});
