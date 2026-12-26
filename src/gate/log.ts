// The action log (plan section 3.9) and the check on where runtime files may live (R6.6).
//
// Writing is synchronous and throws on any failure, so the gate knows before it acts.

import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Clock } from '../types.ts';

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

const required = ['action', 'decision', 'rule', 'actionId'] as const;
const optional = ['conversation', 'approvalDigest', 'eventId', 'result'] as const;
const fields: readonly string[] = [...required, ...optional];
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
    record[name] = value.length > maxLength ? `${value.slice(0, maxLength)}...[truncated]` : value;
  }
  if (!(decisions as readonly string[]).includes(record.decision)) {
    throw new LogError('unknown log decision');
  }
  if (record.rule === '' || record.actionId === '') {
    throw new LogError('a log entry needs a rule and an actionId');
  }
  // JSON.stringify leaves U+2028, U+2029, U+0085 and direction marks as they are, and some
  // readers break lines or reorder text on them. Escaped, they still parse to the same value.
  return JSON.stringify(record).replace(
    /[^\x20-\x7e]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/** Appends one line and forces it to disk. The file is readable by its owner only. */
function append(file: string, line: string): void {
  const { O_RDWR, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = constants;
  const fd = openSync(file, O_RDWR | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error('the log is not a regular file');
    if ((stats.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);

    // A crash or a full disk can leave half a line. End it, so this entry does not join it.
    let text = `${line}\n`;
    const last = Buffer.alloc(1);
    if (stats.size > 0 && readSync(fd, last, 0, 1, stats.size - 1) === 1 && last[0] !== 0x0a) {
      text = `\n${text}`;
    }

    const bytes = Buffer.from(text);
    for (let written = 0; written < bytes.length;) {
      const count = writeSync(fd, bytes, written);
      if (count === 0) throw new Error('nothing was written');
      written += count;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class ActionLog {
  #path: string;
  #clock: Clock;

  constructor(path: string, clock: Clock) {
    this.#path = path;
    this.#clock = clock;
    this.#file();
  }

  /** Returns only once the entry is on disk. Otherwise throws `LogError`. */
  write(entry: LogEntry): void {
    try {
      append(this.#file(), toLine(this.#clock.now().toISOString(), entry));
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
