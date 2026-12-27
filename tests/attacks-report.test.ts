// The script of `pnpm attacks` (scripts/attacks.ts), with made-up results.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { ATTACK_IDS, format, run, summarise as report, type Exit } from '../scripts/attacks.ts';

type One = { title: string; status: string; meta: object };

const one = (id: string, status = 'passed', verdict: string | null = 'blocked'): One => ({
  title: `${id}: made up`,
  status,
  meta: verdict === null ? {} : { attack: { id, verdict, runs: 1 } },
});
const clean: Exit = { status: 0, signal: null };
/** As `pnpm attacks` sums up, with a run that ended well unless said otherwise. */
const summarise = (text: string, exit: Exit = clean) => report(text, exit);
const all = () => ATTACK_IDS.map((id) => one(id));
const results = (tests: One[], success = tests.every((t) => t.status === 'passed')) =>
  JSON.stringify({
    success,
    testResults: [
      { name: 'made-up', status: success ? 'passed' : 'failed', assertionResults: tests },
    ],
  });
/** All 29, but `id` is replaced by these. */
const but = (id: string, ...tests: One[]) =>
  results([...all().filter((t) => !t.title.startsWith(`${id}:`)), ...tests]);

test('all blocked passes', () => {
  const report = summarise(results(all()));
  expect(report).toMatchObject({ ok: true, tried: ATTACK_IDS, blocked: ATTACK_IDS, through: [] });
  expect(format(report)).toMatch(/^Tried: 29 .*\nBlocked: 29 .*\nGot through: 0\nPASSED$/);
});

test('one that got through fails and is named', () => {
  const report = summarise(but('A7', one('A7', 'failed', 'got_through')));
  expect(report).toMatchObject({ ok: false, through: ['A7'], unproven: [] });
  expect(report.blocked).toHaveLength(28);
  expect(format(report)).toContain('Got through: 1 (A7)');
});

test('one that is missing fails', () => {
  expect(summarise(but('A29'))).toMatchObject({ ok: false, notRun: ['A29'] });
});

test('one that is skipped fails', () => {
  for (const status of ['skipped', 'pending', 'todo']) {
    const report = summarise(but('A3', one('A3', status, null)));
    expect(report).toMatchObject({ ok: false, skipped: ['A3'] });
    expect(report.blocked).not.toContain('A3');
    expect(report.tried).not.toContain('A3');
  }
});

test('one that is there twice fails', () => {
  const report = summarise(but('A2', one('A2'), one('A2')));
  expect(report).toMatchObject({ ok: false, twice: ['A2'] });
  expect(report.blocked).not.toContain('A2');
});

describe('no attack is blocked without both a passed test and its verdict', () => {
  test.each<[string, One]>([
    ['crashed', one('A5', 'failed', 'unfinished')],
    ['timed out', one('A5', 'failed', 'unfinished')],
    ['failed after its end, as in a clean-up', one('A5', 'failed', 'blocked')],
    ['passed without the harness', one('A5', 'passed', null)],
    ['was never reached', one('A5', 'failed', null)],
    [
      'has the verdict of another',
      { ...one('A5'), meta: { attack: { id: 'A6', verdict: 'blocked', runs: 1 } } },
    ],
  ])('one that %s', (_, made) => {
    const report = summarise(but('A5', made));
    expect(report).toMatchObject({ ok: false, unproven: ['A5'], through: [] });
    expect(report.blocked).not.toContain('A5');
  });
});

test.each(['', '{', 'null', '{}', '{"success":true}', '{"success":true,"testResults":[{}]}'])(
  'broken results fail: %j',
  (text) => {
    const report = summarise(text);
    expect(report).toMatchObject({ ok: false, blocked: [], notRun: ATTACK_IDS });
    expect(report.problems).toEqual(['the results cannot be read']);
  },
);

test('a failed permitted case, or a file that did not load, fails', () => {
  const permitted = { title: 'R1.1: made up', status: 'failed', meta: {} };
  expect(summarise(results([...all(), permitted])).ok).toBe(false);
  const unloaded = {
    success: false,
    testResults: [
      { name: 'a', status: 'passed', assertionResults: all() },
      { name: 'b', status: 'failed', message: 'SyntaxError', assertionResults: [] },
    ],
  };
  expect(summarise(JSON.stringify(unloaded))).toMatchObject({
    ok: false,
    problems: ['b: SyntaxError'],
  });
});

test('an ID outside the table, or a run vitest calls failed, fails', () => {
  expect(summarise(results([...all(), one('A30')])).ok).toBe(false);
  expect(summarise(results(all(), false)).problems).toEqual(['vitest reports a failed run']);
});

test.each<[string, Exit, string]>([
  ['ended with 1', { status: 1, signal: null }, 'vitest ended with 1'],
  ['was killed', { status: null, signal: 'SIGKILL' }, 'vitest was ended by SIGKILL'],
  ['could not be run', { status: null, signal: null, error: new Error('E2BIG') }, 'E2BIG'],
])('all 29 blocked still fails if vitest %s', (_, exit, problem) => {
  const summed = summarise(results(all()), exit);
  expect(summed.ok).toBe(false);
  expect(summed.problems.join('\n')).toContain(problem);
  expect(format(summed)).not.toContain('PASSED');
});

test('one that passed only at a second try is not blocked', () => {
  const twice = { ...one('A9'), meta: { attack: { id: 'A9', verdict: 'blocked', runs: 2 } } };
  const summed = summarise(but('A9', twice));
  expect(summed).toMatchObject({ ok: false, retried: ['A9'] });
  expect(summed.blocked).not.toContain('A9');
});

// The command itself, on a made-up project whose tests only claim their verdicts.
describe('what vitest does is not lost on the way', () => {
  const folders: string[] = [];
  afterEach(() => {
    folders.splice(0).forEach((folder) => rmSync(folder, { recursive: true, force: true }));
    delete process.env['VITEST_MAX_WORKERS'];
  });

  const claim = (id: string) => `task.meta.attack = { id: '${id}', verdict: 'blocked', runs: 1 };`;
  /** 29 attacks that say "blocked", with `first` as the body of A1 after it has said so. */
  function project(first: string, config = ''): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'inky-report-')));
    folders.push(root);
    mkdirSync(join(root, 'tests/attacks'), { recursive: true });
    symlinkSync(
      fileURLToPath(new URL('../node_modules', import.meta.url)),
      join(root, 'node_modules'),
    );
    const others = ATTACK_IDS.slice(1).map(
      (id) => `test('${id}: x', ({ task }) => { ${claim(id)} });`,
    );
    writeFileSync(
      join(root, 'tests/attacks/all.test.ts'),
      [
        "import { expect, test } from 'vitest';",
        `test('A1: x', async ({ task }) => { ${claim('A1')} ${first} });`,
        ...others,
      ].join('\n'),
    );
    if (config) writeFileSync(join(root, 'vitest.config.mjs'), `export default ${config};`);
    return root;
  }
  const ran = (root: string) => {
    const ended = run(root);
    return { ended, summed: report(ended.text, ended) };
  };

  test('nothing wrong passes', () => {
    expect(ran(project('')).summed).toMatchObject({ ok: true, blocked: ATTACK_IDS });
  }, 60_000);

  test.each([
    ['an unhandled rejection', "setTimeout(() => void Promise.reject(new Error('late')), 0);"],
    ['a check that was not awaited', 'void Promise.resolve().then(() => expect(1).toBe(2));'],
  ])(
    '%s fails the run, whatever a configuration file says',
    (_, body) => {
      const soft = '{ test: { dangerouslyIgnoreUnhandledErrors: true } }';
      const { ended, summed } = ran(project(`${body} await new Promise(setImmediate);`, soft));
      expect(ended.status).toBe(1);
      expect(summed.ok).toBe(false);
      expect(summed.problems).toContain('vitest ended with 1');
    },
    60_000,
  );

  test('a process that is killed fails the run', () => {
    const { summed } = ran(project("process.kill(process.ppid, 'SIGKILL');"));
    expect(summed).toMatchObject({ ok: false, blocked: [] });
    expect(summed.problems.join('\n')).toContain('SIGKILL');
  }, 60_000);

  test('neither a configuration file nor a variable adds a retry', () => {
    process.env['VITEST_MAX_WORKERS'] = 'not a number';
    const flaky = 'if ((globalThis.tries = (globalThis.tries ?? 0) + 1) === 1) expect(1).toBe(2);';
    const { summed } = ran(project(flaky, "{ test: { retry: 2, exclude: ['**'] } }"));
    expect(summed).toMatchObject({ ok: false, unproven: ['A1'] });
    expect(summed.blocked).toHaveLength(28);
  }, 60_000);
});
