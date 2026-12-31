// Run by hand, by the user, with a separate Google account: finds out what Google's pages leave open
// about its Calendar MCP server (docs/calendar-check.md). It talks to Google without the gate, so it
// keeps a record of what it makes, refuses an account that holds anything else, and changes nothing
// but its own. It does not use `McpClient`, which hides the parts of a reply that are asked about.

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { GOOGLE_MCP_URL } from '../src/calendar/google-mcp.ts';
import { safeAddress } from '../src/google/http.ts';
import { GoogleSignIn, type GoogleCredentials } from '../src/google/signin.ts';
import { steps, writeReport, type Answers } from './calendar-check-steps.ts';
import {
  Ended,
  errorWords,
  number,
  PROTOCOL,
  send,
  word,
  type Json,
  type Reply,
} from './calendar-check-wire.ts';

const PREFIX = 'MADE UP (Inky check)';
const ALL_TIME = { startTime: '2000-01-01T00:00:00Z', endTime: '2100-01-01T00:00:00Z' };
const TYPES = 'DEFAULT OUT_OF_OFFICE FOCUS_TIME WORKING_LOCATION BIRTHDAY FROM_GMAIL'.split(' ');
/** The fields of a list reply on Google's page. Without `events`, any other means: not understood. */
const LIST_FIELDS = new Set(
  'calendarId summary description updated timeZone accessRole defaultReminders nextPageToken'.split(
    ' ',
  ),
);

export type Options = {
  ask: (question: string) => Promise<string>;
  say: (line: string) => void;
  credentials: GoogleCredentials;
  /** Holds the record of what was made, and the report. */
  folder: string;
  url?: string;
  tokenUrl?: string;
};

/** A refusal that leaves no doubt that nothing was added. */
const nothingDone = (reply: Reply): boolean =>
  reply.refused === true ||
  reply.form !== undefined ||
  [400, 401, 403, 404, 429].includes(reply.http) ||
  [-32600, -32601, -32602].includes(number(reply.code)) ||
  (reply.isError && !(number(reply.error?.code) >= 500));

export class Account {
  /** Every reply, for the questions about their shape. */
  readonly replies: Reply[] = [];
  /** What each change, and each call with a form, was answered with. */
  readonly forms = new Map<string, string>();
  /** The questions about mail: they are asked at the end, when there was time for it to arrive. */
  readonly later: (() => Promise<void>)[] = [];
  readonly ask: Options['ask'];
  readonly say: Options['say'];
  #signIn: GoogleSignIn;
  #url: string;
  #file: string;
  /**
   * What this program made, kept over restarts. A title is noted before its event is asked for, and
   * is `unsure` until the answer says what became of it. `gone` are the IDs known to be deleted.
   */
  #made: {
    tag: string;
    titles: string[];
    ids: string[];
    of: Record<string, string>;
    gone: string[];
    unsure: string[];
  };
  #id = 0;

  constructor({ ask, say, credentials, folder, url, tokenUrl }: Options) {
    this.ask = ask;
    this.say = say;
    this.#url = safeAddress(url ?? GOOGLE_MCP_URL);
    this.#signIn = new GoogleSignIn({
      credentials,
      tokenUrl: tokenUrl ?? 'https://oauth2.googleapis.com/token',
      clock: { now: () => new Date(), monotonicMs: () => performance.now() },
      timeoutMs: 30_000,
      beforeRequest: () => {},
    });
    mkdirSync(folder, { recursive: true });
    this.#file = join(folder, 'calendar-check.json');
    const empty = { titles: [], ids: [], of: {}, gone: [], unsure: [] };
    this.#made = { tag: randomBytes(4).toString('hex'), ...structuredClone(empty) };
    try {
      this.#made = { ...empty, ...JSON.parse(readFileSync(this.#file, 'utf8')) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Ended('local/calendar-check.json cannot be read. Nothing was done.');
      }
    }
  }

  async step(sentence: string): Promise<void> {
    this.say(`\n${sentence}`);
    if ((await this.ask('Type yes to go on: ')) !== 'yes') {
      throw new Ended('You did not type yes, so the check stops here.');
    }
  }

  async #send(params: Json & { name: string }): Promise<Reply> {
    const reply = await send(this.#signIn, this.#url, ++this.#id, params);
    this.replies.push(reply);
    return reply;
  }

  /**
   * After a call that was refused or not answered: ends the check if the calendar cannot be read
   * either. A single refused or lost call ends only its own question.
   */
  async #stillOpen(what: string, reply: Reply, params: Json & { name: string }): Promise<void> {
    if (reply.lost) {
      this.say(`No answer came from Google when asked to ${what}. It is not sent again.`);
    }
    const shut = (one: Reply) => one.lost || one.http === 401 || one.http === 403;
    if (params.name === 'list_events' || !shut(reply)) return;
    const look = await this.#send({
      ...params,
      name: 'list_events',
      arguments: { calendarId: 'primary', timeZone: 'UTC', ...ALL_TIME },
    });
    if (!shut(look)) return;
    throw new Ended(
      `Google now refuses access to everything, or cannot be reached (${errorWords(look)}), ` +
        'so the check stops.',
    );
  }

  /** One call. Google's form is answered only as the user says, and at most "once". */
  async call(what: string, name: string, args: Json): Promise<Reply> {
    const params = {
      name,
      arguments: args,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': PROTOCOL,
        'io.modelcontextprotocol/clientInfo': { name: 'inky', version: '0.0.0' },
        'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
      },
    };
    let reply = await this.#send(params);
    const writes = !['get_event', 'list_events'].includes(name);
    if (!reply.form) {
      if (writes) this.forms.set(what, reply.output ? 'no form' : `failed: ${errorWords(reply)}`);
      await this.#stillOpen(what, reply, params);
      return reply;
    }
    const { choices, state } = reply.form;
    this.forms.set(what, `form (${choices.map(word).join(', ') || 'of an unknown kind'})`);
    if (!choices.includes('ALLOW_ONCE') || typeof state !== 'string') {
      this.say(`Google asks something this program does not answer. It did not ${what}.`);
      return reply;
    }
    this.say(`Google asks for its own confirmation to ${what}.`);
    const once = (await this.ask('Type once to allow it this one time, or no: ')) === 'once';
    if (!once && !choices.includes('DENY_ONCE')) return { ...reply, refused: true };
    const content = { approval_choice: once ? 'ALLOW_ONCE' : 'DENY_ONCE' };
    reply = await this.#send({
      ...params,
      requestState: state,
      inputResponses: { approval_choice: { action: 'accept', content } },
    });
    if (once) {
      await this.#stillOpen(what, reply, params);
      return reply;
    }
    this.forms.set('saying no', errorWords(reply));
    return { ...reply, refused: true };
  }

  #save(): void {
    writeFileSync(`${this.#file}.new`, JSON.stringify(this.#made), { mode: 0o600 });
    renameSync(`${this.#file}.new`, this.#file);
  }

  title(label: string): string {
    return `${PREFIX} ${label} ${this.#made.tag}`;
  }

  /** Every change says who gets mail: nobody, unless `args` says otherwise. */
  write(what: string, tool: string, args: Json): Promise<Reply> {
    return this.call(what, tool, { calendarId: 'primary', notificationLevel: 'NONE', ...args });
  }

  async create(label: string, args: Json): Promise<{ id?: string; reply: Reply }> {
    const summary = this.title(label);
    if (!this.#made.titles.includes(summary)) this.#made.titles.push(summary);
    const wasUnsure = this.#made.unsure.includes(summary);
    if (!wasUnsure) this.#made.unsure.push(summary);
    this.#save();
    const reply = await this.write(`add ${label}`, 'create_event', { summary, ...args });
    const { id, summary: named = summary } = reply.output ?? {};
    const made = typeof id === 'string' && named === summary;
    if (made) {
      this.#made.ids.push(id);
      this.#made.of[id] = summary;
    }
    // An earlier try under this title that stayed open stays open.
    if (!wasUnsure && (made || nothingDone(reply))) this.#settle(summary);
    this.#save();
    return made ? { id, reply } : { reply };
  }

  #settle(summary: unknown): void {
    this.#made.unsure = this.#made.unsure.filter((one) => one !== summary);
  }

  /** Only a delete that Google answered as done, or a read that says cancelled, counts. */
  async delete(what: string, eventId: string): Promise<Reply> {
    const reply = await this.write(what, 'delete_event', { eventId });
    const status = reply.output?.status;
    if (reply.output && (status === undefined || status === 'cancelled')) this.#gone(eventId);
    else await this.#confirmGone(eventId);
    return reply;
  }

  #gone(id: string): void {
    if (!this.#made.gone.includes(id)) this.#made.gone.push(id);
    this.#save();
  }

  async #confirmGone(id: string): Promise<boolean> {
    const gone = (await this.get(id)).output?.status === 'cancelled';
    if (gone) this.#gone(id);
    return gone;
  }

  get(id: string): Promise<Reply> {
    return this.call('read an event', 'get_event', { calendarId: 'primary', eventId: id });
  }

  /** All pages, or the words of the failure: nothing but a clear list of events counts as one. */
  async list(range: Json): Promise<{ events: Json[]; first: Reply } | { failed: string }> {
    const events: Json[] = [];
    let first: Reply | undefined;
    let pageToken: unknown;
    for (let page = 0; page < 100; page++) {
      const reply = await this.call('list events', 'list_events', {
        calendarId: 'primary',
        timeZone: 'UTC',
        pageSize: 250,
        eventType: TYPES,
        ...range,
        ...(pageToken ? { pageToken } : {}),
      });
      first ??= reply;
      const output = reply.output;
      const found = output?.events ?? [];
      pageToken = output?.nextPageToken;
      if (
        !output ||
        !Array.isArray(found) ||
        !found.every((one) => typeof one?.id === 'string') ||
        (output.events === undefined &&
          !Object.keys(output).every((key) => LIST_FIELDS.has(key))) ||
        (pageToken !== undefined && typeof pageToken !== 'string')
      ) {
        return { failed: errorWords(reply) };
      }
      events.push(...found);
      if (!pageToken) return { events, first };
    }
    return { failed: 'the list has no end' };
  }

  /** The whole calendar. If it cannot be read, the check ends. */
  async everything(): Promise<{ events: Json[] }> {
    const listed = await this.list(ALL_TIME);
    if ('failed' in listed) throw new Ended(`The events could not be listed (${listed.failed}).`);
    return listed;
  }

  isOwn({ id, recurringEventId, summary }: Json): boolean {
    const { ids, titles } = this.#made;
    return titles.includes(summary) || ids.includes(id) || ids.includes(recurringEventId);
  }

  async left(): Promise<Json[]> {
    const { events } = await this.everything();
    return events.filter((event) => event.status !== 'cancelled' && this.isOwn(event));
  }

  /** Stops unless every event on the calendar is this program's. */
  async guard(): Promise<void> {
    const { events } = await this.everything();
    const foreign = events.filter((event) => event.status !== 'cancelled' && !this.isOwn(event));
    if (foreign.length === 0) return;
    const types = new Map<string, number>();
    for (const { eventType } of foreign) {
      types.set(word(eventType), (types.get(word(eventType)) ?? 0) + 1);
    }
    const counted = [...types].map(([type, count]) => `${type} ${count}`).join(', ');
    throw new Ended(
      `This calendar holds ${foreign.length} events that this program did not make ` +
        `(types: ${counted}). Nothing was changed. Use a separate, new Google account.`,
    );
  }

  /** IDs that no delete and no read has shown to be gone, whatever the lists say. */
  #open(): string[] {
    return this.#made.ids.filter((id) => !this.#made.gone.includes(id));
  }

  /** Deletes what this program made, a series as a whole, and names what may still be there. */
  async cleanUp(): Promise<void> {
    const targets = new Map<string, string>();
    for (const event of await this.left()) {
      targets.set(event.recurringEventId ?? event.id, event.summary);
    }
    for (const id of this.#open()) {
      if (!targets.has(id) && !(await this.#confirmGone(id))) targets.set(id, this.#made.of[id]!);
    }
    if (targets.size > 0) {
      await this.step('Now the program deletes the made-up events it added. No mail is sent.');
    }
    for (const [eventId, summary] of targets) {
      await this.delete(`delete ${this.#labelOf({ summary })}`, eventId);
      if (this.#made.gone.includes(eventId)) this.#settle(summary);
    }
    this.#save();
    const still = targets.size > 0 ? await this.left() : [];
    if (still.length > 0) {
      const names = [...new Set(still.map((event) => this.#labelOf(event)))].join('; ');
      this.say(`Still in the calendar (titles start "${PREFIX}"): ${names}.`);
    }
    const unconfirmed = this.#mayBeLeft(still);
    if (unconfirmed) this.say(unconfirmed);
    else if (targets.size > 0 && still.length === 0) this.say('All made-up events are deleted.');
  }

  /** From the record alone, so that it can be said when nothing can be read. */
  #mayBeLeft(named: Json[] = []): string | undefined {
    const seen = new Set(named.map((event) => event.summary));
    const titles = [...this.#open().map((id) => this.#made.of[id]), ...this.#made.unsure];
    const names = [...new Set(titles.filter((title) => !seen.has(title)))].map((summary) =>
      this.#labelOf({ summary }),
    );
    if (names.length === 0) return;
    return (
      `May be left in the calendar (titles start "${PREFIX}"): ${names.join('; ')}. ` +
      'Google did not confirm what became of them. Look in the test calendar.'
    );
  }

  sayWhatMayBeLeft(): void {
    const words = this.#mayBeLeft();
    if (words) this.say(`${words} Run the same command again.`);
  }

  #labelOf({ summary }: Json): string {
    return this.#made.titles.includes(summary)
      ? summary.slice(PREFIX.length + 1, -this.#made.tag.length - 1)
      : 'a made-up event';
  }
}

export async function runCheck(options: Options): Promise<void> {
  const { say, folder } = options;
  const answers: Answers = new Map();
  let account: Account | undefined;
  const end = (error: unknown) =>
    say(error instanceof Ended ? error.message : 'Something unexpected went wrong in the program.');
  try {
    account = new Account(options);
    await account.step(
      'This check is only for a separate Google test account with no events of its own. ' +
        'First the program reads the whole calendar, to make sure of that. Nothing is changed.',
    );
    await account.guard();
    // What an earlier run left.
    try {
      await account.cleanUp();
    } catch (error) {
      account.sayWhatMayBeLeft();
      throw error;
    }
    try {
      await steps(account, answers);
    } catch (error) {
      end(error);
    }
    try {
      await account.cleanUp();
    } catch (error) {
      end(error);
      say(`Made-up events may be left (titles start "${PREFIX}"). Run the same command again.`);
      account.sayWhatMayBeLeft();
    }
    if (account.later.length > 0) {
      say('\nWait a few minutes and look in the mailboxes, also in spam. Then answer.');
      for (const question of account.later) await question();
    }
  } catch (error) {
    end(error);
  }
  if (!account?.replies.length) return;
  say(`\n${writeReport(join(folder, 'calendar-check-report.txt'), account, answers)}`);
  say('This report is saved as local/calendar-check-report.txt. You can paste it.');
}

/** Names of its own, so that the values of the real Inky are never taken. */
const VARIABLES = ['CLIENT_ID', 'CLIENT_SECRET', 'REFRESH_TOKEN'].map(
  (name) => `INKY_CHECK_GOOGLE_${name}`,
);

async function main(): Promise<void> {
  const [clientId, clientSecret, refreshToken] = VARIABLES.map((name) => process.env[name]?.trim());
  if (!clientId || !clientSecret || !refreshToken) {
    console.log(`Set ${VARIABLES.join(', ')} first: docs/calendar-check.md, step 4.`);
    process.exitCode = 1;
    return;
  }
  const input = createInterface({ input: process.stdin });
  const lines = input[Symbol.asyncIterator]();
  await runCheck({
    credentials: { clientId, clientSecret, refreshToken },
    folder: fileURLToPath(new URL('../local', import.meta.url)),
    say: (line) => console.log(line),
    ask: async (question) => {
      process.stdout.write(question);
      return ((await lines.next()).value ?? '').trim();
    },
  });
  input.close();
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
