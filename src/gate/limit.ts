// How many changes ran without a code in the last 60 minutes (R1A). Each takes its place on disk
// before it is sent, in `limit.json`, apart from the undo records, so that deleting those resets
// nothing. Every method is synchronous, so requests at the same moment cannot pass together.
//
// If the count cannot be told (the file is missing, damaged or unreadable, or the clock reads
// earlier than at a counted change), every change is asked. Nobody has to repair anything: once the
// gate has seen this go on for 60 minutes of its own running time, no change that was counted can be
// that recent, and it starts a new count. That time is measured by the monotonic clock only, so
// turning the computer's clock does not shorten it.

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import type { Clock } from '../types.ts';
import { assertRuntimeLocation } from './log.ts';

export const LIMIT_WINDOW_MS = 60 * 60_000;

/** The rule a log entry names. */
export const LIMIT_RULE = 'limits.changes_without_code_per_hour';

/** Why a change that the policy allows is asked all the same, and the number in the policy. */
export type Limited = Readonly<{
  why: 'reached' | 'count_unknown' | 'clock_behind' | 'not_saved';
  limit: number;
}>;

export const limitRule = ({ why }: Limited): string =>
  why === 'reached' ? LIMIT_RULE : `${LIMIT_RULE}.${why}`;

/**
 * `giveBack` only if it is certain that nothing was sent. Without it the place counts as used.
 * `within` says whether the places now taken, this one included, are at most `limit`.
 */
export type Place =
  { ok: true; giveBack(): void; within(limit: number): boolean } | { ok: false; limited: Limited };

const count = z.strictObject({
  version: z.literal(1),
  /** The latest time the clock read when a place was taken, or when the count began. */
  latest: z.int(),
  changes: z.array(z.strictObject({ id: z.string(), at: z.int() })),
});

type Count = z.infer<typeof count>;

/** The latest time the count knows the clock to have read. */
const latestIn = ({ latest, changes }: Count) =>
  changes.reduce((most, { at }) => Math.max(most, at), latest);

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = constants;

/** Where the count is: beside the undo records, in a file of its own. */
export const countPathBeside = (undoPath: string) => join(dirname(undoPath), 'limit.json');

function withFile<T>(path: string, flags: number, use: (fd: number) => T): T {
  const fd = openSync(path, flags, 0o600);
  try {
    return use(fd);
  } finally {
    try {
      closeSync(fd);
    } catch {
      // What had to reach the disk was synced, or an earlier error is on its way.
    }
  }
}

/** Checked again at each use, because a folder can be replaced by a link. */
function located(path: string): string {
  assertRuntimeLocation(path);
  return join(assertRuntimeLocation(dirname(path)), basename(path));
}

/** `version` is last, so that the file cannot be taken for the undo records by its first bytes. */
const body = ({ latest, changes, version }: Count) =>
  `${JSON.stringify({ latest, changes, version })}\n`;

function write(path: string, flags: number, text: string): void {
  withFile(path, flags, (fd) => {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, text);
    fsyncSync(fd);
  });
}

/** For first setup only. Throws if there is a file already: a count is never set back by this. */
export function createCount(path: string, clock: Clock): void {
  const file = located(path);
  const empty: Count = { version: 1, latest: clock.now().getTime(), changes: [] };
  write(file, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, body(empty));
  withFile(dirname(file), O_RDONLY, fsyncSync);
}

export class ChangeLimit {
  #path: string;
  #clock: Clock;
  /** By change: the monotonic reading when this process took its place. */
  #taken = new Map<string, number>();
  /** The monotonic reading since which the count could not be told. */
  #doubtSince?: number;

  constructor(path: string, clock: Clock) {
    this.#path = path;
    this.#clock = clock;
    // So that the 60 minutes run from the start, not from the first change that is asked.
    this.#look();
  }

  /** Takes a place for one change, if fewer than `limit` are counted. */
  take(limit: number): Place {
    const no = (why: Limited['why']): Place => ({ ok: false, limited: { why, limit } });
    // Nothing can run at 0, whatever the count is.
    if (limit === 0) return no('reached');
    const seen = this.#look();
    const now = this.#clock.now().getTime();
    const mono = this.#clock.monotonicMs();
    let counted: Count['changes'];
    let latest = now;
    if (typeof seen === 'string') {
      if (!(mono - this.#doubtSince! >= LIMIT_WINDOW_MS)) return no(seen);
      counted = [];
    } else {
      counted = this.#counted(seen);
      latest = Math.max(now, seen.latest);
      if (counted.length >= limit) return no('reached');
    }
    const id = randomUUID();
    try {
      this.#save({ version: 1, latest, changes: [...counted, { id, at: now }] });
    } catch {
      // The new file may be in place all the same. Then the place counts, which is the safe side.
      return no('not_saved');
    }
    this.#doubtSince = undefined;
    const kept = new Set(counted.map((change) => change.id));
    for (const old of this.#taken.keys()) if (!kept.has(old)) this.#taken.delete(old);
    this.#taken.set(id, mono);
    return { ok: true, giveBack: () => this.#giveBack(id), within: (most) => this.#within(most) };
  }

  /**
   * The changes that still count. Both clocks must say that 60 minutes have passed, so that a
   * clock turned forward frees nothing. After a restart only the computer's clock is left to say it.
   */
  #counted({ changes }: Count): Count['changes'] {
    const now = this.#clock.now().getTime();
    const mono = this.#clock.monotonicMs();
    return changes.filter(({ id, at }) => {
      const since = this.#taken.get(id);
      return !(
        now - at >= LIMIT_WINDOW_MS &&
        (since === undefined || mono - since >= LIMIT_WINDOW_MS)
      );
    });
  }

  /**
   * False also at a limit of 0, and if the count cannot be told, a clock set back meanwhile
   * included: the change would then be asked (R1A.6).
   */
  #within(limit: number): boolean {
    try {
      const saved = this.#read();
      const behind = !(this.#clock.now().getTime() >= latestIn(saved));
      return limit > 0 && !behind && this.#counted(saved).length <= limit;
    } catch {
      return false;
    }
  }

  /** The count as saved, or why it cannot be told. Notes since when that has been so. */
  #look(): Count | 'count_unknown' | 'clock_behind' {
    let found: Count | 'count_unknown' | 'clock_behind';
    try {
      found = this.#read();
      if (!(this.#clock.now().getTime() >= latestIn(found))) found = 'clock_behind';
    } catch {
      found = 'count_unknown';
    }
    if (typeof found === 'string') this.#doubtSince ??= this.#clock.monotonicMs();
    else this.#doubtSince = undefined;
    return found;
  }

  /** Throws if there is no file, or one that is not a count. */
  #read(): Count {
    const text = withFile(located(this.#path), O_RDONLY | O_NOFOLLOW | O_NONBLOCK, (fd) => {
      if (!fstatSync(fd).isFile()) throw new Error('the count is not a regular file');
      return readFileSync(fd, 'utf8');
    });
    return count.parse(JSON.parse(text));
  }

  /** Writes a whole new file beside the old one and renames it into place. */
  #save(value: Count): void {
    const file = located(this.#path);
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      write(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, body(value));
      renameSync(temporary, file);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // Never made, or it cannot be removed. It is not read either way.
      }
      throw error;
    }
    withFile(dirname(file), O_RDONLY, fsyncSync);
  }

  #giveBack(id: string): void {
    try {
      const saved = this.#read();
      this.#save({ ...saved, changes: saved.changes.filter((change) => change.id !== id) });
      this.#taken.delete(id);
    } catch {
      // It stays counted, which is the safe side.
    }
  }
}
