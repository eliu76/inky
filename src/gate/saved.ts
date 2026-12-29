// The file in which a block keeps its state. A block may not use files.ts itself.

import { fstatSync, readFileSync } from 'node:fs';
import { READ, replaceFile, syncFolder, withFile } from '../files.ts';
import { located, RuntimeLocationError } from './log.ts';

/** What is there cannot be used until someone repairs it. */
export class Unusable extends Error {}

/** Errors of opening that last until then. Others may pass by themselves. */
const LASTING = new Set(['EACCES', 'EPERM', 'ELOOP', 'EISDIR']);

/** Nothing if there is no file. A link, or more than `most` bytes, is not read. */
export function readSaved(path: string, most: number): Buffer | undefined {
  try {
    return withFile(located(path), READ, (fd) => {
      const found = fstatSync(fd);
      if (!found.isFile() || found.size > most) throw new Unusable();
      return readFileSync(fd);
    });
  } catch (error) {
    const { code = '' } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT') return undefined;
    if (LASTING.has(code) || error instanceof RuntimeLocationError) throw new Unusable();
    throw error;
  }
}

/** The old file or the whole new one. If this throws, it may be either. */
export function writeSaved(path: string, data: Buffer): void {
  const file = located(path);
  replaceFile(file, data);
  syncFolder(file);
}
