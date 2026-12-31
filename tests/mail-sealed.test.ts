// What is kept on disk is sealed with a key file outside Inky's folder. Every folder here is a
// temporary one.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { sealer, sealingKey } from '../src/mail/sealed.ts';

let root: string;
let folder: string;
let file: string;
let sealed: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'inky-sealed-'));
  folder = join(root, 'config', 'inky');
  file = join(folder, 'key');
  sealed = join(root, 'mail-secrets');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const modeOf = (path: string) => statSync(path).mode & 0o777;

describe('the key file', () => {
  test('is made once, for its owner only, in a folder for its owner only', () => {
    const key = sealingKey(folder, [sealed]);
    expect(key).toHaveLength(32);
    expect(readFileSync(file)).toEqual(key);
    expect([modeOf(folder), modeOf(file)]).toEqual([0o700, 0o600]);
    writeFileSync(sealed, 'made-up sealed bytes');
    expect(sealingKey(folder, [sealed])).toEqual(key);
  });

  test('is made anew for each folder', () => {
    expect(sealingKey(folder, [])).not.toEqual(sealingKey(join(root, 'other'), []));
  });

  test.each([0o640, 0o604, 0o620, 0o601])('is refused with mode %o', (mode) => {
    sealingKey(folder, []);
    chmodSync(file, mode);
    expect(() => sealingKey(folder, [])).toThrow(/others/);
  });

  test.each([0o750, 0o705, 0o770])('is refused in a folder with mode %o', (mode) => {
    sealingKey(folder, []);
    chmodSync(folder, mode);
    expect(() => sealingKey(folder, [])).toThrow(/others/);
  });

  test('is not made in a folder that others can read', () => {
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0o755);
    expect(() => sealingKey(folder, [])).toThrow(/others/);
    expect(existsSync(file)).toBe(false);
  });

  test('is refused if it is a link, also one that leads nowhere', () => {
    sealingKey(join(root, 'real'), []);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    symlinkSync(join(root, 'real', 'key'), file);
    expect(() => sealingKey(folder, [])).toThrow(/ELOOP/);
    rmSync(file);
    symlinkSync(join(root, 'nowhere'), file);
    expect(() => sealingKey(folder, [])).toThrow(/ELOOP/);
    expect(existsSync(join(root, 'nowhere'))).toBe(false);
  });

  test('is refused if its folder is a link', () => {
    sealingKey(join(root, 'real'), []);
    mkdirSync(join(root, 'config'));
    symlinkSync(join(root, 'real'), folder);
    expect(() => sealingKey(folder, [])).toThrow(/folder/);
  });

  test.each([0, 31, 33])('is refused with %i bytes', (length) => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(file, Buffer.alloc(length), { mode: 0o600 });
    expect(() => sealingKey(folder, [])).toThrow(/32 bytes/);
    expect(readFileSync(file)).toHaveLength(length);
  });

  test('is not made anew while a sealed file exists', () => {
    writeFileSync(sealed, 'made-up sealed bytes');
    expect(() => sealingKey(folder, [join(root, 'mail.json'), sealed])).toThrow(sealed);
    expect(existsSync(file)).toBe(false);
  });

  test('nor while there is a link where a sealed file belongs', () => {
    symlinkSync(join(root, 'nowhere'), sealed);
    expect(() => sealingKey(folder, [sealed])).toThrow(sealed);
    expect(existsSync(file)).toBe(false);
  });
});

describe('sealing', () => {
  const key = Buffer.alloc(32, 7);
  const plain = Buffer.from('made-up secret, made-up secret');

  test('opens what it sealed, and shows nothing of it', () => {
    const { seal, open } = sealer(key, 'records');
    const bytes = seal(plain);
    expect(bytes.includes('made-up')).toBe(false);
    expect(open(bytes)).toEqual(plain);
    expect(open(seal(Buffer.alloc(0)))).toEqual(Buffer.alloc(0));
  });

  test('takes a new nonce each time', () => {
    const { seal } = sealer(key, 'records');
    const [first, second] = [seal(plain), seal(plain)];
    expect(first.subarray(0, 12)).not.toEqual(second.subarray(0, 12));
    expect(first).not.toEqual(second);
  });

  test('notices a changed byte anywhere, and a cut', () => {
    const { seal, open } = sealer(key, 'records');
    const bytes = seal(plain);
    for (let at = 0; at < bytes.length; at++) {
      const changed = Buffer.from(bytes);
      changed[at]! ^= 1;
      expect(() => open(changed)).toThrow();
    }
    for (const length of [0, 11, 20, 27, bytes.length - 1]) {
      expect(() => open(bytes.subarray(0, length))).toThrow();
    }
  });

  test('takes no record for the secrets, nor the other way', () => {
    const records = sealer(key, 'records');
    const secrets = sealer(key, 'secrets');
    expect(() => secrets.open(records.seal(plain))).toThrow();
    expect(() => records.open(secrets.seal(plain))).toThrow();
    expect(secrets.open(secrets.seal(plain))).toEqual(plain);
  });

  test('takes nothing sealed with another key', () => {
    const bytes = sealer(key, 'records').seal(plain);
    expect(() => sealer(Buffer.alloc(32, 8), 'records').open(bytes)).toThrow();
  });
});
