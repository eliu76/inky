import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { writeNew } from '../src/files.ts';

let folder: string;
let path: string;

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-files-')));
  path = join(folder, 'file');
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

test('a new file never takes the place of one that is there', () => {
  writeFileSync(path, 'old');
  expect(() => writeNew(path, 'new')).toThrow('EEXIST');
  expect(readFileSync(path, 'utf8')).toBe('old');
});

test('a new file has the rights 0600 whatever the umask is', () => {
  const before = process.umask(0o277);
  try {
    writeNew(path, 'new');
  } finally {
    process.umask(before);
  }
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('a pipe in place of a file is not waited for', () => {
  execFileSync('mkfifo', [path]);
  const files = new URL('../src/files.ts', import.meta.url).href;
  const script = `import { READ, withFile } from ${JSON.stringify(files)};
    withFile(process.argv[1], READ, () => console.log('opened'));`;
  // In a process of its own: one that waited could not be stopped by the test.
  const { stdout } = spawnSync(process.execPath, ['--input-type=module', '-e', script, path], {
    encoding: 'utf8',
    timeout: 10_000,
    killSignal: 'SIGKILL',
  });
  expect(stdout).toBe('opened\n');
});
