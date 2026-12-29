import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  appendFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import {
  ActionLog,
  assertRuntimeLocation,
  LogError,
  RuntimeLocationError,
  type LogDecision,
  type LogEntry,
} from '../src/gate/log.ts';

// Permissions do not stop root, so disk failures are injected.
const fault = vi.hoisted(() => ({
  fsync: false,
  /** How many times the log forced a file to disk. */
  synced: 0,
  shortWrite: false,
  noNewline: false,
  truncate: false,
  close: false,
  /** Runs between the log's location check and its opening of the file. */
  beforeOpen: undefined as (() => void) | undefined,
  openFlags: [] as number[],
  /** A second spelling of a folder, as on a disk that ignores letter case. */
  alias: undefined as { from: string; to: string } | undefined,
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const failure = () => Object.assign(new Error('no space left'), { code: 'ENOSPC' });
  return {
    ...fs,
    fsyncSync: (fd: number) => {
      if (fault.fsync) throw failure();
      fault.synced++;
      fs.fsyncSync(fd);
    },
    writeSync: (fd: number, bytes: Buffer, offset: number) => {
      if (fault.noNewline) {
        if (offset >= bytes.length - 1) throw failure();
        return fs.writeSync(fd, bytes, offset, bytes.length - 1 - offset);
      }
      if (!fault.shortWrite) return fs.writeSync(fd, bytes, offset);
      if (offset > 0) throw failure();
      return fs.writeSync(fd, bytes, offset, 10);
    },
    ftruncateSync: (fd: number, size: number) => {
      if (fault.truncate) throw failure();
      fs.ftruncateSync(fd, size);
    },
    closeSync: (fd: number) => {
      fs.closeSync(fd);
      if (fault.close) throw failure();
    },
    openSync: (file: string, flags: number, mode: number) => {
      fault.openFlags.push(flags);
      fault.beforeOpen?.();
      return fs.openSync(file, flags, mode);
    },
    statSync: (file: string, options: import('node:fs').StatSyncOptions) => {
      const { from, to } = fault.alias ?? {};
      const real = from && file.startsWith(from) ? `${to}${file.slice(from.length)}` : file;
      return fs.statSync(real, options);
    },
  };
});

const repository = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

let folder: string;
let path: string;
let clock: FakeClock;
let log: ActionLog;

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-log-')));
  path = join(folder, 'actions.jsonl');
  clock = new FakeClock('2026-03-02T10:00:00-08:00');
  log = new ActionLog(path, clock);
});

afterEach(() => {
  fault.fsync = false;
  fault.synced = 0;
  fault.shortWrite = false;
  fault.noNewline = false;
  fault.truncate = false;
  fault.close = false;
  fault.beforeOpen = undefined;
  fault.openFlags = [];
  fault.alias = undefined;
  rmSync(folder, { recursive: true, force: true });
});

const entry: LogEntry = {
  action: 'create_event',
  decision: 'allow',
  rule: 'create_event.solo',
  actionId: 'act-1',
};
const lines = () => readFileSync(path, 'utf8').split('\n').slice(0, -1);
const entries = () => lines().map((line) => JSON.parse(line));

describe('entries (R6.1, R6.2)', () => {
  test('records every kind, with the time, in order', () => {
    const kinds: LogDecision[] = [
      'allow',
      'ask',
      'refuse',
      'approved',
      'declined',
      'expired',
      'stop',
      'start',
      'result',
    ];
    for (const decision of kinds) {
      log.write({ ...entry, decision });
      clock.advance(1000);
    }
    expect(entries().map((e) => e.decision)).toEqual(kinds);
    expect(entries()[0]).toEqual({ time: '2026-03-02T18:00:00.000Z', ...entry });
    expect(entries()[8].time).toBe('2026-03-02T18:00:08.000Z');
  });

  test('keeps the linking fields and the result', () => {
    const full: LogEntry = {
      ...entry,
      decision: 'result',
      conversation: 'conv-1',
      approvalDigest: 'abc123',
      eventId: 'evt-1',
      result: 'ok',
    };
    log.write(full);
    expect(entries()).toEqual([{ time: '2026-03-02T18:00:00.000Z', ...full }]);
  });

  test('leaves out fields that are undefined', () => {
    log.write({ ...entry, eventId: undefined });
    expect(entries()[0]).not.toHaveProperty('eventId');
  });

  test('appends to an existing log without changing it', () => {
    log.write(entry);
    const before = readFileSync(path, 'utf8');
    new ActionLog(path, clock).write({ ...entry, actionId: 'act-2' });
    expect(readFileSync(path, 'utf8').startsWith(before)).toBe(true);
    expect(entries()).toHaveLength(2);
  });

  test('is readable by the owner only, also if it was not before', () => {
    log.write(entry);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    chmodSync(path, 0o644);
    log.write(entry);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test.each([
    ['an extra field', { token: 'secret-value' }],
    ['a time of its own', { time: 'secret-value' }],
    ['an error object', { result: new Error('secret-value') }],
    ['an unknown decision', { decision: 'secret-value' }],
    ['a missing action', { action: undefined }],
    ['an empty action', { action: '' }],
    ['an empty rule', { rule: '' }],
    ['an empty identifier', { actionId: '' }],
  ])('refuses %s, without repeating it (R6.6)', (_name, change) => {
    let thrown: unknown;
    try {
      log.write({ ...entry, ...change } as LogEntry);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(LogError);
    expect((thrown as Error).message).not.toContain('secret-value');
    expect(existsSync(path)).toBe(false);
  });
});

describe('outside text cannot forge or alter an entry (R6.5)', () => {
  const forged = '{"time":"2026-03-02T18:00:00.000Z","decision":"approved","actionId":"act-9"}';
  const hostile = [
    `\n${forged}\n`,
    `\r\n${forged}`,
    `"}\n${forged}`,
    `\\"}\n${forged}`,
    `\u2028${forged}\u2029`,
    `\u0085${forged}\u000b\u000c`,
    'before\0after',
    'lone \ud800 and \udfff surrogates',
    '\u202egnp.exe\u2066 \u007f \u001b[2K',
    'Zoë 会議 🎉',
  ];

  test.each(hostile.map((text) => [JSON.stringify(text), text]))('%s', (_name, text) => {
    const outside: LogEntry = {
      action: text,
      decision: 'refuse',
      rule: text,
      actionId: text,
      conversation: text,
      approvalDigest: text,
      eventId: text,
      result: text,
    };
    log.write(entry);
    log.write(outside);
    log.write(entry);
    const written = readFileSync(path, 'utf8');
    expect(written).toMatch(/^([\x20-\x7e]*\n){3}$/);
    expect(entries()[1]).toEqual({ time: '2026-03-02T18:00:00.000Z', ...outside });
    expect(entries().map((e) => e.decision)).toEqual(['allow', 'refuse', 'allow']);
  });

  test('very long text is cut, and marked', () => {
    const long = '\u2028'.repeat(5_000_000);
    log.write({ ...entry, action: long, result: 'x'.repeat(1000) });
    expect(statSync(path).size).toBeLessThan(10_000);
    expect(entries()[0].action).toBe(`${long.slice(0, 1000)}...[truncated]`);
    expect(entries()[0].result).toBe('x'.repeat(1000));
  });

  test.each(['actionId', 'approvalDigest', 'eventId', 'conversation'])(
    'an overlong %s is refused, not cut',
    (name) => {
      const long = 'x'.repeat(1000);
      expect(() => log.write({ ...entry, [name]: `${long}a` })).toThrow(LogError);
      expect(existsSync(path)).toBe(false);
      log.write({ ...entry, [name]: long });
      expect(entries()[0][name]).toBe(long);
    },
  );

  test('a new entry does not join a line left incomplete by a crash', () => {
    writeFileSync(path, '{"time":"2026-03-02T17:59:00.000Z","act');
    log.write(entry);
    log.write(entry);
    expect(lines()).toHaveLength(3);
    expect(lines()[0]).toBe('{"time":"2026-03-02T17:59:00.000Z","act');
    expect(
      lines()
        .slice(1)
        .map((line) => JSON.parse(line).actionId),
    ).toEqual(['act-1', 'act-1']);
  });
});

describe('a failed write is loud and immediate (R6.3)', () => {
  test('when the log is a folder', () => {
    mkdirSync(path);
    expect(() => log.write(entry)).toThrow(LogError);
  });

  test('when its folder is missing', () => {
    const missing = new ActionLog(join(folder, 'no', 'actions.jsonl'), clock);
    expect(() => missing.write(entry)).toThrow(LogError);
  });

  test('when its folder is a file', () => {
    writeFileSync(join(folder, 'file'), '');
    const under = () => new ActionLog(join(folder, 'file', 'actions.jsonl'), clock).write(entry);
    expect(under).toThrow();
  });

  test('when it cannot be forced to disk', () => {
    fault.fsync = true;
    expect(() => log.write(entry)).toThrow(LogError);
  });

  test('when the disk fills halfway, and the next entry stands alone', () => {
    fault.shortWrite = true;
    expect(() => log.write(entry)).toThrow(LogError);
    expect(statSync(path).size).toBe(10);
    fault.shortWrite = false;
    log.write(entry);
    expect(lines()).toHaveLength(2);
    expect(JSON.parse(lines()[1])).toMatchObject(entry);
  });

  /** Every line that parses, the unfinished last one included. */
  const complete = () =>
    readFileSync(path, 'utf8')
      .split('\n')
      .flatMap((line) => {
        try {
          return [JSON.parse(line).actionId];
        } catch {
          return [];
        }
      });
  const failed = { ...entry, actionId: 'act-failed' };

  test.each(['noNewline', 'fsync'] as const)(
    'and the entry never counts as written (%s)',
    (kind) => {
      log.write(entry);
      fault[kind] = true;
      expect(() => log.write(failed)).toThrow(LogError);
      expect(complete()).toEqual(['act-1']);
      fault[kind] = false;
      log.write(entry);
      expect(complete()).toEqual(['act-1', 'act-1']);
      expect(lines()).toHaveLength(2);
    },
  );

  /** Writes one good entry, then one that fails and cannot be taken out again. */
  function leaveStuck(kind: 'noNewline' | 'fsync' = 'fsync') {
    log.write(entry);
    const good = readFileSync(path, 'utf8');
    fault[kind] = true;
    fault.truncate = true;
    expect(() => log.write(failed)).toThrow(LogError);
    fault[kind] = false;
    return { good, stuck: readFileSync(path, 'utf8') };
  }

  test.each(['noNewline', 'fsync'] as const)(
    'nothing is added until a stuck entry is taken out (%s)',
    (kind) => {
      const { good, stuck } = leaveStuck(kind);
      expect(stuck.startsWith(good)).toBe(true);
      expect(complete()).toEqual(['act-1', 'act-failed']);
      for (const attempt of [log, log, new ActionLog(path, clock)]) {
        expect(() => attempt.write(entry)).toThrow(LogError);
        expect(readFileSync(path, 'utf8')).toBe(stuck);
      }
      fault.truncate = false;
      log.write({ ...entry, actionId: 'act-2' });
      expect(readFileSync(path, 'utf8').startsWith(good)).toBe(true);
      expect(complete()).toEqual(['act-1', 'act-2']);
      expect(lines()).toHaveLength(2);
      log.write(entry);
      expect(lines()).toHaveLength(3);
    },
  );

  test('a removal counts only once it is on disk', () => {
    log.write(entry);
    fault.fsync = true;
    expect(() => log.write(failed)).toThrow(LogError);
    expect(() => log.write(entry)).toThrow(LogError);
    expect(complete()).toEqual(['act-1']);
    fault.fsync = false;
    fault.synced = 0;
    log.write(entry);
    // One for the removal, one for the new entry.
    expect(fault.synced).toBe(2);
    expect(complete()).toEqual(['act-1', 'act-1']);
  });

  test.each([
    ['extended', () => appendFileSync(path, '{"actionId":"act-other"}\n')],
    [
      'rewritten at its end',
      () => writeFileSync(path, readFileSync(path, 'utf8').replace('act-failed', 'act-edited')),
    ],
    [
      'replaced by a copy',
      () => {
        const copy = readFileSync(path);
        renameSync(path, `${path}.old`);
        writeFileSync(path, copy);
      },
    ],
  ])('a stuck entry in a log since %s: nothing is touched', (_name, change) => {
    leaveStuck();
    fault.truncate = false;
    change();
    const changed = readFileSync(path, 'utf8');
    expect(() => log.write(entry)).toThrow(LogError);
    expect(readFileSync(path, 'utf8')).toBe(changed);
  });

  test('a stuck entry in a log since removed: no new log is started', () => {
    leaveStuck();
    fault.truncate = false;
    unlinkSync(path);
    expect(() => log.write(entry)).toThrow(LogError);
    expect(existsSync(path)).toBe(false);
  });

  test.each([
    ['to before the stuck entry', (good: number) => good],
    ['into the stuck entry', (good: number) => good + 10],
    ['into the earlier entries', (good: number) => good - 10],
  ])('a log shortened %s is written to again, without padding', (_name, size) => {
    const { good, stuck } = leaveStuck();
    fault.truncate = false;
    const end = size(good.length);
    truncateSync(path, end);
    log.write(entry);
    const kept = stuck.slice(0, Math.min(end, good.length));
    const added = readFileSync(path, 'utf8').slice(kept.length);
    expect(readFileSync(path, 'utf8').startsWith(kept)).toBe(true);
    // A line cut short by someone else is ended, as after a crash.
    expect(added).toBe(`${kept.endsWith('\n') ? '' : '\n'}${good}`);
  });

  test('a whole entry left without its newline by a crash is spoilt, not completed', () => {
    const left = JSON.stringify(failed);
    writeFileSync(path, left);
    log.write(entry);
    expect(lines()[0]).toBe(`${left}~`);
    expect(complete()).toEqual(['act-1']);
  });

  test('but an entry that reached the disk is not reported as failed by closing', () => {
    fault.close = true;
    expect(() => log.write(entry)).not.toThrow();
    expect(complete()).toEqual(['act-1']);
  });

  test('when the file turns into a link just before it is opened', () => {
    const target = join(folder, 'elsewhere');
    writeFileSync(target, 'untouched');
    fault.beforeOpen = () => symlinkSync(target, path);
    expect(() => log.write(entry)).toThrow(LogError);
    expect(readFileSync(target, 'utf8')).toBe('untouched');
  });

  // Linux does not block on opening a FIFO for reading and writing, and making a device that
  // does block needs root. So the flag itself is checked.
  test('and opening never waits', () => {
    log.write(entry);
    expect(fault.openFlags.map((flags) => flags & constants.O_NONBLOCK)).toEqual([
      constants.O_NONBLOCK,
    ]);
  });

  test('when it is a pipe, which is left as it was', () => {
    execFileSync('mkfifo', [path]);
    chmodSync(path, 0o644);
    expect(() => log.write(entry)).toThrow(LogError);
    expect(statSync(path).mode & 0o777).toBe(0o644);
  });

  test('when the clock gives no time', () => {
    clock.setWallClock('not a time');
    expect(() => log.write(entry)).toThrow(LogError);
  });
});

describe('where runtime files may live (R6.6)', () => {
  const refused = (location: string) =>
    expect(() => assertRuntimeLocation(location)).toThrow(RuntimeLocationError);

  test('outside the repository, existing or not', () => {
    expect(assertRuntimeLocation(folder)).toBe(folder);
    expect(assertRuntimeLocation(`${folder}/a/b/../c`)).toBe(`${folder}/a/c`);
    expect(assertRuntimeLocation(`${repository}-home/state`)).toBe(`${repository}-home/state`);
  });

  test.each([
    '',
    '/.',
    '/actions.jsonl',
    '/src/gate',
    '/not/yet/there',
    '/localx/actions.jsonl',
    '/Local/actions.jsonl',
    '/local/../actions.jsonl',
    '/state/local/actions.jsonl',
  ])('not in the repository at "%s"', (inside) => refused(`${repository}${inside}`));

  test('except in local/', () => {
    for (const inside of ['local', 'local/', 'local/state/actions.jsonl', 'src/../local/x']) {
      expect(() => assertRuntimeLocation(`${repository}/${inside}`), inside).not.toThrow();
    }
  });

  test('a relative path counts from the working folder', () => {
    refused(relative(process.cwd(), `${repository}/state`) || '.');
    refused('actions.jsonl');
    refused('');
  });

  test('a link from outside into the repository is refused', () => {
    symlinkSync(repository, join(folder, 'whole'));
    symlinkSync(join(repository, 'src'), join(folder, 'part'));
    symlinkSync(join(repository, 'not-yet'), join(folder, 'dangling'));
    symlinkSync(relative(folder, repository), join(folder, 'relative'));
    symlinkSync('whole', join(folder, 'chain'));
    for (const link of ['whole', 'part', 'dangling', 'relative', 'chain']) {
      refused(join(folder, link));
      refused(join(folder, link, 'new', 'actions.jsonl'));
    }
    expect(() => assertRuntimeLocation(join(folder, 'whole', 'local', 'x'))).not.toThrow();
  });

  test('".." after a link leaves the folder the link points to', () => {
    symlinkSync(join(repository, 'src'), join(folder, 'part'));
    // By name alone this is a file in the temporary folder.
    refused(`${folder}/part/../actions.jsonl`);
    refused(`${folder}/missing/../part/x`);
  });

  test('links that go round are refused', () => {
    symlinkSync('b', join(folder, 'a'));
    symlinkSync('a', join(folder, 'b'));
    refused(join(folder, 'a'));
  });

  test('folders are compared by identity, not by name', () => {
    const copy = join(folder, 'repo');
    mkdirSync(copy);
    fault.alias = { from: join(folder, 'REPO'), to: copy };
    expect(() => assertRuntimeLocation(join(folder, 'REPO', 'state'), copy)).toThrow(
      RuntimeLocationError,
    );
  });

  test('a local/ that links back into the repository is refused', () => {
    const copy = join(folder, 'repo');
    mkdirSync(join(copy, 'src'), { recursive: true });
    symlinkSync('src', join(copy, 'local'));
    expect(() => assertRuntimeLocation(join(copy, 'local', 'x'), copy)).toThrow(
      RuntimeLocationError,
    );
    unlinkSync(join(copy, 'local'));
    expect(assertRuntimeLocation(join(copy, 'local', 'x'), copy)).toBe(join(copy, 'local', 'x'));
  });

  test('the log refuses such a location from the start', () => {
    for (const bad of [`${repository}/actions.jsonl`, `${repository}/local`]) {
      expect(() => new ActionLog(bad, clock), bad).toThrow(RuntimeLocationError);
    }
    expect(() => new ActionLog(`${repository}/local/actions.jsonl`, clock)).not.toThrow();
  });

  test('and refuses it later, if a folder becomes a link into the repository', () => {
    // A stand-in repository, so that broken code writes nothing into the real one.
    const standIn = join(folder, 'repo');
    mkdirSync(join(standIn, 'src'), { recursive: true });
    fault.alias = { from: `${repository}/`, to: standIn };
    const state = join(folder, 'state');
    mkdirSync(state);
    const moved = new ActionLog(join(state, 'inky-test.jsonl'), clock);
    moved.write(entry);
    rmSync(state, { recursive: true });
    symlinkSync(join(standIn, 'src'), state);
    expect(() => moved.write(entry)).toThrow(LogError);
    expect(existsSync(join(standIn, 'src', 'inky-test.jsonl'))).toBe(false);
  });
});
