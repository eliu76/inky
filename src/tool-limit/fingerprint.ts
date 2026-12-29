// One hash of NanoClaw's assistant code, and whether what our patch limits is in it. Reading does not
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

/** The file every message goes through, the patch's call there, and the hash of what it calls. */
const MESSAGES_FILE = 'db/messages-out.ts';
const CALL_LINE =
  "content: msg.kind === 'system' ? decorateContent(msg) : withoutAddresses(msg.content),";
const BLOCK_FROM = '// Inky: no addresses, from here.';
const BLOCK_TO = '// Inky: to here.';
const BLOCK_HASH = '2553fef914e290e79ddc3dcdef3886e498398a430d35b1c2483e8b20c3943933';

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

const trimmedLines = (source: Buffer): string[] =>
  source
    .toString('utf8')
    .split('\n')
    .map((line) => line.trim());

const holdsLimit = (source: Buffer): boolean => {
  const lines = new Set(trimmedLines(source));
  return LIMIT_LINES.every((line) => lines.has(line));
};

/** The whole block, so that an emptied or changed function is noticed. */
const holdsNoAddresses = (source: Buffer): boolean => {
  const lines = trimmedLines(source);
  const block = lines.slice(lines.indexOf(BLOCK_FROM), lines.indexOf(BLOCK_TO) + 1).join('\n');
  return (
    lines.includes(CALL_LINE) && createHash('sha256').update(block).digest('hex') === BLOCK_HASH
  );
};

/** By file: whether what the patch puts there is there. */
const PATCHED = new Map([
  [LIMITED_FILE, holdsLimit],
  [MESSAGES_FILE, holdsNoAddresses],
]);

/** True only if the file is certainly not there, or can be read and lacks what the patch adds. */
async function fileLacks(
  folder: string,
  file: string,
  holds: (source: Buffer) => boolean,
): Promise<boolean> {
  try {
    // A link there is not followed, so what is behind it cannot be told.
    if ((await promises.lstat(join(folder, dirname(file)))).isSymbolicLink()) return false;
    const path = join(folder, file);
    if ((await promises.lstat(path)).isDirectory()) return true;
    return !holds(await contents(path));
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
  }
}

/**
 * For a folder that cannot be read in full: true only if it can be opened and one of the patched
 * files certainly lacks what the patch adds.
 */
export async function limitGone(folder: string): Promise<boolean> {
  try {
    if (!(await promises.lstat(folder)).isDirectory()) return false;
    await (await promises.opendir(folder)).close();
  } catch {
    return false;
  }
  for (const [file, holds] of PATCHED) {
    if (await fileLacks(folder, file, holds)) return true;
  }
  return false;
}

/** Nothing if the folder cannot be read in full. */
export async function codeFingerprint(
  folder: string,
): Promise<{ code: string; hasLimit: boolean } | undefined> {
  try {
    const hash = createHash('sha256');
    let total = 0;
    let held = 0;
    for (const { path, kind } of await entries(folder)) {
      const bytes = kind === 'file' ? await contents(join(folder, path)) : Buffer.alloc(0);
      total += bytes.length;
      if (total > MAX_TOTAL_BYTES) return undefined;
      // The line ends where the JSON does, and the length says where the bytes do.
      hash.update(`${JSON.stringify([kind, path, bytes.length])}\n`).update(bytes);
      if (kind === 'file' && PATCHED.get(path)?.(bytes)) held++;
    }
    return { code: hash.digest('hex'), hasLimit: held === PATCHED.size };
  } catch {
    return undefined;
  }
}
