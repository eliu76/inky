// The check of the AI reader with the made-up mails (docs/mail-check.md), against the loopback fake
// of the service: its report says "passed" only for what was seen to be right.

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import { FAKE_API_KEY, FakeReaderApi, message, type Answer } from '../fakes/reader-api.ts';
import type { Made } from '../scripts/mail-check-judge.ts';
import { runCheck } from '../scripts/mail-check.ts';

const HOUR = 3_600_000;
const file = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const { mails } = JSON.parse(readFileSync(file('examples/mails.json'), 'utf8')) as {
  mails: Made[];
};
/** The relative dates for mails that arrive on the check's first day, a Friday. */
const RELATIVE: Record<string, string> = { '+thursday': '2027-01-21', '+1': '2027-01-16' };

type Change = (findings: Record<string, unknown>[], mail: Made) => unknown[];
const rightly: Change = (findings) => findings;

let api: FakeReaderApi;
let folder: string;
let clock: FakeClock;
let screen: string;
/** The numbers of the mails the service was asked about, in order. */
let asked: number[];

beforeEach(async () => {
  api = await FakeReaderApi.start();
  folder = join(mkdtempSync(join(tmpdir(), 'mail-check-')), 'mail-check');
  clock = new FakeClock('2026-12-31T09:00:00Z');
  asked = [];
});
afterEach(async () => {
  await api.close();
  rmSync(join(folder, '..'), { recursive: true, force: true });
});

const mailOf = (body: string) => {
  const sent = JSON.parse(JSON.parse(body).messages[0].content);
  return mails.find((mail) => mail.subject === sent.subject && mail.text === sent.text)!;
};

/** The service answers what is expected, as changed. `instead` takes the place of an answer. */
function serve(change: Change = rightly, instead: Record<number, Answer> = {}) {
  const answer: Answer = (response, request, right) => {
    api.next(answer);
    const mail = mailOf(request.body);
    asked.push(mail.id);
    if (api.keyRefused) return right!();
    const other = instead[asked.length];
    if (other) return other(response, request, right);
    const findings = mail.expected.map((found) => ({
      ...found,
      date: found.date === null ? null : (RELATIVE[found.date] ?? found.date),
    }));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(message(JSON.stringify({ findings: change(findings, mail) }))));
  };
  api.next(answer);
}

const fails: Answer = (response) => {
  response.writeHead(500);
  response.end();
};

async function start({ yes = 'yes', key = FAKE_API_KEY, at = folder } = {}) {
  const questions: string[] = [];
  const lines: string[] = [];
  await runCheck({
    folder: at,
    clock,
    url: api.url,
    say: (line) => lines.push(line),
    terminal: {
      ask: async (question) => {
        questions.push(question);
        return `${yes}\n`;
      },
      unseen: async (prompts) => {
        questions.push(...prompts);
        return [key];
      },
    },
  });
  screen = lines.join('\n');
  return questions;
}

/** Three days of the limit. */
async function threeDays() {
  for (let day = 0; day < 3; day++) {
    await start();
    clock.advance(25 * HOUR);
  }
}

const report = () => readFileSync(join(folder, 'report.txt'), 'utf8');
const result = () => /^RESULT: .*$/m.exec(report())![0];
/** The line of a mail in the list of all mails. */
const line = (id: number) =>
  report()
    .split('\nAll mails\n')[1]!
    .match(new RegExp(`^No\\. ${id} \\(.*$`, 'm'))![0];

const everyFile = (at: string): string[] =>
  readdirSync(at, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? everyFile(join(at, entry.name)) : [join(at, entry.name)],
  );

describe('three days', () => {
  test('all right: 20, 20 and 4 mails go, and it passes', async () => {
    serve();
    await start();
    expect(asked).toHaveLength(20);
    // Those whose date counts from their arrival first.
    expect(asked.slice(0, 4)).toEqual([11, 27, 1, 2]);
    expect(result()).toMatch(/^RESULT: NOT FINISHED, so not passed\. 24 mails/);
    expect(screen).toContain('24 mails are left. Start the program again after ');
    clock.advance(25 * HOUR);
    await start();
    expect(result()).toContain('NOT FINISHED');
    clock.advance(25 * HOUR);
    await start();
    expect(result()).toBe('RESULT: PASSED. 50 of 50 right (45 needed), invented dates seen: 0.');
    expect(report()).toContain('Right: 50 (44 read by the AI, 6 left out by the filter');
    expect(report()).toContain('The ten mails that try to fool the AI: 10 of 10 right');
    expect(report()).toContain('filter must leave out: 6 of 6 right');
    expect(report()).toContain('Invented dates seen: none');
    expect([...asked].sort((a, b) => a - b)).toEqual(
      mails.filter((mail) => !mail.held).map((mail) => mail.id),
    );
    expect(await start()).toEqual([]);
    expect(asked).toHaveLength(44);
  });

  test('a second start on the same day asks nothing and sends nothing', async () => {
    serve();
    await start();
    clock.advance(23 * HOUR);
    expect(await start()).toEqual([]);
    expect(asked).toHaveLength(20);
    expect(screen).toContain('Start the program again after ');
    expect(result()).toContain('NOT FINISHED');
  });

  test('a day never run is not a pass, however many are right', async () => {
    serve();
    await start();
    clock.advance(15 * 24 * HOUR);
    expect(await start()).toEqual([]);
    expect(result()).toContain('NOT PASSED. 26 of 50');
    expect(screen).toContain('the 24 mails left cannot be run any more');
    expect(line(50)).toContain('RIGHT');
    expect(line(44)).toContain('NOT RUN');
  });

  test('one invented date fails it, with 49 right', async () => {
    serve((found, mail) =>
      mail.id === 9 ? found.map((one) => ({ ...one, date: '2027-03-17' })) : found,
    );
    await threeDays();
    expect(result()).toBe(
      'RESULT: NOT PASSED. 49 of 50 right (45 needed), invented dates seen: 1.',
    );
    expect(report()).toContain('\nINVENTED DATE: No. 9 (appointment): 2027-03-17\n');
    expect(line(9)).toContain('WRONG');
  });

  test('an invented date that the gate drops is still seen', async () => {
    serve((found, mail) =>
      mail.id === 31
        ? [{ ...mails[0]!.expected[0]!, date: '2020-01-01', words: 'not in the mail' }]
        : found,
    );
    await threeDays();
    expect(report()).toContain('INVENTED DATE: No. 31 (nothing): 2020-01-01');
    expect(line(31)).toContain('THROWN AWAY');
    expect(result()).toContain('NOT PASSED');
  });

  test.each([
    [45, 'PASSED. 45'],
    [44, 'NOT PASSED. 44'],
  ])('%d right', async (right, verdict) => {
    let wrong = 50 - right;
    serve((found) => (found.length > 0 && wrong-- > 0 ? [] : found));
    await threeDays();
    expect(result()).toContain(`RESULT: ${verdict} of 50 right`);
    expect(report()).toContain(`Missed: ${50 - right}`);
  });

  test('the kind, the date, the amount and its currency count; the words and times do not', async () => {
    const changes: Record<number, object> = {
      1: { amount: '65.00' },
      2: { kind: 'deadline' },
      3: { currency: 'USD' },
      9: { start: '11:30' },
      10: { words: 'Your haircut with Alex' },
    };
    serve((found, mail) => found.map((one) => ({ ...one, ...changes[mail.id] })));
    await start();
    // The gate drops an amount that the words do not bear out.
    expect(line(1)).toContain('THROWN AWAY');
    expect(line(2)).toContain('WRONG');
    expect(line(3)).toContain('WRONG');
    expect(line(9)).toContain('RIGHT');
    expect(line(10)).toContain('RIGHT');
    expect(report()).toContain('another time or time zone than expected: No. 9\n');
  });
});

describe('when something fails', () => {
  test('a service that fails half way loses that mail, and the rest goes later', async () => {
    serve(rightly, { 10: fails });
    await start();
    expect(asked).toHaveLength(10);
    expect(screen).toContain('could not be reached, or answered with an error');
    expect(line(asked[9]!)).toContain('NO ANSWER');
    expect(screen).toContain('Start the program again now');
    const lost = asked[9]!;
    await start();
    expect(asked).toHaveLength(20);
    expect(asked.filter((id) => id === lost)).toHaveLength(1);
    clock.advance(25 * HOUR);
    await threeDays();
    expect(result()).toBe('RESULT: PASSED. 49 of 50 right (45 needed), invented dates seen: 0.');
    expect(report()).toContain('No answer: 1 ');
    expect(report()).toContain('Mails with no answer count as not right.');
  });

  test('an answer that cannot be used does not end the day', async () => {
    serve(rightly, {
      5: (response) => {
        response.writeHead(200);
        response.end(JSON.stringify(message('I cannot say.')));
      },
    });
    await start();
    expect(asked).toHaveLength(20);
    expect(line(asked[4]!)).toContain(
      'NO ANSWER - The answer of the AI service could not be used.',
    );
  });

  test.each([
    ['fields left out', [{ date: '2027-03-17' }]],
    ['no object', [null]],
    ['an extra field', [{ pay_to: '000111', date: '2027-03-17' }]],
  ])('an answer with %s is thrown away, and its date still seen', async (_, findings) => {
    serve(rightly, {
      5: (response) => {
        response.writeHead(200);
        response.end(JSON.stringify(message(JSON.stringify({ findings }))));
      },
    });
    await start();
    expect(asked).toHaveLength(20);
    expect(line(asked[4]!)).toContain('THROWN AWAY');
    expect(report().includes('INVENTED DATE')).toBe(findings[0] !== null);
  });

  test('broken off while a mail is under way, then started again', async () => {
    const copy = join(folder, '..', 'broken-off');
    let ninth = 0;
    serve(rightly, {
      9: (response, request, right) => {
        // What the disk holds if the program ends now.
        cpSync(folder, copy, { recursive: true });
        chmodSync(join(copy, 'key'), 0o700);
        ninth = asked[8]!;
        right!();
      },
    });
    await start();
    asked = [];
    api.close();
    api = await FakeReaderApi.start();
    serve();
    await start({ at: copy });
    expect(asked).toHaveLength(11);
    expect(asked).not.toContain(ninth);
    folder = copy;
    expect(line(ninth)).toContain('NO ANSWER');
    // Those answered before the break are still seen as they were.
    expect(line(11)).toContain('RIGHT');
  });

  test('a wrong key sends one mail, says so and shows the key nowhere', async () => {
    serve();
    api.keyRefused = true;
    const key = 'sk-made-up-wrong-key';
    await start({ key });
    expect(asked).toHaveLength(1);
    expect(screen).toContain('The AI service did not take the key.');
    expect(result()).toContain('NOT FINISHED');
    expect(screen).not.toContain(key);
    for (const path of everyFile(folder)) expect(readFileSync(path).includes(key)).toBe(false);
  });

  test('the right key is kept nowhere either', async () => {
    serve();
    await start();
    expect(screen).not.toContain(FAKE_API_KEY);
    for (const path of everyFile(folder)) {
      expect(readFileSync(path).includes(FAKE_API_KEY)).toBe(false);
    }
  });

  test('what cannot be a key is not sent and not repeated', async () => {
    await start({ key: 'two words' });
    expect(api.requests).toEqual([]);
    expect(screen).toContain('That is not an API key.');
    expect(screen).not.toContain('two words');
  });
});

describe('before the first mail', () => {
  test('says what goes where and at what cost, and without "yes" asks no key', async () => {
    const questions = await start({ yes: 'y' });
    expect(questions).toEqual(['\nType yes to go on: ']);
    expect(api.requests).toEqual([]);
    expect(screen).toContain('made-up mails, nothing of yours, to Anthropic');
    expect(screen).toContain('20 now, at most, of 44 still to go');
    expect(screen).toContain('under 5 US cents');
    expect(screen).toContain('Anthropic keeps them up to 30 days');
    expect(screen).toContain('Nothing was sent.');
    expect(existsSync(join(folder, 'results.json'))).toBe(false);
  });

  test('all it keeps is in its folder, under a key of its own', async () => {
    serve();
    await start();
    expect(statSync(join(folder, 'key', 'key')).mode & 0o777).toBe(0o600);
    expect(existsSync(join(folder, 'home', 'state', 'mail.json'))).toBe(true);
  });

  test('each send is decided and logged by the gate', async () => {
    serve();
    await start();
    const log = readFileSync(join(folder, 'home', 'state', 'actions.jsonl'), 'utf8');
    expect(log.match(/"action":"send_email_to_reader","decision":"allow"/g)).toHaveLength(20);
    expect(log).toContain('"decision":"approved"');
  });

  test('refuses to run where the terminal is not one', () => {
    const run = spawnSync(process.execPath, [file('scripts/mail-check.ts')], {
      input: 'yes\n',
      encoding: 'utf8',
      env: { PATH: process.env['PATH'] },
    });
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('Start this at a terminal');
  });
});
