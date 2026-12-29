// What the user confirmed: where NanoClaw's assistant code is, and its fingerprint then.

import { fstatSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { READ, replaceFile, syncFolder, withFile } from '../files.ts';

/** Longer than a record with any likely path, so that a huge file is never read. */
const MAX_BYTES = 4096;

const confirmed = z.strictObject({
  version: z.literal(1),
  /** The real, absolute path of `container/agent-runner/src` in the NanoClaw folder. */
  codeFolder: z.string().startsWith('/'),
  code: z.hash('sha256'),
  confirmedAt: z.iso.datetime(),
});

export type Confirmed = z.infer<typeof confirmed>;

export function readRecord(path: string): Confirmed | 'missing' | 'damaged' {
  try {
    return withFile(path, READ, (fd) => {
      const stats = fstatSync(fd);
      if (!stats.isFile() || stats.size > MAX_BYTES) return 'damaged';
      return confirmed.parse(JSON.parse(readFileSync(fd, 'utf8')));
    });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'damaged';
  }
}

export function writeRecord(path: string, record: Confirmed): void {
  replaceFile(path, `${JSON.stringify(record)}\n`);
  syncFolder(path);
}
