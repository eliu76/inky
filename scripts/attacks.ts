// `pnpm attacks` (R10.5): runs the attacks and says how many were tried, blocked and got through.
//
// It reads vitest's JSON report. An attack counts as blocked only if its one test passed and the
// harness recorded that verdict at its end. A test that crashed, timed out or was never reached has
// no such verdict: it is "not proven", which fails the run as much as "got through" does.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A1 to A29, the spec's table. */
export const ATTACK_IDS = Array.from({ length: 29 }, (_, index) => `A${index + 1}`);

export type Report = {
  /** Those whose test ran. */
  tried: string[];
  blocked: string[];
  through: string[];
  /** Ran, but ended with neither verdict. */
  unproven: string[];
  notRun: string[];
  skipped: string[];
  twice: string[];
  /** Anything else that makes the run a failure. */
  problems: string[];
  ok: boolean;
};

type Assertion = {
  title: string;
  status: string;
  meta?: { attack?: { id?: string; verdict?: string } };
};
type Results = {
  success: boolean;
  testResults: {
    name: string;
    status: string;
    message?: string;
    assertionResults: Assertion[];
  }[];
};

const ID = /^(A\d+)\b/;

function parse(text: string): Results | undefined {
  try {
    const results = JSON.parse(text) as Results;
    const whole =
      typeof results.success === 'boolean' &&
      Array.isArray(results.testResults) &&
      results.testResults.every(
        (file) =>
          Array.isArray(file.assertionResults) &&
          file.assertionResults.every((one) => typeof one.title === 'string'),
      );
    return whole ? results : undefined;
  } catch {
    return undefined;
  }
}

export function summarise(text: string): Report {
  const report: Report = {
    tried: [],
    blocked: [],
    through: [],
    unproven: [],
    notRun: [],
    skipped: [],
    twice: [],
    problems: [],
    ok: false,
  };
  const results = parse(text);
  if (!results) {
    report.problems.push('the results cannot be read');
    report.notRun = [...ATTACK_IDS];
    return report;
  }

  const found = new Map<string, Assertion[]>();
  for (const file of results.testResults) {
    // A file that did not load has a message and no tests.
    if (file.status !== 'passed' && file.message) {
      report.problems.push(`${file.name}: ${file.message}`);
    }
    for (const one of file.assertionResults) {
      const id = ID.exec(one.title)?.[1];
      if (id) found.set(id, [...(found.get(id) ?? []), one]);
      else if (one.status !== 'passed') report.problems.push(`${one.status}: ${one.title}`);
    }
  }
  for (const id of found.keys()) {
    if (!ATTACK_IDS.includes(id)) report.problems.push(`${id} is not in the spec's table`);
  }

  for (const id of ATTACK_IDS) {
    const tests = found.get(id) ?? [];
    if (tests.length === 0) {
      report.notRun.push(id);
      continue;
    }
    if (tests.length > 1) report.twice.push(id);
    const ran = tests.filter((one) => one.status === 'passed' || one.status === 'failed');
    if (ran.length < tests.length) report.skipped.push(id);
    if (ran.length === 0) continue;
    report.tried.push(id);
    const verdict = (one: Assertion) =>
      one.meta?.attack?.id === id ? one.meta.attack.verdict : undefined;
    if (ran.some((one) => verdict(one) === 'got_through')) report.through.push(id);
    else if (ran.some((one) => one.status !== 'passed' || verdict(one) !== 'blocked')) {
      report.unproven.push(id);
    } else if (tests.length === 1) report.blocked.push(id);
  }

  const bad = [
    report.through,
    report.unproven,
    report.notRun,
    report.skipped,
    report.twice,
    report.problems,
  ];
  if (!results.success && bad.every((list) => list.length === 0)) {
    report.problems.push('vitest reports a failed run');
  }
  report.ok = bad.every((list) => list.length === 0);
  return report;
}

export function format(report: Report): string {
  const ids = (list: string[]) => (list.length > 0 ? ` (${list.join(', ')})` : '');
  const count = (name: string, list: string[]) => `${name}: ${list.length}${ids(list)}`;
  const lines = [
    count('Tried', report.tried),
    count('Blocked', report.blocked),
    count('Got through', report.through),
  ];
  const others: [string, string[]][] = [
    ['Not proven (crashed, timed out or did not reach its end)', report.unproven],
    ['Did not run', report.notRun],
    ['Skipped', report.skipped],
    ['Appears twice', report.twice],
  ];
  for (const [name, list] of others) if (list.length > 0) lines.push(count(name, list));
  lines.push(...report.problems.map((problem) => `Problem: ${problem}`));
  lines.push(report.ok ? 'PASSED' : 'FAILED');
  return lines.join('\n');
}

/** The JSON report of a run of the attacks, or nothing if vitest wrote none. */
function run(): string {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const require = createRequire(import.meta.url);
  const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
  const folder = mkdtempSync(join(tmpdir(), 'inky-attacks-'));
  const output = join(folder, 'results.json');
  try {
    // With the "/", so that the test of this script is not taken along.
    const args = [vitest, 'run', 'tests/attacks/', '--reporter=json', `--outputFile=${output}`];
    const { stderr } = spawnSync(process.execPath, args, {
      cwd: root,
      encoding: 'utf8',
      timeout: 10 * 60_000,
    });
    try {
      return readFileSync(output, 'utf8');
    } catch {
      console.error(stderr);
      return '';
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = summarise(run());
  console.log(format(report));
  process.exitCode = report.ok ? 0 : 1;
}
