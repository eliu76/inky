// What reading email keeps on disk is sealed with AES-256-GCM, under a key in a file of its own
// outside Inky's folder. That protects a copy of the folder or of one file: not a copy of the whole
// disk or home folder, and nothing against a program that runs as the user.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { fstatSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { READ, syncFolder, withFile, writeNew } from '../files.ts';
import type { MailService } from './types.ts';

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** Its errors name files and never hold the key. */
const refuse = (why: string) =>
  new Error(`the key for the sealed mail files cannot be used: ${why}`);

/** Nothing if there is nothing there. A link is not followed. */
function found(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function read(file: string): Buffer {
  return withFile(file, READ, (fd) => {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw refuse(`${file} is not a file`);
    if ((stats.mode & 0o077) !== 0) throw refuse(`others can use ${file}. Its mode must be 600`);
    const key = readFileSync(fd);
    if (key.length !== KEY_BYTES) throw refuse(`${file} does not hold ${KEY_BYTES} bytes`);
    return key;
  });
}

/**
 * The key in `folder`. It is made only if it is not there and neither is any of `sealedFiles`: a new
 * one could not open them.
 */
export function sealingKey(folder: string, sealedFiles: readonly string[]): Buffer {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stats = lstatSync(folder);
  if (!stats.isDirectory()) throw refuse(`${folder} is not a folder`);
  if ((stats.mode & 0o077) !== 0) throw refuse(`others can use ${folder}. Its mode must be 700`);

  const file = join(folder, 'key');
  if (!found(file)) {
    const left = sealedFiles.filter(found);
    if (left.length > 0) {
      throw refuse(
        `${file} is gone. Delete what it sealed and set mail up again: ${left.join(', ')}`,
      );
    }
    writeNew(file, randomBytes(KEY_BYTES));
    syncFolder(file);
  }
  // Refuses a link, also one that leads nowhere.
  return read(file);
}

/** What a sealed file holds: one cannot be put where the other is read. */
export type Purpose = 'records' | 'secrets';

/** A sealed file is the nonce, the tag and the text. */
export function sealer(key: Buffer, purpose: Purpose): Pick<MailService, 'seal' | 'open'> {
  const bound = Buffer.from(`inky mail ${purpose}`);
  return {
    seal(plain) {
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(bound);
      const text = Buffer.concat([cipher.update(plain), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), text]);
    },
    open(sealed) {
      const nonce = sealed.subarray(0, NONCE_BYTES);
      const tag = sealed.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES);
      const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES });
      decipher.setAAD(bound).setAuthTag(tag);
      const text = sealed.subarray(NONCE_BYTES + TAG_BYTES);
      return Buffer.concat([decipher.update(text), decipher.final()]);
    },
  };
}
