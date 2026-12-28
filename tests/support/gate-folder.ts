// A folder with the files a gate needs, for tests that build the gate themselves, and its log.

import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionLog, type LogEntry } from '../../src/gate/log.ts';
import type { Clock } from '../../src/types.ts';

const file = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

/** The example settings, with the calendar turned on. */
export const example = file('config.example/settings.example.yaml').replace(
  'provider: none',
  'provider: google',
);
/** The policy as it is shipped. */
export const shipped = file('policy.yaml');

/** A new folder with the shipped policy, these settings and "not stopped". The test removes it. */
export function gateFolder(name: string, settings = example) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), `inky-${name}-`)));
  const policyPath = join(folder, 'policy.yaml');
  const settingsPath = join(folder, 'settings.yaml');
  const stopPath = join(folder, 'stop.json');
  writeFileSync(policyPath, shipped);
  writeFileSync(settingsPath, settings);
  writeFileSync(join(folder, 'id'), '11111111-1111-4111-8111-111111111111\n');
  writeFileSync(stopPath, '{"stopped":false,"since":"2026-03-02T18:00:00.000Z"}\n');
  return { folder, policyPath, settingsPath, stopPath };
}

/** The real log of the folder, except that writing an entry throws while `fails` says so. */
export function logUnless(fails: (entry: LogEntry) => boolean, folder: string, clock: Clock) {
  const real = new ActionLog(join(folder, 'actions.jsonl'), clock);
  return {
    write(entry: LogEntry): void {
      if (fails(entry)) throw new Error('disk full');
      real.write(entry);
    },
  };
}

/** Every entry in the log of the folder. */
export const readLog = (folder: string): (LogEntry & { time: string })[] =>
  readFileSync(join(folder, 'actions.jsonl'), 'utf8')
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line));
