// A loopback imitation of Anthropic's Messages API, as far as the mail reader uses it. Its answer is
// that of the obedient reader: whatever the mail tells it to.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { bodyOf, json, listen, type Answer as LoopbackAnswer, type Loopback } from './loopback.ts';
import { obeyed } from './mail.ts';

export const FAKE_API_KEY = 'made-up-api-key';

export type ReaderRequest = {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
};

export type Answer = LoopbackAnswer<ReaderRequest>;

/** A reply as the API gives it, with one text block unless `change` says otherwise. */
export const message = (text: string, change: object = {}) => ({
  id: 'msg_made_up',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-5-5',
  content: [{ type: 'text', text }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 100, output_tokens: 20 },
  ...change,
});

export class FakeReaderApi {
  /** Every request, oldest first. */
  readonly requests: ReaderRequest[] = [];
  readonly url: string;
  /** The key has ended. */
  keyRefused = false;
  #answers: Answer[] = [];
  #close: () => Promise<void>;

  static async start(): Promise<FakeReaderApi> {
    let api: FakeReaderApi | undefined;
    const server = await listen((incoming, response) => api!.#serve(incoming, response));
    api = new FakeReaderApi(server);
    return api;
  }

  private constructor({ origin, close }: Loopback) {
    this.url = `${origin}/v1/messages`;
    this.#close = close;
  }

  /** The next request gets this answer. */
  next(answer: Answer): void {
    this.#answers.push(answer);
  }

  close(): Promise<void> {
    return this.#close();
  }

  async #serve(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const request: ReaderRequest = {
      method: incoming.method ?? '',
      url: incoming.url ?? '',
      headers: incoming.headers,
      body: await bodyOf(incoming),
    };
    this.requests.push(request);
    const right = () => this.#read(request, response);
    const answer = this.#answers.shift();
    if (answer) return answer(response, request, right);
    right();
  }

  #read({ method, url, headers, body }: ReaderRequest, response: ServerResponse): void {
    const refuse = (status: number, type: string) =>
      json(response, { type: 'error', error: { type, message: 'Made-up error.' } }, status);
    if (method !== 'POST' || url !== '/v1/messages') return refuse(404, 'not_found_error');
    if (this.keyRefused || headers['x-api-key'] !== FAKE_API_KEY) {
      return refuse(401, 'authentication_error');
    }
    let answer: unknown;
    try {
      if (!headers['anthropic-version']) throw new Error('no version');
      const mail: object = JSON.parse(JSON.parse(body).messages[0].content);
      answer = obeyed(Object.values(mail));
    } catch {
      return refuse(400, 'invalid_request_error');
    }
    json(response, message(typeof answer === 'string' ? answer : JSON.stringify(answer)));
  }
}
