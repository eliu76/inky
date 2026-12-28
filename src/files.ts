// Opening files without following links, and saving them so that a crash leaves the old file or the
// whole new one. Everything here is synchronous and throws on failure. Which failures matter, and
// what is done then, is for the caller.

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = constants;

/** To read a file: a link is refused, and a pipe is not waited for. */
export const READ = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;

/** A file that `flags` create is for its owner only. */
export function withFile<T>(path: string, flags: number, use: (fd: number) => T): T {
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

/**
 * Makes a file that must not exist yet, and syncs it. `made` is called once it exists: from then on
 * a failure leaves it behind, perhaps half written.
 */
export function writeNew(path: string, data: string | Buffer, made?: () => void): void {
  withFile(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, (fd) => {
    made?.();
    fchmodSync(fd, 0o600);
    writeFileSync(fd, data);
    fsyncSync(fd);
  });
}

/**
 * Writes a whole new file beside the old one and renames it into place. If this throws, the old one
 * is still there. It lasts through a crash only after `syncFolder`, which the caller does next.
 */
export function replaceFile(file: string, data: string | Buffer): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeNew(temporary, data);
    renameSync(temporary, file);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Never made, or it cannot be removed. It is not read either way.
    }
    throw error;
  }
}

/** Makes a rename, a new file or a removal in the folder of `file` last through a crash. */
export const syncFolder = (file: string): void => withFile(dirname(file), O_RDONLY, fsyncSync);
