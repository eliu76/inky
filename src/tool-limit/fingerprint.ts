// One hash of NanoClaw's assistant code, and whether the tool limit is in it. Reading does not
// block, so a slow disk never delays "stop". The folder is not trusted: no link is followed, no
// special file is opened, and what is read is bounded.

import { createHash } from 'node:crypto';
import { promises } from 'node:fs';
import { dirname, join } from 'node:path';
import { READ } from '../files.ts';

const MAX_ENTRIES = 2000;
const MAX_DEPTH = 16;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

/** The file that starts the model, and the lines that nanoclaw/patches/limit-tools.patch adds. */
const LIMITED_FILE = 'providers/claude.ts';
const LIMIT_LINES = ['tools: [],', 'strictMcpConfig: true,', 'settingSources: [],'];

type Entry = { path: string; kind: 'file' | 'folder' };

/** All that is in `root`, by its path from there. Throws at what is neither file nor folder. */
async function entries(root: string): Promise<Entry[]> {
  if (!(await promises.lstat(root)).isDirectory()) throw new Error('not a folder');
  const found: Entry[] = [];
  const walk = async (under: string, depth: number): Promise<void> => {
    for await (const one of await promises.opendir(join(root, under))) {
      if (found.length === MAX_ENTRIES || depth > MAX_DEPTH) throw new Error('too much');
      if (!one.isFile() && !one.isDirectory()) throw new Error('a link or a special file');
      const path = under ? `${under}/${one.name}` : one.name;
      found.push({ path, kind: one.isFile() ? 'file' : 'folder' });
      if (one.isDirectory()) await walk(path, depth + 1);
    }
  };
  await walk('', 1);
  return found.sort((a, b) => (a.path < b.path ? -1 : 1));
}

async function contents(path: string): Promise<Buffer> {
  const file = await promises.open(path, READ);
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > MAX_FILE_BYTES) throw new Error('not a small file');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

const holdsLimit = (source: Buffer): boolean => {
  const lines = new Set(
    source
      .toString('utf8')
      .split('\n')
      .map((line) => line.trim()),
  );
  return LIMIT_LINES.every((line) => lines.has(line));
};

/**
 * For a folder that cannot be read in full: true only if it can be opened and its limited file is
 * certainly not there, or is there and can be read and lacks the limit.
 */
export async function limitGone(folder: string): Promise<boolean> {
  try {
    if (!(await promises.lstat(folder)).isDirectory()) return false;
    await (await promises.opendir(folder)).close();
  } catch {
    return false;
  }
  try {
    // A link there is not followed, so what is behind it cannot be told.
    if ((await promises.lstat(join(folder, dirname(LIMITED_FILE)))).isSymbolicLink()) return false;
    const path = join(folder, LIMITED_FILE);
    if ((await promises.lstat(path)).isDirectory()) return true;
    return !holdsLimit(await contents(path));
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
  }
}

/** Nothing if the folder cannot be read in full. */
export async function codeFingerprint(
  folder: string,
): Promise<{ code: string; hasLimit: boolean } | undefined> {
  try {
    const hash = createHash('sha256');
    let total = 0;
    let hasLimit = false;
    for (const { path, kind } of await entries(folder)) {
      const bytes = kind === 'file' ? await contents(join(folder, path)) : Buffer.alloc(0);
      total += bytes.length;
      if (total > MAX_TOTAL_BYTES) return undefined;
      // The line ends where the JSON does, and the length says where the bytes do.
      hash.update(`${JSON.stringify([kind, path, bytes.length])}\n`).update(bytes);
      if (path === LIMITED_FILE && kind === 'file') hasLimit = holdsLimit(bytes);
    }
    return { code: hash.digest('hex'), hasLimit };
  } catch {
    return undefined;
  }
}
