// The mailbox behind Google's Gmail MCP server, of which only the two reading tools are used.
// Proven only against `fakes/gmail-mcp.ts`: no request of this code has ever reached Google.
//
// No tool is called unless the token is for the mailbox of the settings and can do no more than
// read it. A form is never answered. Every reply is outside data.

import { z } from 'zod';
import { GoogleError } from '../google/http.ts';
import { McpClient } from '../google/mcp.ts';
import { GoogleSignIn, type Account, type GoogleCredentials } from '../google/signin.ts';
import { parseRfc3339 } from '../time.ts';
import type { Clock } from '../types.ts';
import { MailError, type Listed, type Mail, type MailBox, type MailErrorKind } from './types.ts';

export const GMAIL_MCP_URL = 'https://gmailmcp.googleapis.com/mcp/v1';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const TIMEOUT_MS = 20_000;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;
const MAX_REPLY_MARKS = 100_000;
const PAGE_SIZE = 50;
const MAX_PAGE_TOKEN = 8192;
/** Gmail ends a conversation at 100. */
const MAX_MESSAGES = 500;
/** Of an address or a name. */
const MAX_PARTY = 2048;

/** All that the token may be able to do. Google names `email` in two ways. */
const SCOPES = new Set([
  'https://www.googleapis.com/auth/gmail.readonly',
  'openid',
  'email',
  'https://www.googleapis.com/auth/userinfo.email',
]);

export type GmailBoxOptions = {
  /** The one mailbox that may be opened. */
  address: string;
  credentials: GoogleCredentials;
  clock: Clock;
  /** Called synchronously immediately before every request. What it throws is passed on. */
  beforeRequest: (kind: 'token_refresh' | 'not_calendar') => void;
  url?: string;
  tokenUrl?: string;
  timeoutMs?: number;
};

/** A sign-in that gives a token only for that mailbox, and only one that can just read it. */
class MailSignIn extends GoogleSignIn {
  #address: string;

  constructor(address: string, options: ConstructorParameters<typeof GoogleSignIn>[0]) {
    super(options);
    this.#address = address.toLowerCase();
  }

  override async token(): Promise<string> {
    const token = await super.token();
    if (!this.#right(this.account())) {
      this.forget();
      throw new MailError('wrong_mailbox', false);
    }
    return token;
  }

  #right(account: Account | undefined): boolean {
    return (
      account?.verifiedEmail?.toLowerCase() === this.#address &&
      account.scopes.length > 0 &&
      account.scopes.every((scope) => SCOPES.has(scope))
    );
  }
}

// Replies. Unknown fields are dropped, except at the top of a search: so that some other reply is
// never taken for an empty mailbox.

const id = z.string().regex(/^[\x21-\x7e]{1,256}$/);

/** Counted first: a list that is too long is not looked at item by item. */
const listOf = <T extends z.ZodType>(member: T, most: number) =>
  z.array(z.unknown()).max(most).pipe(z.array(member)).default([]);

const search = z.strictObject({
  threads: listOf(
    z.object({
      id,
      messageCount: z.int().min(0),
      messages: listOf(z.object({ id }), MAX_MESSAGES),
    }),
    PAGE_SIZE,
  ),
  nextPageToken: z.string().min(1).max(MAX_PAGE_TOKEN).optional(),
});

const party = z.string().max(MAX_PARTY);

/** `internalDate` where it is there, else `date`: which of the two Google gives is not known. */
const message = z
  .object({
    id,
    subject: z.string().default(''),
    sender: party,
    addressDisplayNames: listOf(
      z.object({ emailAddress: party.optional(), displayName: party.optional() }),
      1000,
    ),
    date: z.string().optional(),
    internalDate: z.string().regex(/^\d+$/).optional(),
    labelIds: listOf(z.string(), 200),
    plaintextBody: z.string().default(''),
  })
  .transform(({ sender, addressDisplayNames, date, internalDate, ...rest }, context) => {
    const at =
      internalDate === undefined ? parseRfc3339(date ?? '')?.getTime() : Number(internalDate);
    if (at === undefined || !Number.isSafeInteger(at)) {
      context.addIssue({ code: 'custom' });
      return z.NEVER;
    }
    const named = addressDisplayNames.find(({ emailAddress }) => emailAddress === sender);
    return { ...rest, at, from: sender, fromName: named?.displayName ?? '' };
  });

const thread = z.object({ id, messages: listOf(message, MAX_MESSAGES).unwrap() });

/** What a failure of the connection is for the gate. */
const KINDS = new Map<GoogleError['kind'], MailErrorKind>([
  ['auth_expired', 'auth_expired'],
  ['turned_down', 'refused'],
  ['too_large', 'too_large'],
  ['needs_approval', 'needs_approval'],
  ['tool_failed', 'bad_reply'],
]);

export class GmailBox implements MailBox {
  #client: McpClient;
  /** How many tool calls were let go out. */
  #calls = 0;

  constructor(options: GmailBoxOptions) {
    const { address, credentials, clock, beforeRequest } = options;
    const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.#client = new McpClient({
      url: options.url ?? GMAIL_MCP_URL,
      signIn: new MailSignIn(address, {
        credentials,
        tokenUrl: options.tokenUrl ?? TOKEN_URL,
        clock,
        timeoutMs,
        beforeRequest,
      }),
      tools: ['search_threads', 'get_thread'],
      beforeRequest: () => {
        beforeRequest('not_calendar');
        this.#calls++;
      },
      timeoutMs,
      maxBytes: MAX_REPLY_BYTES,
      maxMarks: MAX_REPLY_MARKS,
    });
  }

  /** `sinceDate` as YYYY/MM/DD. */
  async list(sinceDate: string, page?: string): Promise<{ threads: Listed[]; next?: string }> {
    // It goes into Gmail's search, where anything more would widen or change it.
    if (!/^\d{4}\/\d{2}\/\d{2}$/.test(sinceDate)) throw new MailError('refused', false);
    const args = {
      query: `in:inbox after:${sinceDate}`,
      pageSize: PAGE_SIZE,
      pageToken: page,
      view: 'THREAD_VIEW_METADATA_ONLY',
    };
    const { threads, nextPageToken } = await this.#call('search_threads', args, search);
    return {
      threads: threads.map(({ id, messageCount, messages }) => ({
        threadId: id,
        count: messageCount,
        ids: messages.map((one) => one.id),
      })),
      ...(nextPageToken ? { next: nextPageToken } : {}),
    };
  }

  async read(threadId: string): Promise<Mail[]> {
    const args = { threadId, messageFormat: 'PLAIN_TEXT' };
    const found = await this.#call('get_thread', args, thread);
    if (found.id !== threadId) throw new MailError('bad_reply', true);
    return found.messages
      .filter(({ labelIds }) => labelIds.includes('INBOX'))
      .map(({ id, at, subject, plaintextBody, from, fromName }) => {
        return { id, at, subject, text: plaintextBody, from, fromName };
      });
  }

  close(): void {
    this.#client.close();
  }

  async #call<T extends z.ZodType>(
    tool: string,
    args: Record<string, unknown>,
    schema: T,
  ): Promise<z.infer<T>> {
    const before = this.#calls;
    let output: unknown;
    try {
      output = await this.#client.call(tool, args, { writes: false });
    } catch (error) {
      // A wrong mailbox, and what `beforeRequest` threw, are passed on.
      if (!(error instanceof GoogleError)) throw error;
      throw new MailError(KINDS.get(error.kind) ?? 'unreachable', this.#calls !== before);
    }
    const read = schema.safeParse(output);
    // The error is not passed on: it can quote the reply.
    if (!read.success) throw new MailError('bad_reply', true);
    return read.data;
  }
}
