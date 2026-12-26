// Whether "stop" is in force (plan section 3.9, R5). A flag in memory and stop.json on disk:
// either one is enough to be stopped, and only a saved and readable "not stopped" counts as
// running (R5.6). Every method is synchronous, so a "stop" is in force before anything else runs.
// The folder of stop.json is known by the random identifier in its file `id`. Once that is missing
// or another, the gate is stopped until it is restarted. While it merely cannot be read, the gate
// is stopped, and runs again if the same identifier is read and no "stop" arrived.

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Clock } from '../types.ts';
import { assertRuntimeLocation, RuntimeLocationError } from './log.ts';

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = constants;

// The whole file, exactly. Anything else, including a second "stopped" key, means stopped.
const RUNNING = /^\{"stopped":false,"since":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"\}\n$/;
// The file `id`, exactly: a part of one is not accepted.
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\n$/;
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

/** Errors that say the file is not there, or is not a file. Any other says nothing about it. */
const NOT_THERE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'ENXIO']);

const notThere = (error: unknown) => NOT_THERE.has((error as NodeJS.ErrnoException).code ?? '');

/**
 * The text of a small ordinary file, or nothing if there is none. A link is not followed. Throws if
 * that cannot be found out.
 */
function readSmall(file: string): string | undefined {
  try {
    return withFile(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK, (fd) => {
      const stats = fstatSync(fd);
      if (!stats.isFile() || stats.size > MAX_BYTES) return undefined;
      return readFileSync(fd, 'utf8');
    });
  } catch (error) {
    if (notThere(error)) return undefined;
    throw error;
  }
}

/**
 * Checked again at each use, because a folder can be replaced by a link. The file's own name is
 * not followed: a link there is refused when read and replaced when written.
 */
function located(path: string): string {
  assertRuntimeLocation(path);
  return join(assertRuntimeLocation(dirname(path)), basename(path));
}

const idFile = (file: string) => join(dirname(file), 'id');

/** The identifier of the folder of `file`, or nothing if it has no valid one. */
function readId(file: string): string | undefined {
  const id = readSmall(idFile(file));
  return id !== undefined && ID.test(id) ? id : undefined;
}

const record = (stopped: boolean, clock: Clock) =>
  `${JSON.stringify({ stopped, since: clock.now().toISOString() })}\n`;

/**
 * For first setup only, in a folder that exists: its `id`, and a stop.json at `path` that says not
 * stopped. Throws, changing nothing, if either is there already. A folder left half made has no
 * valid `id` or no readable stop.json, so it cannot run.
 */
export function createState(path: string, clock: Clock): void {
  const file = located(path);
  const id = idFile(file);
  if ([file, id].some((name) => lstatSync(name, { throwIfNoEntry: false }))) {
    throw new Error(`Inky has state here already, so nothing was changed: ${dirname(path)}`);
  }
  const made: string[] = [];
  const create = (name: string, text: string) =>
    withFile(name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, (fd) => {
      made.unshift(name);
      fchmodSync(fd, 0o600);
      writeFileSync(fd, text);
      fsyncSync(fd);
    });
  try {
    create(file, record(false, clock));
    // Last: without it the folder is not accepted.
    create(id, `${randomUUID()}\n`);
    syncFolder(file);
  } catch (error) {
    for (const name of made) {
      try {
        unlinkSync(name);
      } catch {
        // Cannot be removed. The error that led here is the one to report.
      }
    }
    throw error;
  }
}

export class StopState {
  #path: string;
  #clock: Clock;
  #stopped: boolean;
  #generation = 0;
  #unsaved = false;
  /** The identifier of the folder the state was read from. */
  #id: string;
  /** Set for good once that folder was found to be missing or another. */
  #lost = false;

  /** Throws unless the folder of `path` has a valid `id`: the gate then does not start. */
  constructor(path: string, clock: Clock) {
    this.#path = path;
    this.#clock = clock;
    let id: string | undefined;
    try {
      id = readId(located(path));
    } catch (error) {
      if (error instanceof RuntimeLocationError) throw error;
    }
    if (id === undefined) {
      throw new Error(
        `Inky cannot start: the folder for its stop state, or the ID file in it, is missing or cannot be read: ${dirname(path)}`,
      );
    }
    this.#id = id;
    this.#stopped = !this.#savedAsRunning();
  }

  /**
   * `lost` once the folder has been missing or another one, also if it came back: only a restart
   * can accept a folder again. `unreadable` while it cannot be found out which it is.
   */
  get folder(): 'same' | 'unreadable' | 'lost' {
    const same = this.#atHome();
    if (this.#lost) return 'lost';
    return same ? 'same' : 'unreadable';
  }

  /** True while a "stop" is in force that a restart might not know of. */
  get unsaved(): boolean {
    return this.#unsaved;
  }

  get stopped(): boolean {
    // The folder first, so that its loss is noticed also while stopped.
    return this.folder !== 'same' || this.#stopped || !this.#savedAsRunning();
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
    // Nothing is written into a folder that is not the one.
    if (this.folder !== 'same') return { started: false, staysStopped: !this.#unsaved };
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

  /** Whether the folder is known to have the right `id` now. Notes if it is known not to. */
  #atHome(): boolean {
    try {
      if (readId(this.#file()) === this.#id) return true;
      this.#lost = true;
    } catch (error) {
      // Any other failure says nothing about the folder, so it is not held against it.
      if (error instanceof RuntimeLocationError || notThere(error)) this.#lost = true;
    }
    return false;
  }

  #file(): string {
    return located(this.#path);
  }

  #savedAsRunning(): boolean {
    try {
      return RUNNING.test(readSmall(this.#file()) ?? '');
    } catch {
      return false;
    }
  }

  /** Writes a whole new file beside the old one and renames it into place. */
  #replace(stopped: boolean): void {
    const file = this.#file();
    const temporary = `${file}.${randomUUID()}.tmp`;
    const text = record(stopped, this.#clock);
    try {
      withFile(temporary, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, (fd) => {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, text);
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
   * stopped), or empty the file where it is. True only if one of them was done and synced, with
   * the right `id` in the folder before and after. They are tried in any folder, since they can
   * only make a restart come up stopped.
   */
  #saveStopped(): boolean {
    const before = this.#atHome();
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
        return this.#atHome() && before;
      } catch {
        // Try the next.
      }
    }
    return false;
  }
}
