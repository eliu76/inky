// Whether "stop" is in force (plan section 3.9, R5). A flag in memory and stop.json on disk:
// either one is enough to be stopped, and only a saved and readable "not stopped" counts as
// running (R5.6). Every method is synchronous, so a "stop" is in force before anything else runs.

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Clock } from '../types.ts';
import { assertRuntimeLocation } from './log.ts';

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = constants;

// The whole file, exactly. Anything else, including a second "stopped" key, means stopped.
const RUNNING = /^\{"stopped":false,"since":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"\}\n$/;
/** Longer than any valid file, so that a huge one is never read. */
const MAX_BYTES = 100;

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

/** Makes a rename or a removal in this folder last through a crash. */
const syncFolder = (file: string) => withFile(dirname(file), O_RDONLY, fsyncSync);

export class StopState {
  #path: string;
  #clock: Clock;
  #stopped: boolean;
  #generation = 0;
  /** True while a "stop" is in force that a restart might not know of. */
  #unsaved = false;
  /** The folder the state was read from, by identity: another may answer to its name. */
  #folder?: string;

  constructor(path: string, clock: Clock) {
    this.#path = path;
    this.#clock = clock;
    const file = this.#file();
    try {
      this.#folder = identity(dirname(file));
    } catch {
      // There is no folder yet, so there is nothing to compare with.
    }
    this.#stopped = !this.#savedAsRunning();
  }

  get stopped(): boolean {
    return this.#stopped || !this.#savedAsRunning();
  }

  /** Grows with every "stop", so that what began before one can tell, also after a "start". */
  get generation(): number {
    return this.#generation;
  }

  /**
   * In force at once, whatever happens next. `saved` is false if a restart might not come up
   * stopped.
   */
  stop(): { saved: boolean } {
    this.#stopped = true;
    this.#generation++;
    const saved = this.#saveStopped();
    this.#unsaved = !saved;
    return { saved };
  }

  /**
   * Tries again to save a "stop" that could not be. True once, when that succeeds. A "start"
   * ends the trying, so that it is never undone.
   */
  retrySave(): boolean {
    if (!this.#unsaved || !this.#saveStopped()) return false;
    this.#unsaved = false;
    return true;
  }

  /**
   * Running only once that is saved. If it cannot be, it stays stopped; `staysStopped` is then
   * false if a restart might not.
   */
  start(): { started: true } | { started: false; staysStopped: boolean } {
    try {
      this.#replace(false);
    } catch {
      // The new file may be in place although it could not be synced.
      const staysStopped = this.#saveStopped();
      this.#unsaved = !staysStopped;
      return { started: false, staysStopped };
    }
    this.#stopped = false;
    this.#unsaved = false;
    return { started: true };
  }

  /**
   * Checked again at each use, because a folder can be replaced by a link. The file's own name is
   * not followed: a link there is refused when read and replaced when written.
   */
  #file(): string {
    assertRuntimeLocation(this.#path);
    return join(assertRuntimeLocation(dirname(this.#path)), basename(this.#path));
  }

  #savedAsRunning(): boolean {
    try {
      return withFile(this.#file(), O_RDONLY | O_NOFOLLOW | O_NONBLOCK, (fd) => {
        const stats = fstatSync(fd);
        if (!stats.isFile() || stats.size > MAX_BYTES) return false;
        return RUNNING.test(readFileSync(fd, 'utf8'));
      });
    } catch {
      return false;
    }
  }

  /** Writes a whole new file beside the old one and renames it into place. */
  #replace(stopped: boolean): void {
    const file = this.#file();
    const temporary = `${file}.${randomUUID()}.tmp`;
    const since = this.#clock.now().toISOString();
    try {
      withFile(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, (fd) => {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, `${JSON.stringify({ stopped, since })}\n`);
        fsyncSync(fd);
      });
      renameSync(temporary, file);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // Never made, or it cannot be removed. It is not read either way.
      }
      throw error;
    }
    syncFolder(file);
  }

  /**
   * Three ways to make a restart come up stopped: save it, remove the file (missing means
   * stopped), or empty the file where it is. True only if one of them was done and synced, in the
   * folder the state was read from. What cannot be reached is not saved.
   */
  #saveStopped(): boolean {
    const ways = [
      () => this.#replace(true),
      () => {
        const file = this.#file();
        unlinkSync(file);
        syncFolder(file);
      },
      () =>
        withFile(this.#file(), O_WRONLY | O_NOFOLLOW | O_NONBLOCK, (fd) => {
          ftruncateSync(fd, 0);
          fsyncSync(fd);
        }),
    ];
    for (const way of ways) {
      try {
        way();
        return this.#folder === undefined || identity(dirname(this.#file())) === this.#folder;
      } catch {
        // Try the next.
      }
    }
    return false;
  }
}

function identity(folder: string): string {
  const { dev, ino } = statSync(folder, { bigint: true });
  return `${dev}:${ino}`;
}
