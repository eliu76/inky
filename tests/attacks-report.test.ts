// The script of `pnpm attacks` (scripts/attacks.ts), with made-up results.

import { describe, expect, test } from 'vitest';
import { ATTACK_IDS, format, summarise } from '../scripts/attacks.ts';

type One = { title: string; status: string; meta: object };

const one = (id: string, status = 'passed', verdict: string | null = 'blocked'): One => ({
  title: `${id}: made up`,
  status,
  meta: verdict === null ? {} : { attack: { id, verdict } },
});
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
      { ...one('A5'), meta: { attack: { id: 'A6', verdict: 'blocked' } } },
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
