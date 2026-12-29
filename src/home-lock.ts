// One gate per home. A lock is a file `lock.N` that names its process; the highest N counts. A
// new one is only ever made with the next number, by one process alone, so two that find the same
// dead owner cannot both take over.

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

const LOCK = /^lock\.(\d+)$/;
/** The locks this process holds now. */
const held = new Set<string>();

/** Tells one process from another, also after its number was given out again. */
function identity(pid: number): string | undefined {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The name of the program, in brackets, may hold spaces. After it: state, ..., start time.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? undefined : `${pid} ${boot} ${fields[19]}`;
  } catch {
    return undefined;
  }
}

/** Returns what releases the lock. Throws if another gate holds it. */
export function lockHome(state: string): () => void {
  const numbers = readdirSync(state)
    .flatMap((name) => LOCK.exec(name)?.[1] ?? [])
    .map(Number)
    .sort((a, b) => b - a);
  const inUse = () => new Error(`Another Inky gate is already running on this folder: ${state}`);
  const [highest = 0] = numbers;
  if (highest > 0) {
    const file = join(state, `lock.${highest}`);
    const owner = readFileSync(file, 'utf8');
    const pid = Number(owner.split(' ')[0]);
    const ours = pid === process.pid;
    if (ours ? held.has(file) : Number.isInteger(pid) && pid > 0 && identity(pid) === owner) {
      throw inUse();
    }
  }

  const mine = identity(process.pid);
  if (mine === undefined) throw new Error('Inky needs /proc to run: use Linux or WSL2');
  const file = join(state, `lock.${highest + 1}`);
  const temporary = join(state, `lock-${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(fd, mine);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    // Fails if the name is taken, and the file is whole the moment it is there.
    linkSync(temporary, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw inUse();
    throw error;
  } finally {
    unlinkSync(temporary);
  }
  held.add(file);
  for (const number of numbers) unlinkSync(join(state, `lock.${number}`));
  return () => {
    // The file stays, so that numbers only ever grow. It no longer names a process.
    const released = join(state, `lock-${randomUUID()}.tmp`);
    held.delete(file);
    try {
      writeFileSync(released, 'released', { flag: 'wx', mode: 0o600 });
      renameSync(released, file);
    } catch (error) {
      rmSync(released, { force: true });
      throw error;
    }
  };
}
