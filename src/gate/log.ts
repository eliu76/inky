// The action log (plan section 3.9) and the check on where runtime files may live (R6.6).
//
// Writing is synchronous and throws on any failure, so the gate knows before it acts.

import {
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  readlinkSync,
  readSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFile } from '../files.ts';
import type { Clock, GateResponse } from '../types.ts';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));

export class RuntimeLocationError extends Error {}

/** The path the operating system would reach, following links. It need not exist. */
function realLocation(path: string): string {
  if (path === '') throw new RuntimeLocationError('a runtime location cannot be empty');
  // Not path.resolve: it drops "name/.." without looking whether "name" is a link.
  const full = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
  const parts = full.split(sep);
  let current = parse(full).root;
  let links = 0;
  while (parts.length > 0) {
    const part = parts.shift()!;
    if (part === '' || part === '.') continue;
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    if (!lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) {
      current = next;
      continue;
    }
    if (++links > 40) throw new RuntimeLocationError(`too many symbolic links: ${path}`);
    const target = readlinkSync(next);
    if (isAbsolute(target)) current = parse(target).root;
    parts.unshift(...target.split(sep));
  }
  return current;
}

/**
 * Refuses a location inside the repository, except in its `local/` folder, and returns the real
 * path of an accepted one. Only tests pass another repository.
 */
export function assertRuntimeLocation(path: string, repository: string = repositoryRoot): string {
  const real = realLocation(path);
  const root = statSync(repository, { bigint: true });
  const below: string[] = [];
  // Folders are compared by identity, not by name: a file system may ignore letter case.
  for (let folder = real; ; folder = dirname(folder)) {
    const found = statSync(folder, { bigint: true, throwIfNoEntry: false });
    if (found && found.dev === root.dev && found.ino === root.ino) {
      if (below[0] !== 'local') {
        throw new RuntimeLocationError(`runtime files cannot be inside the repository: ${path}`);
      }
      return real;
    }
    if (folder === dirname(folder)) return real;
    below.unshift(basename(folder));
  }
}

/**
 * Checked again at each use, because a folder can be replaced by a link. The file's own name is
 * not followed: a link there is refused when read and replaced when written.
 */
export function located(path: string): string {
  assertRuntimeLocation(path);
  return join(assertRuntimeLocation(dirname(path)), basename(path));
}

const decisions = [
  'allow',
  'ask',
  'refuse',
  'approved',
  'declined',
  'expired',
  'stop',
  'start',
  'result',
] as const;

export type LogDecision = (typeof decisions)[number];

/** `actionId` links the entries about one action. The log adds the time itself. */
export type LogEntry = {
  action: string;
  decision: LogDecision;
  /** The policy rule, or the reason. */
  rule: string;
  actionId: string;
  conversation?: string;
  approvalDigest?: string;
  eventId?: string;
  result?: string;
};

/** What every entry about one approval says. */
export function entryAbout(approval: {
  actionId: string;
  conversation?: string;
  digest: string;
  proposal: { action: string; eventId?: unknown };
}): Omit<LogEntry, 'decision' | 'rule' | 'result'> {
  const { actionId, conversation, digest, proposal } = approval;
  return {
    action: proposal.action,
    actionId,
    conversation,
    approvalDigest: digest,
    // A block that changes a thing with an identifier puts it here. `write` checks it.
    eventId: proposal.eventId as string | undefined,
  };
}

/** `entryAbout` once the action has ended, with the ID the answer gives: a new thing has its own. */
export function resultAbout(approval: Parameters<typeof entryAbout>[0], response: GateResponse) {
  const about = entryAbout(approval);
  const made = response.status === 'ok' ? response.result.eventId : undefined;
  return typeof made === 'string' ? { ...about, eventId: made } : about;
}

const required = ['action', 'decision', 'rule', 'actionId'] as const;
const optional = ['conversation', 'approvalDigest', 'eventId', 'result'] as const;
const fields: readonly string[] = [...required, ...optional];
// Cutting an identifier could make two look the same, so an overlong one is refused instead.
const identifiers: readonly string[] = ['actionId', 'approvalDigest', 'eventId', 'conversation'];
const maxLength = 1000;

export class LogError extends Error {}

/** One line of printable ASCII. Error messages never repeat a value. */
function toLine(time: string, entry: LogEntry): string {
  if (Object.keys(entry).some((key) => !fields.includes(key))) {
    throw new LogError('a log entry has an unknown field');
  }
  const record: Record<string, string> = { time };
  for (const name of [...required, ...optional]) {
    const value: unknown = entry[name];
    if (value === undefined && (optional as readonly string[]).includes(name)) continue;
    if (typeof value !== 'string') throw new LogError(`log field ${name} must be a string`);
    if (value.length > maxLength && identifiers.includes(name)) {
      throw new LogError(`log field ${name} is too long`);
    }
    record[name] = value.length > maxLength ? `${value.slice(0, maxLength)}...[truncated]` : value;
  }
  if (!(decisions as readonly string[]).includes(record.decision)) {
    throw new LogError('unknown log decision');
  }
  if (record.action === '' || record.rule === '' || record.actionId === '') {
    throw new LogError('a log entry needs an action, a rule and an actionId');
  }
  // JSON.stringify leaves U+2028, U+2029, U+0085 and direction marks as they are, and some
  // readers break lines or reorder text on them. Escaped, they still parse to the same value.
  return JSON.stringify(record).replace(
    /[^\x20-\x7e]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** An entry that was reported as failed, but may still read as a whole one. */
type Failed = { dev: number; ino: number; offset: number; bytes: Buffer };

// By log path, so that another ActionLog for the same log refuses too. Held in memory only: if
// the process restarts before the removal succeeds, that entry can stay in the log.
const unremoved = new Map<string, Failed>();

/**
 * Cuts a failed entry off the end of its file, and forces that to disk. Throws, changing nothing,
 * unless it can tell that only that entry would go. So it refuses a file that was replaced (the
 * new one may hold a copy of the entry) and one where anything else now follows the old end.
 */
function remove(fd: number, failed: Failed): void {
  const stats = fstatSync(fd);
  if (stats.dev !== failed.dev || stats.ino !== failed.ino) {
    throw new Error('the log file was replaced');
  }
  // None or less: something shortened the file, or an earlier try cut it but could not sync.
  const length = stats.size - failed.offset;
  if (length > 0) {
    const tail = Buffer.alloc(Math.min(length, failed.bytes.length));
    readSync(fd, tail, 0, tail.length, failed.offset);
    if (length > failed.bytes.length || !tail.equals(failed.bytes.subarray(0, length))) {
      throw new Error('the log was changed after the failed entry');
    }
    ftruncateSync(fd, failed.offset);
  }
  fsyncSync(fd);
}

function removeEarlier(key: string, file: string): void {
  const failed = unremoved.get(key);
  if (!failed) return;
  try {
    const { O_RDWR, O_NOFOLLOW, O_NONBLOCK } = constants;
    withFile(file, O_RDWR | O_NOFOLLOW | O_NONBLOCK, (fd) => remove(fd, failed));
  } catch (error) {
    throw new LogError('an earlier failed entry could not be removed from the log', {
      cause: error,
    });
  }
  unremoved.delete(key);
}

/** Appends one line and forces it to disk. The file is readable by its owner only. */
function append(key: string, file: string, line: string): void {
  const { O_RDWR, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = constants;
  withFile(file, O_RDWR | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, (fd) => {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error('the log is not a regular file');
    if ((stats.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);

    // A crash or a full disk can leave half a line. End it, so this entry does not join it. One
    // that ends in "}" could be a whole entry whose write failed: "~" keeps it from parsing.
    let text = `${line}\n`;
    const last = Buffer.alloc(1);
    if (stats.size > 0 && readSync(fd, last, 0, 1, stats.size - 1) === 1 && last[0] !== 0x0a) {
      text = `${last[0] === 0x7d ? '~' : ''}\n${text}`;
    }

    const bytes = Buffer.from(text);
    let written = 0;
    try {
      while (written < bytes.length) {
        const count = writeSync(fd, bytes, written);
        if (count === 0) throw new Error('nothing was written');
        written += count;
      }
      fsyncSync(fd);
    } catch (error) {
      // If the whole entry got in, with or without its newline, take it out again.
      if (written >= bytes.length - 1) {
        const failed = { dev: stats.dev, ino: stats.ino, offset: stats.size, bytes };
        try {
          remove(fd, failed);
        } catch {
          unremoved.set(key, failed);
        }
      }
      throw error;
    }
  });
}

export class ActionLog {
  #path: string;
  #clock: Clock;

  constructor(path: string, clock: Clock) {
    this.#path = path;
    this.#clock = clock;
    this.#file();
  }

  /**
   * Returns only once the entry is on disk. Otherwise throws `LogError`. While an earlier failed
   * entry cannot be removed, nothing is added.
   */
  write(entry: LogEntry): void {
    try {
      const file = this.#file();
      removeEarlier(this.#path, file);
      append(this.#path, file, toLine(this.#clock.now().toISOString(), entry));
    } catch (error) {
      if (error instanceof LogError) throw error;
      throw new LogError('the log entry could not be written', { cause: error });
    }
  }

  /** Checked again at each write, because a folder can be replaced by a link. */
  #file(): string {
    const file = assertRuntimeLocation(this.#path);
    // `local` itself, as a file, would not be excluded from version control.
    assertRuntimeLocation(dirname(file));
    return file;
  }
}
