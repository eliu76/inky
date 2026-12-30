// A loopback imitation of Google's Gmail MCP server and of the token address, backed by the fake
// mailbox. The two reading tools take and give the fields of Google's tool pages; where a result
// holds its output, the form of dates and of `sender`, and which 5 mails a search shows are assumed,
// not known. So is that a refresh gives an `id_token`.

import type { ServerResponse } from 'node:http';
import { listen, type Loopback } from './loopback.ts';
import type { FakeMail, FakeMailbox } from './mail.ts';
import {
  drop,
  FakeMcpServer,
  json,
  messageFor,
  toolOutput,
  type McpRequest,
  type ToolParams,
} from './mcp-server.ts';

export const MAIL_CREDENTIALS = {
  clientId: 'made-up-mail-client-id',
  clientSecret: 'made-up-mail-client-secret',
  refreshToken: 'made-up-mail-refresh-token',
};

export const MAIL_ADDRESS = 'inky.inbox@example.com';

const READ_ONLY_SCOPE = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'openid',
  // What Google calls the scope `email` in its replies, from memory.
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

export class FakeGmailMcp extends FakeMcpServer {
  /** The mailbox that was signed in to. */
  address: string | undefined = MAIL_ADDRESS;
  scope = READ_ONLY_SCOPE;
  /** Which of the two times of a mail Google gives is not known. */
  internalDate = true;
  #mailbox: FakeMailbox;

  static async start(mailbox: FakeMailbox): Promise<FakeGmailMcp> {
    let fake: FakeGmailMcp | undefined;
    const server = await listen((incoming, response) => fake!.serve(incoming, response));
    fake = new FakeGmailMcp(mailbox, server);
    return fake;
  }

  private constructor(mailbox: FakeMailbox, server: Loopback) {
    super(server, MAIL_CREDENTIALS);
    this.#mailbox = mailbox;
  }

  protected expired(): boolean {
    return this.#mailbox.authExpired;
  }

  /** The scope, and an `id_token` that names the mailbox. Its signature is not one. */
  protected grant(): object {
    const seconds = Math.floor(this.#mailbox.clock.now().getTime() / 1000);
    const claims = {
      iss: 'https://accounts.google.com',
      aud: MAIL_CREDENTIALS.clientId,
      sub: '100000000000000000001',
      email: this.address,
      email_verified: true,
      iat: seconds,
      exp: seconds + 3600,
    };
    const idToken = `${part({ alg: 'RS256' })}.${part(claims)}.bWFkZS11cA`;
    return { scope: this.scope, ...(this.address === undefined ? {} : { id_token: idToken }) };
  }

  protected async respond(request: McpRequest, response: ServerResponse): Promise<void> {
    if (this.#mailbox.offline) return drop(response);
    const output = this.#run(request.message.params);
    if (output) return json(response, messageFor(request, toolOutput(output)));
    const { id } = request.message;
    json(response, { jsonrpc: '2.0', id, error: { code: -32602, message: 'Made-up error.' } });
  }

  /** What the tool gives; nothing for another tool or other arguments: this server only reads. */
  #run({ name, arguments: args }: ToolParams): object | undefined {
    if (name === 'search_threads') {
      const since = /^in:inbox after:(\d{4}\/\d{2}\/\d{2})$/.exec(args.query)?.[1];
      const metadata = args.view === 'THREAD_VIEW_METADATA_ONLY';
      if (!since || !metadata || !(args.pageSize <= 50)) return undefined;
      const { threads, next } = this.#mailbox.page(since, args.pageToken);
      if (threads.length === 0) return {};
      return {
        threads: threads.map(({ threadId, count, ids }) => ({
          id: threadId,
          messageCount: count,
          messages: this.#mailbox
            .conversation(threadId)
            .filter((mail) => ids.includes(mail.id))
            .map((mail) => ({ id: mail.id, ...this.#times(mail) })),
        })),
        ...(next ? { nextPageToken: next } : {}),
      };
    }
    if (name === 'get_thread' && args.messageFormat === 'PLAIN_TEXT') {
      const mails = this.#mailbox.conversation(args.threadId);
      if (mails.length === 0) return undefined;
      return {
        id: args.threadId,
        messages: mails.map((mail) => ({
          id: mail.id,
          subject: mail.subject,
          sender: mail.from,
          addressDisplayNames: [{ emailAddress: mail.from, displayName: mail.fromName }],
          ...this.#times(mail),
          labelIds: mail.labels,
          plaintextBody: mail.text,
        })),
      };
    }
    return undefined;
  }

  #times({ at }: FakeMail) {
    return {
      date: new Date(at).toISOString(),
      ...(this.internalDate ? { internalDate: String(at) } : {}),
    };
  }
}
