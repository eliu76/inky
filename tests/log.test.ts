import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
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
const fault = vi.hoisted(() => ({ fsync: false, shortWrite: false }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const failure = () => Object.assign(new Error('no space left'), { code: 'ENOSPC' });
  return {
    ...fs,
    fsyncSync: (fd: number) => {
      if (fault.fsync) throw failure();
      fs.fsyncSync(fd);
    },
    writeSync: (fd: number, bytes: Buffer, offset: number) => {
      if (!fault.shortWrite) return fs.writeSync(fd, bytes, offset);
      if (offset > 0) throw failure();
      return fs.writeSync(fd, bytes, offset, 10);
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
  fault.shortWrite = false;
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

  test('when it is not a regular file', () => {
    const device = new ActionLog('/dev/null', clock);
    expect(() => device.write(entry)).toThrow(LogError);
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
    const state = join(folder, 'state');
    mkdirSync(state);
    const moved = new ActionLog(join(state, 'inky-test.jsonl'), clock);
    moved.write(entry);
    rmSync(state, { recursive: true });
    symlinkSync(join(repository, 'src'), state);
    expect(() => moved.write(entry)).toThrow(LogError);
    expect(existsSync(join(repository, 'src', 'inky-test.jsonl'))).toBe(false);
  });
});
