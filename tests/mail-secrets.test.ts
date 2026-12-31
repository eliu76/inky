// `pnpm run mail-secrets`: four values typed unseen and saved sealed, and what Inky makes of them
// at a start. Each test tries to get a value shown, half saved or lost.

import { execFile, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { inspect, promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import { init, layout, mailSecrets } from '../src/main.ts';
import { loadMail, type MailSecrets } from '../src/mail/secrets.ts';
import { typedUnseen, type Terminal } from '../src/terminal.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const VALUES: MailSecrets = {
  clientId: 'made-up-id.apps.example.com',
  clientSecret: 'made-up-client-secret',
  refreshToken: `1//made-up-refresh-${'r'.repeat(300)}`,
  apiKey: 'made-up-api-key',
};
const PROMPTS = [
  'Google client ID: ',
  'Google client secret: ',
  'Google refresh token: ',
  'Anthropic API key: ',
];

let root: string;
let home: string;
let keys: string;
let said: string[];
let asked: string[];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'inky-secrets-')));
  home = join(root, 'inky');
  keys = join(root, 'keys');
  said = [];
  asked = [];
  init(home, new FakeClock());
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const file = () => join(layout(home).folders.state, 'mail-secrets');

function terminal(typed: string[] | Error, answer = 'yes\n'): Terminal {
  return {
    ask: async (question) => {
      asked.push(question);
      return answer;
    },
    unseen: async (questions) => {
      asked.push(...questions);
      if (typed instanceof Error) throw typed;
      return typed;
    },
  };
}

const run = (typed: string[] | Error = Object.values(VALUES), answer?: string) =>
  mailSecrets(home, keys, terminal(typed, answer), (line) => said.push(line));
const load = () => loadMail(layout(home).folders.state, keys);

describe('saving', () => {
  test('asks for the four values and saves them sealed, for its owner only', async () => {
    await run(Object.values(VALUES).map((value) => ` ${value} `));
    expect(asked).toEqual(PROMPTS);
    expect(load().secrets).toEqual(VALUES);
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(statSync(join(keys, 'key')).mode & 0o777).toBe(0o600);
    expect(readFileSync(file()).includes('made-up')).toBe(false);
    for (const value of Object.values(VALUES)) expect(said.join('\n')).not.toContain(value);
    expect(said.join('\n')).toContain(file());
    expect(readdirSync(layout(home).folders.state).filter((name) => /tmp/.test(name))).toEqual([]);
  });

  test.each(['', 'two words', 'bad\u001b[A', 'x'.repeat(4097)])(
    'a value that no key has (%#) saves nothing, and is not repeated',
    async (bad) => {
      await run();
      const before = readFileSync(file());
      const values = Object.values(VALUES);
      values[2] = bad;
      const error = await run(values).catch((thrown: Error) => thrown);
      expect(String(error)).toContain('Google refresh token');
      expect(String(error)).toContain('Nothing was saved');
      if (bad) expect(inspect(error)).not.toContain(bad);
      expect(readFileSync(file())).toEqual(before);
    },
  );

  test('broken off saves nothing and makes no key', async () => {
    await expect(run(new Error('Broken off.'))).rejects.toThrow('Broken off.');
    expect(existsSync(file())).toBe(false);
    expect(existsSync(keys)).toBe(false);
  });

  test.each(['no\n', '\n', 'y\n', 'nope yes\n'])(
    'asks before it replaces, and "%j" keeps what is saved',
    async (answer) => {
      await run();
      const before = readFileSync(file());
      asked = [];
      await run(['a', 'b', 'c', 'd'], answer);
      expect(asked).toEqual([expect.stringContaining('Replace')]);
      expect(readFileSync(file())).toEqual(before);
    },
  );

  test('"yes" replaces', async () => {
    await run();
    await run(['a', 'b', 'c', 'd']);
    expect(load().secrets).toEqual({
      clientId: 'a',
      clientSecret: 'b',
      refreshToken: 'c',
      apiKey: 'd',
    });
  });

  test('takes no argument, and repeats none', async () => {
    const env = { PATH: process.env['PATH'], HOME: root, INKY_HOME: home };
    const failed = await promisify(execFile)(
      process.execPath,
      [MAIN, 'mail-secrets', 'made-up-api-key'],
      { env },
    ).catch((error: { stderr: string; stdout: string }) => error);
    expect(failed.stderr).toContain('no arguments');
    expect(failed.stderr + failed.stdout).not.toContain('made-up-api-key');
    expect(existsSync(file())).toBe(false);
  });

  test('takes nothing that is piped in, and asks nothing then', async () => {
    await run();
    const before = readFileSync(file());
    const env = { PATH: process.env['PATH'], HOME: root, INKY_HOME: home };
    const running = promisify(execFile)(process.execPath, [MAIN, 'mail-secrets'], { env });
    running.child.stdin!.end('yes\nmade-up-piped\nb\nc\nd\n');
    const failed = await running.catch((error: { stderr: string; stdout: string }) => error);
    expect(failed.stderr).toBe(
      'Type the values at a terminal: nothing can be piped in. Nothing was saved.\n',
    );
    expect(failed.stdout).toBe('');
    expect(readFileSync(file())).toEqual(before);
  });

  // `script` gives the program a terminal of its own. Its arguments are those of Linux.
  test.runIf(process.platform === 'linux')(
    'at a terminal: shows nothing typed, saves it whole and ends by itself',
    async () => {
      const env = { PATH: process.env['PATH'], HOME: root, INKY_HOME: home, SHELL: '/bin/sh' };
      const command = `'${process.execPath}' '${MAIN}' mail-secrets`;
      const child = spawn('script', ['-qec', command, '/dev/null'], { env });
      let shown = '';
      let asked = 0;
      const values = Object.values(VALUES);
      child.stdout.on('data', (data: Buffer) => {
        shown += data.toString();
        // Only once asked: before that the terminal still echoes.
        if (asked < values.length && shown.includes(PROMPTS[asked]!)) {
          child.stdin.write(`${values[asked++]}\r`);
        }
      });
      try {
        const code = await new Promise((resolve) => child.on('close', resolve));
        expect(code).toBe(0);
      } finally {
        child.kill('SIGKILL');
      }
      for (const value of values) expect(shown).not.toContain(value);
      expect(shown).toContain('Saved, sealed');
      expect(loadMail(layout(home).folders.state, join(root, '.config', 'inky')).secrets).toEqual(
        VALUES,
      );
    },
  );
});

describe('what a start makes of it', () => {
  test('nothing saved: names all four, and makes no key folder', () => {
    expect(load).toThrow(
      'there is no Google client ID, Google client secret, Google refresh token, Anthropic API key. Add them with "pnpm run mail-secrets"',
    );
    expect(existsSync(keys)).toBe(false);
  });

  test.each<[string, () => void, string]>([
    ['the key is gone', () => rmSync(join(keys, 'key')), 'is gone'],
    ['others can use the key', () => chmodSync(join(keys, 'key'), 0o644), 'others can use'],
    ['the file is damaged', () => writeFileSync(file(), 'made-up-api-key'), 'cannot be opened'],
    ['the file is too large', () => writeFileSync(file(), 'x'.repeat(100_000)), 'cannot be opened'],
    [
      'the file is a link',
      () => {
        rmSync(file());
        symlinkSync(join(keys, 'key'), file());
      },
      'cannot be opened',
    ],
  ])('%s: says so without a value', async (_, breakIt, words) => {
    await run();
    breakIt();
    expect(load).toThrow(words);
    expect(load).not.toThrow(/made-up-(api|client|refresh)/);
  });
});

describe('what is typed unseen', () => {
  function typing() {
    const raw: boolean[] = [];
    const input = Object.assign(new PassThrough(), {
      setRawMode: (on: boolean) => void raw.push(on),
    });
    let shown = '';
    const read = () => typedUnseen(input, (text) => void (shown += text), ['A: ', 'B: ']);
    return { input, raw, read, shown: () => shown };
  }

  /** Hands over each piece only when the one before it is read. */
  async function inPieces(input: PassThrough, pieces: string[]) {
    for (const piece of pieces) {
      input.write(piece);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  test('is taken whole, however long, and only the questions are shown', async () => {
    const { input, raw, read, shown } = typing();
    const long = 'k'.repeat(3000);
    const all = read();
    input.write(long.slice(0, 1000));
    input.write(`${long.slice(1000)}\r\nxy\u007fz\r`);
    expect(await all).toEqual([long, 'xz']);
    expect(shown()).toBe('A: \r\nB: \r\n');
    expect(raw).toEqual([true, false]);
    expect(input.destroyed).toBe(false);
  });

  test('pasted in many pieces is one value, a line end in two pieces one end', async () => {
    const { input, read } = typing();
    const long = `1//${'k'.repeat(4000)}`;
    const all = read();
    await inPieces(input, [...long.match(/.{1,97}/g)!, '\r', '\nb\b c\r']);
    expect(await all).toEqual([long, ' c']);
  });

  test.each<[string, string[]]>([
    ['around a value', ['\u001b[200~one\u001b[201~\r\u001b[200~two\u001b[201~\r']],
    ['cut into pieces', ['\u001b', '[20', '0~one\u001b[201', '~\rtw', 'o\r']],
    ['with the line end inside', ['\u001b[200~one\r\u001b[201~', '\u001b[200~two\r']],
  ])('what a terminal puts around a paste is taken off: %s', async (_, pieces) => {
    const { input, read } = typing();
    const all = read();
    await inPieces(input, pieces);
    expect(await all).toEqual(['one', 'two']);
  });

  test.each([
    '\u001b[A',
    '\u001b[3~',
    '\u001b[200',
    '\u001b]0;x\u0007',
    '\u009b200~',
    '\t',
    '\u001a',
  ])('another control sequence (%j) is refused, not saved unseen', async (sequence) => {
    const { input, read } = typing();
    const unseen = () => {
      const all = read();
      input.write(`made-up${sequence}value\rb\r`);
      return all;
    };
    const saving = mailSecrets(home, keys, { ask: async () => '', unseen }, () => {});
    await expect(saving).rejects.toThrow('has a character that no key or token has');
    expect(existsSync(file())).toBe(false);
  });

  test.each(['\u0003', '\u0004'])(
    'broken off (%j) at the last value saves nothing',
    async (key) => {
      const input = Object.assign(new PassThrough(), { setRawMode: () => {} });
      const unseen = (questions: string[]) => {
        const all = typedUnseen(input, () => {}, questions);
        input.write(`a\rb\rc\rmade-up${key}`);
        return all;
      };
      const saving = mailSecrets(home, keys, { ask: async () => '', unseen }, () => {});
      await expect(saving).rejects.toThrow('Broken off. Nothing was saved.');
      expect(existsSync(file())).toBe(false);
      expect(existsSync(keys)).toBe(false);
    },
  );

  test('an error of the terminal gives the echo back', async () => {
    const { input, raw, read } = typing();
    const all = read();
    input.destroy(new Error('read failed'));
    await expect(all).rejects.toThrow('read failed');
    expect(raw).toEqual([true, false]);
  });

  test('a question that cannot be shown gives the echo back', async () => {
    const { input, raw } = typing();
    const show = () => {
      throw new Error('write failed');
    };
    await expect(typedUnseen(input, show, ['A: '])).rejects.toThrow('write failed');
    expect(raw).toEqual([true, false]);
  });

  test('Ctrl-U empties the line', async () => {
    const { input, read } = typing();
    const all = read();
    input.write('oops\u0015a\nb\n');
    expect(await all).toEqual(['a', 'b']);
  });

  test.each(['\u0003', '\u0004', undefined])(
    'broken off (%j) throws without what was typed, and echoes again',
    async (key) => {
      const { input, raw, read, shown } = typing();
      const all = read();
      input.write('made-up-half');
      if (key) input.write(key);
      else input.end();
      await expect(all).rejects.toThrow(/^(Broken off|The terminal closed)\. Nothing was saved\.$/);
      expect(shown()).toBe('A: ');
      expect(raw).toEqual([true, false]);
    },
  );
});
