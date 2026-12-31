// `pnpm attacks` (R10.5): runs the attacks and says how many were tried, blocked and got through.
//
// It reads vitest's JSON report. An attack counts as blocked only if its one test passed at the
// first try and the harness recorded that verdict at its end. A test that crashed, timed out or was
// never reached has no such verdict: it is "not proven", which fails the run as much as "got
// through" does. So does a run that vitest did not end with 0, for example after an error that no
// test caught.
//
// Vitest gets a configuration of its own, written here, and no VITEST_* variable, so that neither
// the project's configuration file nor the environment can soften the run.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A1 to A85, the spec's tables and the plan's. */
export const ATTACK_IDS = Array.from({ length: 85 }, (_, index) => `A${index + 1}`);

export type Report = {
  /** Those whose test ran. */
  tried: string[];
  blocked: string[];
  through: string[];
  /** Ran, but ended with neither verdict. */
  unproven: string[];
  /** Ran more than once. */
  retried: string[];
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
  meta?: { attack?: { id?: string; verdict?: string; runs?: number } };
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

/** How vitest ended. */
export type Exit = { status: number | null; signal: string | null; error?: Error };

export type Run = Exit & { text: string; stderr: string };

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

export function summarise(text: string, exit: Exit): Report {
  const report: Report = {
    tried: [],
    blocked: [],
    through: [],
    unproven: [],
    retried: [],
    notRun: [],
    skipped: [],
    twice: [],
    problems: [],
    ok: false,
  };
  if (exit.error) report.problems.push(`vitest could not be run to its end: ${exit.error.message}`);
  if (exit.signal !== null) report.problems.push(`vitest was ended by ${exit.signal}`);
  else if (exit.status !== 0) report.problems.push(`vitest ended with ${exit.status}`);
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
    if (ran.some((one) => one.meta?.attack && one.meta.attack.runs !== 1)) report.retried.push(id);
    if (ran.some((one) => verdict(one) === 'got_through')) report.through.push(id);
    else if (ran.some((one) => one.status !== 'passed' || verdict(one) !== 'blocked')) {
      report.unproven.push(id);
    } else if (tests.length === 1 && !report.retried.includes(id)) report.blocked.push(id);
  }

  const bad = [
    report.through,
    report.unproven,
    report.retried,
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
    ['Retried or repeated', report.retried],
    ['Did not run', report.notRun],
    ['Skipped', report.skipped],
    ['Appears twice', report.twice],
  ];
  for (const [name, list] of others) if (list.length > 0) lines.push(count(name, list));
  lines.push(...report.problems.map((problem) => `Problem: ${problem}`));
  lines.push(report.ok ? 'PASSED' : 'FAILED');
  return lines.join('\n');
}

const repository = fileURLToPath(new URL('..', import.meta.url));

/** Set in the command too, where they stand above any configuration. */
const STRICT = [
  '--retry=0',
  '--bail=0',
  '--allowOnly=false',
  '--passWithNoTests=false',
  '--dangerouslyIgnoreUnhandledErrors=false',
];

/** The environment without what would change how vitest or Node runs the tests. */
function cleanEnvironment(): NodeJS.ProcessEnv {
  const drop = /^(VITEST|NODE_OPTIONS$|NODE_USE_ENV_PROXY$)|(^|_)(https?|all)_proxy$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !drop.test(name)));
}

/** Runs the attacks under `root`. Only the test of this script gives another one. */
export function run(root: string = repository): Run {
  const require = createRequire(import.meta.url);
  const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
  const folder = mkdtempSync(join(tmpdir(), 'inky-attacks-'));
  const output = join(folder, 'results.json');
  const config = join(folder, 'vitest.config.mjs');
  // What `vitest.config.ts` sets for every test, and nothing else.
  const settings = {
    root,
    envDir: false,
    test: {
      include: ['tests/**/*.test.ts'],
      pool: 'forks',
      setupFiles: [join(repository, 'tests/setup/no-network.ts')],
    },
  };
  try {
    writeFileSync(config, `export default ${JSON.stringify(settings)};\n`);
    const args = [vitest, 'run', 'tests/attacks/', `--config=${config}`, ...STRICT];
    // With the "/", so that the test of this script is not taken along.
    const ended = spawnSync(
      process.execPath,
      [...args, '--reporter=json', `--outputFile=${output}`],
      {
        cwd: root,
        env: cleanEnvironment(),
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        timeout: 10 * 60_000,
      },
    );
    const { status, signal, error, stderr } = ended;
    let text = '';
    try {
      text = readFileSync(output, 'utf8');
    } catch {
      // No report: `summarise` says so.
    }
    return { status, signal, error, stderr: stderr ?? '', text };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ended = run();
  const report = summarise(ended.text, ended);
  if (ended.status !== 0 || !ended.text) console.error(ended.stderr);
  console.log(format(report));
  process.exitCode = report.ok ? 0 : 1;
}
