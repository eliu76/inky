// What the imitations of Google's MCP servers share: the messages of a call, the token address, and
// the answers a test puts in their place.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { bodyOf, json, send, type Answer as LoopbackAnswer, type Loopback } from './loopback.ts';

export { drop, held, json, send } from './loopback.ts';

export type Credentials = { clientId: string; clientSecret: string; refreshToken: string };

export type ToolParams = {
  name: string;
  arguments: Record<string, any>;
  _meta?: Record<string, unknown>;
  requestState?: string;
  inputResponses?: unknown;
};

export type McpRequest = {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
  /** The JSON-RPC message of a call; empty for a token request. */
  message: { jsonrpc: string; id: number; method: string; params: ToolParams };
};

/** Answers one request in place of the imitation. */
export type Answer = LoopbackAnswer<McpRequest>;

/** An approval form, as in Google's guide. */
export function approvalForm(choices: unknown[] = ['ALLOW_ONCE', 'DENY_ONCE'], state = 'state-1') {
  const approval_choice = {
    method: 'elicitation/create',
    params: {
      mode: 'form',
      message: '**Made-up preview**',
      requestedSchema: {
        type: 'object',
        required: ['approval_choice'],
        properties: { approval_choice: { type: 'string', title: 'Allow?', enum: choices } },
      },
    },
  };
  return { resultType: 'input_required', inputRequests: { approval_choice }, requestState: state };
}

export const toolOutput = (output: unknown) => ({
  resultType: 'complete',
  structuredContent: output,
  content: [{ type: 'text', text: JSON.stringify(output) }],
});

export const toolError = (reason?: string) => ({
  resultType: 'complete',
  isError: true,
  content: [{ type: 'text', text: 'Made-up error.' }],
  ...(reason ? { _meta: { 'google.com/error': { code: 400, details: [{ reason }] } } } : {}),
});

/** The JSON-RPC reply to a call. */
export const messageFor = (request: McpRequest, result: unknown) => ({
  jsonrpc: '2.0',
  id: request.message.id,
  result,
});

export const sse = (response: ServerResponse, ...messages: unknown[]): void =>
  send(
    response,
    'text/event-stream',
    messages.map((one) => `event: message\ndata: ${JSON.stringify(one)}\n\n`).join(''),
  );

export const answerWith =
  (result: unknown): Answer =>
  (response, request) =>
    json(response, messageFor(request, result));

export abstract class FakeMcpServer {
  /** Every call, oldest first. */
  readonly requests: McpRequest[] = [];
  /** Every request for a token. */
  readonly refreshes: McpRequest[] = [];
  readonly url: string;
  readonly tokenUrl: string;
  #credentials: Credentials;
  #answers: Answer[] = [];
  #tokenAnswers: Answer[] = [];
  #issued = new Set<string>();
  #close: () => Promise<void>;

  protected constructor({ origin, close }: Loopback, credentials: Credentials) {
    this.url = `${origin}/mcp/v1`;
    this.tokenUrl = `${origin}/token`;
    this.#credentials = credentials;
    this.#close = close;
  }

  /** The next call without an answer of its own gets this one. */
  next(answer: Answer): void {
    this.#answers.push(answer);
  }

  /** The next request for a token gets this answer. */
  nextToken(answer: Answer): void {
    this.#tokenAnswers.push(answer);
  }

  close(): Promise<void> {
    return this.#close();
  }

  /** Access has ended: no token is given, and none is taken. */
  protected abstract expired(): boolean;
  /** What a token reply holds besides the token. */
  protected abstract grant(): object;
  /** Answers a call that came with a good token. */
  protected abstract respond(request: McpRequest, response: ServerResponse): Promise<void>;

  protected async serve(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await bodyOf(incoming);
    const token = incoming.url === '/token';
    const request: McpRequest = {
      method: incoming.method ?? '',
      url: incoming.url ?? '',
      headers: incoming.headers,
      body,
      message: token ? ({} as McpRequest['message']) : JSON.parse(body),
    };
    (token ? this.refreshes : this.requests).push(request);
    const right = () =>
      void (token ? this.#token(request, response) : this.#authorized(request, response));
    const answer = (token ? this.#tokenAnswers : this.#answers).shift();
    if (answer) return answer(response, request, right);
    right();
  }

  async #authorized(request: McpRequest, response: ServerResponse): Promise<void> {
    if (request.url !== '/mcp/v1') return json(response, {}, 404);
    if (!this.#issued.has(request.headers.authorization ?? '')) return json(response, {}, 401);
    if (this.expired()) return json(response, {}, 401);
    await this.respond(request, response);
  }

  #token(request: McpRequest, response: ServerResponse): void {
    const form = new URLSearchParams(request.body);
    const { clientId, clientSecret, refreshToken } = this.#credentials;
    if (
      this.expired() ||
      form.get('grant_type') !== 'refresh_token' ||
      form.get('client_id') !== clientId ||
      form.get('client_secret') !== clientSecret ||
      form.get('refresh_token') !== refreshToken
    ) {
      return json(response, { error: 'invalid_grant' }, 400);
    }
    const token = `made-up-access-token-${this.refreshes.length}`;
    this.#issued.add(`Bearer ${token}`);
    json(response, {
      access_token: token,
      expires_in: 3600,
      token_type: 'Bearer',
      ...this.grant(),
    });
  }
}
