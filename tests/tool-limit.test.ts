// The look at NanoClaw's code (I2): in place only if the confirmed code, with the limit in it, is
// still there. Every folder here is made up.

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  promises,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { check } from '../src/tool-limit/check.ts';
import { codeFingerprint } from '../src/tool-limit/fingerprint.ts';
import { writeRecord } from '../src/tool-limit/record.ts';
import type { Verdict } from '../src/tool-limit/types.ts';

const patch = readFileSync(
  new URL('../nanoclaw/patches/limit-tools.patch', import.meta.url),
  'utf8',
);
/** All that the patch adds to a file of NanoClaw's: here a stand-in for the patched file. */
const addedTo = (file: string) =>
  patch
    .split(/^diff --git /m)
    .find((part) => part.startsWith(`a/container/agent-runner/src/${file} `))!
    .split('\n')
    .filter((line) => /^\+(?!\+\+)/.test(line))
    .map((line) => line.slice(1));
const added = addedTo('providers/claude.ts');
const limited = added.join('\n');
const guarded = addedTo('db/messages-out.ts').join('\n');

const IN_PLACE: Verdict = { result: 'in_place' };
const LOST: Verdict = { result: 'lost', reason: 'code_no_limit' };
const unknown = (reason: string) => ({ result: 'unknown', reason });

let root: string;
let code: string;
let recordPath: string;

const put = (name: string, text: string, folder = code) => {
  mkdirSync(dirname(join(folder, name)), { recursive: true });
  writeFileSync(join(folder, name), text);
};

const look = () => check({ recordPath })();

const hashOf = async (folder: string) => (await codeFingerprint(folder))!.code;

async function confirm(): Promise<void> {
  writeRecord(recordPath, {
    version: 1,
    codeFolder: code,
    code: await hashOf(code),
    confirmedAt: '2026-12-28T10:00:00.000Z',
  });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'inky-limit-')));
  code = join(root, 'code');
  recordPath = join(root, 'nanoclaw.json');
  put('index.ts', 'start();\n');
  put('providers/claude.ts', limited);
  put('db/messages-out.ts', guarded);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test('in place only with a sound record of this code', async () => {
  expect(await look()).toEqual(unknown('not_confirmed'));

  await confirm();
  expect(await look()).toEqual(IN_PLACE);

  const good = readFileSync(recordPath, 'utf8');
  for (const damaged of [
    '',
    good.slice(0, -5),
    good.replace('"version":1', '"version":2'),
    good.replace('{', '{"more":1,'),
    good + ' '.repeat(4096),
  ]) {
    writeFileSync(recordPath, damaged);
    expect(await look()).toEqual(unknown('record_damaged'));
  }
  rmSync(recordPath);
  writeFileSync(join(root, 'elsewhere'), good);
  symlinkSync(join(root, 'elsewhere'), recordPath);
  expect(await look()).toEqual(unknown('record_damaged'));

  rmSync(recordPath);
  await confirm();
  put('index.ts', 'start(); // updated\n');
  expect(await look()).toEqual(unknown('code_changed'));
});

test.each(['tools: [],', 'strictMcpConfig: true,', 'settingSources: [],'])(
  'without the line "%s" of the patch the limit is lost',
  async (line) => {
    expect(added.map((one) => one.trim())).toContain(line);
    await confirm();

    put('providers/claude.ts', limited.replace(line, `// ${line}`));
    expect(await look()).toEqual(LOST);

    put('index.ts', 'start(); // updated\n');
    expect(await look()).toEqual(LOST);

    rmSync(join(code, 'providers/claude.ts'));
    expect(await look()).toEqual(LOST);
  },
);

const call =
  "content: msg.kind === 'system' ? decorateContent(msg) : withoutAddresses(msg.content),";

test.each([
  ['the call taken out', () => guarded.replace(call, 'content: decorateContent(msg),')],
  ['the call commented out', () => guarded.replace(call, `// ${call}`)],
  ['the function emptied', () => guarded.replace(/return \([^]*?\n {2}\);/, 'return text;')],
  ['a return put in front', () => guarded.replace('  return (', '  return text;\n  return (')],
  ['one rule taken out', () => guarded.replace(".replace(/</g, '‹')", '')],
  [
    'the caller emptied',
    () => guarded.replace('return JSON.stringify(', 'return content || JSON.stringify('),
  ],
  ['the whole patch taken out', () => 'export function writeMessageOut() {}\n'],
])('with %s the limit is lost', async (_, changed) => {
  expect(changed()).not.toBe(guarded);
  await confirm();

  put('db/messages-out.ts', changed());
  expect(await look()).toEqual(LOST);

  // Also where the folder cannot be read in full.
  symlinkSync(join(code, 'index.ts'), join(code, 'extra'));
  expect(await look()).toEqual(LOST);
  rmSync(join(code, 'db'), { recursive: true });
  expect(await look()).toEqual(LOST);
});

test('a messages file that cannot be read says nothing about the limit', async () => {
  await confirm();
  rmSync(join(code, 'db'), { recursive: true });
  put('messages-out.ts', 'x\n', join(root, 'other'));
  symlinkSync(join(root, 'other'), join(code, 'db'));
  expect(await look()).toEqual(unknown('code_unreadable'));
});

test('what cannot be read in full is never in place', async () => {
  await confirm();
  const unreadable = unknown('code_unreadable');
  const extra = join(code, 'extra');
  const without = async (make: () => void | Promise<void>) => {
    await make();
    expect(await look()).toStrictEqual(unreadable);
    rmSync(extra, { recursive: true, force: true });
    expect(await look()).toEqual(IN_PLACE);
  };

  await without(() => symlinkSync(join(code, 'index.ts'), extra));
  await without(() => symlinkSync(join(code, 'providers'), extra));
  const socket = createServer();
  await without(() => new Promise<void>((done) => void socket.listen(extra, done)));
  socket.close();
  await without(() => {
    writeFileSync(extra, '');
    truncateSync(extra, 2 * 1024 * 1024 + 1);
  });
  await without(() => {
    for (let at = 0; at < 11; at++) {
      put(`${at}`, '', extra);
      truncateSync(join(extra, `${at}`), 2 * 1024 * 1024);
    }
  });
  await without(() => {
    for (let at = 0; at < 2000; at++) put(`${at}`, '', extra);
  });
  await without(() => void mkdirSync(join(extra, 'a/'.repeat(16)), { recursive: true }));
  // Root reads a file of any mode, so the refusal to open one is made up.
  const denied = Object.assign(new Error(`EACCES ${code}`), { code: 'EACCES' });
  vi.spyOn(promises, 'open').mockRejectedValueOnce(denied);
  expect(await look()).toStrictEqual(unreadable);

  renameSync(code, join(root, 'moved'));
  expect(await look()).toStrictEqual(unreadable);
  symlinkSync(join(root, 'moved'), code);
  expect(await look()).toStrictEqual(unreadable);
});

test('a lost limit wins over a folder that cannot be read in full', async () => {
  await confirm();
  const claude = join(code, 'providers/claude.ts');
  symlinkSync(join(code, 'index.ts'), join(code, 'extra'));
  expect(await look()).toEqual(unknown('code_unreadable'));

  put('providers/claude.ts', 'query();\n');
  expect(await look()).toEqual(LOST);
  rmSync(claude);
  expect(await look()).toEqual(LOST);
  mkdirSync(claude);
  expect(await look()).toEqual(LOST);
  rmSync(join(code, 'providers'), { recursive: true });
  expect(await look()).toEqual(LOST);
  put('providers', '');
  expect(await look()).toEqual(LOST);
  rmSync(join(code, 'providers'));

  // What cannot be read says nothing about the limit.
  put('claude.ts', 'query();\n', join(root, 'other'));
  symlinkSync(join(root, 'other'), join(code, 'providers'));
  expect(await look()).toEqual(unknown('code_unreadable'));
  rmSync(join(code, 'providers'));
  mkdirSync(join(code, 'providers'));
  symlinkSync(join(root, 'other/claude.ts'), claude);
  expect(await look()).toEqual(unknown('code_unreadable'));
  rmSync(claude);
  put('providers/claude.ts', 'query();\n');
  truncateSync(claude, 2 * 1024 * 1024 + 1);
  expect(await look()).toEqual(unknown('code_unreadable'));

  renameSync(code, join(root, 'moved'));
  expect(await look()).toEqual(unknown('code_unreadable'));
});

test('every entry, its name and its bytes are in the fingerprint', async () => {
  const seen = [await hashOf(code)];
  const changed = async () => {
    const now = await hashOf(code);
    expect(seen).not.toContain(now);
    seen.push(now);
  };

  put('new.ts', '');
  await changed();
  put('new.ts', 'a');
  await changed();
  put('new.ts', 'b');
  await changed();
  renameSync(join(code, 'new.ts'), join(code, 'other.ts'));
  await changed();
  mkdirSync(join(code, 'empty'));
  await changed();
  rmSync(join(code, 'index.ts'));
  await changed();

  const one = join(root, 'one');
  const two = join(root, 'two');
  put('a', 'bc', one);
  put('ab', 'c', two);
  expect(await hashOf(one)).not.toBe(await hashOf(two));
});
