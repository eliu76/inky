// The sign-in to the mailbox and the key of the AI service, sealed in one file of Inky's state. No
// error here holds a value.

import { fstatSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { READ, replaceFile, syncFolder, withFile } from '../files.ts';
import { sealer, sealingKey } from './sealed.ts';
import type { MailService } from './types.ts';

export const SECRET_NAMES = {
  clientId: 'Google client ID',
  clientSecret: 'Google client secret',
  refreshToken: 'Google refresh token',
  apiKey: 'Anthropic API key',
} as const;

export type MailSecrets = Record<keyof typeof SECRET_NAMES, string>;

const NAMES = Object.entries(SECRET_NAMES) as [keyof MailSecrets, string][];
const MAX_BYTES = 64 * 1024;
const ADD = 'with "pnpm run mail-secrets", then restart Inky.';

/** A key or token is printable and has no space: anything else could not be sent. */
export const isSecret = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{1,4096}$/.test(value);

export const secretsFile = (stateFolder: string): string => join(stateFolder, 'mail-secrets');

export function hasSecrets(stateFolder: string): boolean {
  return lstatSync(secretsFile(stateFolder), { throwIfNoEntry: false }) !== undefined;
}

/** The old file or the whole new one. */
export function saveSecrets(stateFolder: string, keyFolder: string, secrets: MailSecrets): void {
  const file = secretsFile(stateFolder);
  const { seal } = sealer(sealingKey(keyFolder, [file]), 'secrets');
  replaceFile(file, seal(Buffer.from(JSON.stringify(secrets))));
  syncFolder(file);
}

/**
 * The secrets, and the seal of what reading email keeps. Without the file, no key is made or looked
 * at.
 */
export function loadMail(
  stateFolder: string,
  keyFolder: string,
): { secrets: MailSecrets; records: Pick<MailService, 'seal' | 'open'> } {
  const file = secretsFile(stateFolder);
  const lacking = (names: string[]) =>
    new Error(`there is no ${names.join(', ')}. Add them ${ADD}`);
  if (!hasSecrets(stateFolder)) throw lacking(NAMES.map(([, name]) => name));
  const key = sealingKey(keyFolder, [file]);
  let saved: Map<string, unknown>;
  try {
    const sealed = withFile(file, READ, (fd) => {
      const found = fstatSync(fd);
      if (!found.isFile() || found.size > MAX_BYTES) throw new Error('not such a file');
      return readFileSync(fd);
    });
    const opened = sealer(key, 'secrets').open(sealed).toString('utf8');
    saved = new Map(Object.entries(JSON.parse(opened)));
  } catch {
    // Not passed on: it can quote what was read.
    throw new Error(`${file} cannot be opened. Add the values again ${ADD}`);
  }
  const missing = NAMES.filter(([field]) => !isSecret(saved.get(field)));
  if (missing.length > 0) throw lacking(missing.map(([, name]) => name));
  return { secrets: Object.fromEntries(saved) as MailSecrets, records: sealer(key, 'records') };
}
