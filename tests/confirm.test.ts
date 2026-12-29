// The confirm command (R35.4): it records only on a typed "yes", with the limit in the code and
// nothing changed meanwhile. Every folder here is made up, and no real terminal is asked.

import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import { lockHome } from '../src/home-lock.ts';
import { init, layout } from '../src/main.ts';
import { check } from '../src/tool-limit/check.ts';
import { confirm } from '../src/tool-limit/confirm.ts';
import { REASONS } from '../src/tool-limit/types.ts';

const LIMITED = 'tools: [],\nstrictMcpConfig: true,\nsettingSources: [],\n';
/** Stands for the patched db/messages-out.ts: among all that the patch adds is what goes there. */
const GUARDED = readFileSync(
  new URL('../nanoclaw/patches/limit-tools.patch', import.meta.url),
  'utf8',
)
  .split('\n')
  .filter((line) => /^\+(?!\+\+)/.test(line))
  .map((line) => line.slice(1))
  .join('\n');

let root: string;
let nanoclaw: string;
let code: string;
let recordPath: string;
let said: string[];
let asked: string[];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'inky-confirm-')));
  nanoclaw = join(root, 'nanoclaw');
  code = join(nanoclaw, 'container/agent-runner/src');
  recordPath = join(root, 'nanoclaw.json');
  mkdirSync(join(code, 'providers'), { recursive: true });
  writeFileSync(join(code, 'providers/claude.ts'), LIMITED);
  mkdirSync(join(code, 'db'));
  writeFileSync(join(code, 'db/messages-out.ts'), GUARDED);
  said = [];
  asked = [];
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

/** `meanwhile` is what happens while the question waits for its answer. */
const give = (answer: string, meanwhile?: () => void) =>
  confirm({
    nanoclaw,
    recordPath,
    clock: new FakeClock(),
    ask: async (question) => {
      asked.push(question);
      meanwhile?.();
      return answer;
    },
    say: (line) => said.push(line),
  });

const record = () => readFileSync(recordPath, 'utf8');
const lastSaid = () => said.at(-1);
const update = () => writeFileSync(join(code, 'index.ts'), 'start();\n');

test('records the shown code only after a typed "yes"', async () => {
  expect(await give('yes\n')).toBe(true);
  expect(said).toContain(`NanoClaw's folder: ${nanoclaw}`);
  expect(asked).toEqual([expect.stringContaining('step 8')]);
  expect(await check({ recordPath })()).toEqual({ result: 'in_place' });
  expect(JSON.parse(record()).codeFolder).toBe(code);

  const old = record();
  update();
  for (const answer of ['', '\n', 'y\n', 'YES\n', 'no\n', 'yes please\n']) {
    expect(await give(answer)).toBe(false);
    expect(lastSaid()).toBe('Nothing was recorded. The answer was not "yes".');
    expect(record()).toBe(old);
  }
});

test('without the limit, or unable to read the code, it does not even ask', async () => {
  await give('yes');
  const old = record();
  asked = [];

  symlinkSync(recordPath, join(code, 'link'));
  expect(await give('yes')).toBe(false);
  expect(lastSaid()).toContain(REASONS.code_unreadable);
  writeFileSync(join(code, 'providers/claude.ts'), 'query();\n');
  expect(await give('yes')).toBe(false);
  expect(lastSaid()).toContain(REASONS.code_no_limit);
  rmSync(nanoclaw, { recursive: true });
  expect(await give('yes')).toBe(false);
  expect(lastSaid()).toContain(REASONS.code_unreadable);

  expect(asked).toEqual([]);
  expect(record()).toBe(old);
});

test('what changes while it waits for the answer is not recorded', async () => {
  await give('yes');
  const old = record();
  const during = async (change: () => void, why: string) => {
    expect(await give('yes', change)).toBe(false);
    expect(lastSaid()).toContain(why);
    expect(record()).toBe(old);
  };
  const claude = join(code, 'providers/claude.ts');

  await during(update, 'changed while I waited');
  await during(() => writeFileSync(claude, 'query();\n'), REASONS.code_no_limit);
  writeFileSync(claude, LIMITED);
  // The same bytes, in another place.
  await during(() => {
    renameSync(code, join(root, 'moved'));
    symlinkSync(join(root, 'moved'), code);
  }, 'changed while I waited');
  await during(() => rmSync(join(root, 'moved'), { recursive: true }), REASONS.code_unreadable);
});

test('a record that cannot be saved is not called saved', async () => {
  mkdirSync(recordPath);
  expect(await give('yes')).toBe(false);
  expect(lastSaid()).toMatch(/^The record may not be saved \(E\w+\)/);
});

test('the command: no piped answer, ~/nanoclaw by default, also while a gate runs', async () => {
  const home = join(root, 'inky');
  // A file as the input: unlike a pipe of Node, it could also be read through /dev/stdin.
  const answer = join(root, 'answer');
  writeFileSync(answer, 'yes\n');
  // In a session of its own the process has no terminal, whoever runs the tests.
  const run = (...args: string[]) =>
    new Promise<{ status: number | null; output: string }>((done) => {
      const input = openSync(answer, 'r');
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'confirm', ...args],
        { detached: true, env: { HOME: root, INKY_HOME: home }, stdio: [input, 'pipe', 'pipe'] },
      );
      let output = '';
      closeSync(input);
      child.stdout!.on('data', (data) => (output += data));
      child.stderr!.on('data', (data) => (output += data));
      child.on('close', (status) => done({ status, output }));
    });

  expect((await run()).output).toContain('Run "pnpm run init" first.');

  init(home);
  const release = lockHome(layout(home).folders.state);
  for (const args of [[], ['--', nanoclaw]]) {
    const { status, output } = await run(...args);
    expect(output).toContain(`NanoClaw's folder: ${nanoclaw}\n`);
    expect(output).toContain('run this command yourself in a terminal window');
    expect(status).toBe(1);
  }
  expect((await run(nanoclaw, 'more')).output).toContain('Give one folder');
  expect(existsSync(layout(home).nanoclaw)).toBe(false);
  release();
});
