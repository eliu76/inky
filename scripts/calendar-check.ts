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
  PROTOCOL,
  send,
  word,
  type Json,
  type Reply,
} from './calendar-check-wire.ts';

const PREFIX = 'MADE UP (Inky check)';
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

export class Account {
  /** Every reply, for the questions about their shape. */
  readonly replies: Reply[] = [];
  /** What each change, and each call with a form, was answered with. */
  readonly forms = new Map<string, string>();
  readonly ask: Options['ask'];
  readonly say: Options['say'];
  #signIn: GoogleSignIn;
  #url: string;
  #file: string;
  /** What this program made, kept over restarts: a title is noted before its event is asked for. */
  #made: { tag: string; titles: string[]; ids: string[] };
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
    this.#made = { tag: randomBytes(4).toString('hex'), titles: [], ids: [] };
    try {
      this.#made = JSON.parse(readFileSync(this.#file, 'utf8'));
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

  async #send(what: string, params: Json & { name: string }): Promise<Reply> {
    const reply = await send(this.#signIn, this.#url, ++this.#id, what, params);
    this.replies.push(reply);
    return reply;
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
    let reply = await this.#send(what, params);
    const writes = !['get_event', 'list_events'].includes(name);
    if (!reply.form) {
      if (writes) this.forms.set(what, reply.output ? 'no form' : errorWords(reply));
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
    reply = await this.#send(what, {
      ...params,
      requestState: state,
      inputResponses: { approval_choice: { action: 'accept', content } },
    });
    if (once) return reply;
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
    this.#save();
    const reply = await this.write(`add ${label}`, 'create_event', { summary, ...args });
    const { id, summary: named = summary } = reply.output ?? {};
    if (typeof id !== 'string' || named !== summary) return { reply };
    this.#made.ids.push(id);
    this.#save();
    return { id, reply };
  }

  get(id: string): Promise<Reply> {
    return this.call('read an event', 'get_event', { calendarId: 'primary', eventId: id });
  }

  /** All pages. Anything that is not clearly a list of events ends the check. */
  async list(range: Json): Promise<{ events: Json[]; first: Reply }> {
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
        throw new Ended(`The events could not be listed (${errorWords(reply)}).`);
      }
      events.push(...found);
      if (!pageToken) return { events, first };
    }
    throw new Ended('The list of events has no end.');
  }

  everything(): Promise<{ events: Json[] }> {
    return this.list({ startTime: '2000-01-01T00:00:00Z', endTime: '2100-01-01T00:00:00Z' });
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

  /** Deletes what this program made, a series as a whole, and names what is still there. */
  async cleanUp(): Promise<void> {
    const found = await this.left();
    if (found.length === 0) return;
    await this.step('Now the program deletes the made-up events it added. No mail is sent.');
    const targets = new Map<string, string>();
    for (const event of found) {
      targets.set(event.recurringEventId ?? event.id, this.#labelOf(event));
    }
    for (const [eventId, label] of targets) {
      await this.write(`delete ${label}`, 'delete_event', { eventId });
    }
    const still = await this.left();
    if (still.length === 0) return this.say('All made-up events are deleted.');
    const names = [...new Set(still.map((event) => this.#labelOf(event)))].join('; ');
    this.say(`Still in the calendar (titles start "${PREFIX}"): ${names}.`);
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
    await account.cleanUp();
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
