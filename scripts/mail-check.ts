// Run by hand, by the user: the 50 made-up mails of examples/mails.json go through the real AI
// reader, by way of the real gate (docs/mail-check.md). The mailbox is made up and in memory, and
// there is no calendar and no chat. All it keeps lies in local/mail-check/.

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { FakeMailbox } from '../fakes/mail.ts';
import { replaceFile } from '../src/files.ts';
import { consented, question, words } from '../src/gate/blocks/mail/consent.ts';
import { DAILY_LIMIT, MailStore, sentToday } from '../src/gate/blocks/mail/store.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { Unusable } from '../src/gate/saved.ts';
import { StopState } from '../src/gate/stop.ts';
import { lockHome } from '../src/home-lock.ts';
import { init, layout } from '../src/main.ts';
import { AnthropicReader } from '../src/mail/anthropic.ts';
import { sealer, sealingKey } from '../src/mail/sealed.ts';
import { MailError, type MailService, type Reader } from '../src/mail/types.ts';
import { askAtTerminal, typedUnseen, type Terminal } from '../src/terminal.ts';
import { DAY_MS, localDate } from '../src/time.ts';
import type { Clock } from '../src/types.ts';
import { ADDRESS, openGate, SETTINGS } from './mail-check-gate.ts';
import { FOUND, judge, report, SEEN, type Made, type Seen } from './mail-check-judge.ts';

/** The made-up mails suit this day: their dates all lie after it, within 12 months. */
const FIRST_DAY = Date.parse('2027-01-15T12:00:00Z');
/** Inky reads no older mail. */
const WINDOW_MS = 14 * DAY_MS;
const DAMAGED = 'What this check kept cannot be read. Delete local/mail-check and begin again.';
const repository = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

const saved = z.strictObject({
  /** On the computer's clock: from then on the check's own clock counts from `FIRST_DAY`. */
  startedAt: z.number().optional(),
  /** Of the file of the mails. */
  mails: z.string(),
  seen: z.record(z.string(), SEEN),
});

const FAILURES: Record<string, string> = {
  auth_expired: 'The AI service did not take the key.',
  refused: 'The AI service turned the request down.',
  unreachable: 'The AI service could not be reached, or answered with an error.',
  too_large: 'The answer of the AI service was too large.',
  bad_reply: 'The answer of the AI service could not be used.',
};

export type Options = {
  /** local/mail-check: its own home for Inky, its key and what was seen. */
  folder: string;
  /** The computer's. */
  clock: Clock;
  terminal: Terminal;
  say: (line: string) => void;
  /** Tests only: a fake of the AI service on this computer. */
  url?: string;
};

export async function runCheck(options: Options): Promise<void> {
  const { folder } = options;
  const home = join(folder, 'home');
  const paths = layout(home);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  init(home, options.clock);
  const release = lockHome(paths.folders.state);
  try {
    // The policy as it is now, and settings that name the made-up mailbox and no calendar.
    copyFileSync(repository('policy.yaml'), paths.policy);
    replaceFile(paths.settings, SETTINGS);
    await check(options, paths);
  } finally {
    release();
  }
}

async function check(
  { folder, clock: computer, terminal, say, url }: Options,
  paths: ReturnType<typeof layout>,
): Promise<void> {
  const source = readFileSync(repository('examples/mails.json'), 'utf8');
  const mails = (JSON.parse(source) as { mails: Made[] }).mails;
  const fingerprint = createHash('sha256').update(source).digest('hex');
  const resultsFile = join(folder, 'results.json');
  const results = load(resultsFile) ?? { mails: fingerprint, seen: {} };
  if (results.mails !== fingerprint) {
    return say(
      'The made-up mails have changed since this check began. Delete local/mail-check and begin again.',
    );
  }
  const save = () => replaceFile(resultsFile, JSON.stringify(results));
  const seen = (id: number): Seen => (results.seen[id] ??= {});

  // Not fixed until the user's yes is saved.
  const startedAt = results.startedAt ?? computer.now().getTime();
  const offset = FIRST_DAY - startedAt;
  const clock: Clock = {
    now: () => new Date(computer.now().getTime() + offset),
    monotonicMs: () => computer.monotonicMs(),
  };

  const recordFile = join(paths.folders.state, 'mail.json');
  const seal = sealer(sealingKey(join(folder, 'key'), [recordFile]), 'records');
  const record = new MailStore(recordFile, seal);
  const idOf = (mail: Made) => createHash('sha256').update(`mail-${mail.id}`).digest('hex');

  /** Takes over what the gate has recorded, before another round can forget it. */
  function harvest() {
    const state = record.load();
    for (const mail of mails) {
      const status = state.mails[idOf(mail)];
      if (status === undefined || results.seen[mail.id]?.outcome) continue;
      const one = seen(mail.id);
      // "sending" with no round under way: it was cut off.
      one.outcome = status === 'sending' ? 'lost' : status;
      if (status === 'sending') one.failed ??= 'the program was broken off while it was sent';
      if (status === 'done') {
        one.kept = state.suggestions
          .filter((found) => found.from === mail.from && found.subject === mail.subject)
          .map((found) => FOUND.parse(found));
      }
      save();
    }
    return state;
  }

  let state: ReturnType<typeof harvest>;
  try {
    state = harvest();
  } catch (error) {
    // The record is no file of records at all; the error says nothing.
    if (error instanceof Unusable) return say(DAMAGED);
    throw error;
  }
  const since = () => record.load().yes?.at;
  const left = () => mails.filter((mail) => !results.seen[mail.id]?.outcome).length;
  const places = () => DAILY_LIMIT - sentToday(record.load(), clock.now().getTime());
  const late = () => clock.now().getTime() - (since() ?? clock.now().getTime()) >= WINDOW_MS;
  /** A time of the check's clock, as the computer's clock shows it. */
  const when = (at: number) => {
    const shown = new Date(at - offset);
    const day = shown.toLocaleDateString('en-GB', { dateStyle: 'long' });
    return `${day}, ${shown.toLocaleTimeString('en-GB', { timeStyle: 'short' })}`;
  };

  function finish() {
    const yes = since();
    const arrived = yes === undefined ? undefined : localDate(new Date(yes), 'UTC');
    const lines = report(
      mails.map((mail) => judge(mail, results.seen[mail.id] ?? {}, arrived)),
      late(),
    );
    const text = lines.join('\n');
    replaceFile(join(folder, 'report.txt'), `${text}\n`);
    say(`\n${text}\n`);
    say('This report is saved as local/mail-check/report.txt. You can paste it.');
    if (left() === 0) return say('All mails have been run. Now follow "Clean up" in the guide.');
    if (yes === undefined) return;
    if (late()) {
      return say(
        `More than 14 days have passed, so the ${left()} mails left cannot be run any more.`,
      );
    }
    const next = places() > 0 ? 'now' : `after ${when(Math.max(...record.load().sentAt) + DAY_MS)}`;
    say(
      `${left()} mails are left. Start the program again ${next}, and before ${when(yes + WINDOW_MS)}.`,
    );
  }

  if (state.damaged || (!state.yes && Object.keys(results.seen).length > 0)) {
    return say(DAMAGED);
  }
  if (left() === 0 || late() || places() <= 0) return finish();

  const toGo = mails.filter((mail) => !mail.held && !results.seen[mail.id]?.outcome).length;
  say(
    `This sends made-up mails, nothing of yours, to Anthropic, an AI company in the US: ${Math.min(places(), toGo)} now, at most, of ${toGo} still to go.`,
  );
  say(
    'By our estimate, which is not a measurement, all 50 together cost under 5 US cents of your credit.',
  );
  if (!state.yes) {
    say('\nAs Inky would ask before it reads a mailbox (this one is made up):\n');
    const { proposal } = question('', ADDRESS);
    for (const line of words.details(proposal as never, {} as never, 'UTC', 4000)!)
      say(`    ${line}`);
  }
  if ((await terminal.ask('\nType yes to go on: ')).trim() !== 'yes') {
    return say('Nothing was sent.');
  }
  const [apiKey = ''] = await terminal.unseen(['Anthropic API key (nothing shows): ']);

  const guard = new CalendarGuard(new StopState(paths.stop, clock));
  let real: AnthropicReader;
  try {
    real = new AnthropicReader({ apiKey: apiKey.trim(), beforeRequest: guard.beforeRequest, url });
  } catch {
    return say('That is not an API key. Nothing was sent.');
  }

  /** Why the last call of the reader failed, if it did. */
  let failure: string | undefined;
  const byText = new Map(mails.map((mail) => [JSON.stringify([mail.subject, mail.text]), mail]));
  // The real reader, with a note of what it answered: the gate drops what it does not accept.
  const reader: Reader = {
    async read(input) {
      const mail = byText.get(JSON.stringify([input.subject, input.text]))!;
      failure = undefined;
      let answer: unknown;
      try {
        answer = await real.read(input);
      } catch (error) {
        failure = error instanceof MailError ? error.kind : 'unreachable';
        if (!(error instanceof MailError) || error.sent) {
          seen(mail.id).failed = FAILURES[failure] ?? failure;
          save();
        }
        throw error;
      }
      const found = z.object({ findings: z.array(z.unknown()) }).safeParse(answer);
      seen(mail.id).answer = found.success
        ? found.data.findings.map((one) => FOUND.parse(Object(one)))
        : [];
      save();
      return answer;
    },
    close: () => real.close(),
  };

  const box = new FakeMailbox(clock);
  const service: MailService = { address: ADDRESS, box, reader, ...seal };
  const inky = openGate({ clock, guard, paths, service, say });
  try {
    results.startedAt = startedAt;
    save();
    if (!consented(record, ADDRESS)) {
      const told = await inky.agree();
      if (!consented(record, ADDRESS)) {
        for (const line of told) say(line);
        return say('Inky did not save the yes, so nothing was sent.');
      }
    }

    // Newest first is the order of sending. Mails whose date counts from their arrival go first,
    // as that date is over a day or a week later.
    const relative = (mail: Made) => mail.expected.some(({ date }) => date?.startsWith('+'));
    const order = [...mails].sort(
      (a, b) => Number(relative(b)) - Number(relative(a)) || a.id - b.id,
    );
    order.forEach(({ id, from, fromName, subject, text }, index) =>
      box.add({
        id: `mail-${id}`,
        at: since()! + order.length - index,
        from,
        fromName,
        subject,
        text,
      }),
    );

    // One look is one round, as when the page is opened. A round ends at a failed call; after one
    // answer that cannot be used, the service is there and the next round goes on.
    do {
      failure = undefined;
      await inky.look();
      harvest();
    } while ((failure === 'bad_reply' || failure === 'too_large') && places() > 0 && left() > 0);
    if (failure) say(`\n${FAILURES[failure] ?? 'The AI service failed.'}`);
    finish();
  } finally {
    inky.close();
  }
}

function load(file: string): z.infer<typeof saved> | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return saved.parse(JSON.parse(text));
  } catch {
    throw new Error(`${file} cannot be read. Delete local/mail-check and begin again.`);
  }
}

const terminal: Terminal = {
  ask: askAtTerminal,
  async unseen(questions) {
    const output = openSync('/dev/tty', 'w');
    try {
      return await typedUnseen(process.stdin, (text) => writeSync(output, text), questions);
    } finally {
      process.stdin.pause();
      closeSync(output);
    }
  },
};

async function main(): Promise<void> {
  try {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error(
        'Start this at a terminal: nothing can be piped in or out. Nothing was done.',
      );
    }
    await runCheck({
      folder: repository('local/mail-check'),
      clock: { now: () => new Date(), monotonicMs: () => performance.now() },
      terminal,
      say: (line) => console.log(line),
    });
  } catch (error) {
    // Of these errors none holds the key.
    console.log((error as Error).message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
