// A loopback imitation of the Telegram Bot API: `getUpdates`, `sendMessage` and `getMe`. It follows
// https://core.telegram.org/bots/api as transcribed by the types of `@grammyjs/types` 5.2.0; the
// page itself could not be read. Not in those types, and so unconfirmed: the status codes and
// descriptions of errors, and that a second poll ends the first one.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/** Made up. It has the shape of a token and belongs to no bot. */
export const FAKE_TOKEN = '1234567:made-up-token-for-tests-only';
export const FAKE_USER = 1000001;

export type BotRequest = { method: string; path: string; body: Record<string, unknown> };

/** Answers one request in place of the imitation. */
export type Answer = (response: ServerResponse, request: BotRequest) => void;

export type Update = { update_id: number; [kind: string]: unknown };

export const reply = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(typeof body === 'string' ? body : JSON.stringify(body));
};

export const refuse = (
  response: ServerResponse,
  status: number,
  description: string,
  parameters?: { retry_after: number },
): void => reply(response, status, { ok: false, error_code: status, description, parameters });

const limitOf = (limit: unknown): number =>
  typeof limit === 'number' ? Math.min(Math.max(limit, 1), 100) : 100;

type Waiting = { response: ServerResponse; limit: number; timer: NodeJS.Timeout };

export class FakeTelegramApi {
  /** Every request, oldest first. */
  readonly requests: BotRequest[] = [];
  /** Texts accepted by `sendMessage`. */
  readonly sent: string[] = [];
  /** Updates not yet confirmed. */
  pending: Update[] = [];
  /** The number of the next update. */
  nextId = 500;
  /** Seconds since the Unix epoch, for new messages. */
  now = () => Math.floor(Date.now() / 1000);
  readonly port: number;
  #answers = new Map<string, Answer[]>();
  #waiting?: Waiting;
  #messages = 0;
  #server: Server;
  #sockets = new Set<Socket>();
  /** How many connections were ever opened to it. */
  connections = 0;

  static async start(): Promise<FakeTelegramApi> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return new FakeTelegramApi(server);
  }

  private constructor(server: Server) {
    this.#server = server;
    this.port = (server.address() as AddressInfo).port;
    // An idle connection is never ended from here, so that a test sees whether the client does.
    server.keepAliveTimeout = 0;
    server.on('connection', (socket) => {
      this.connections++;
      this.#sockets.add(socket);
      socket.on('close', () => this.#sockets.delete(socket));
    });
    server.on('request', (incoming, response) => void this.#serve(incoming, response));
  }

  /** The connections to it that are open now. */
  get openConnections(): number {
    return this.#sockets.size;
  }

  /** The next request of this method gets this answer. */
  next(method: 'getUpdates' | 'sendMessage' | 'getMe', answer: Answer): void {
    this.#answers.set(method, [...(this.#answers.get(method) ?? []), answer]);
    // A poll that is being held ends, so that the answer is soon used.
    if (method === 'getUpdates') this.#release();
  }

  /** A message from the user in the private chat. `fields` replace or add to its own. */
  say(text: string, fields: Record<string, unknown> = {}): Update {
    return this.push({ message: this.message({ text, ...fields }) });
  }

  message(fields: Record<string, unknown>): Record<string, unknown> {
    return {
      message_id: ++this.#messages,
      from: { id: FAKE_USER, is_bot: false, first_name: 'Owner' },
      chat: { id: FAKE_USER, type: 'private' },
      date: this.now(),
      ...fields,
    };
  }

  push(kinds: Record<string, unknown>): Update {
    const update = { update_id: this.nextId++, ...kinds };
    this.pending.push(update);
    this.#release();
    return update;
  }

  /** Forgets what `offset` confirms, and gives what `limit` allows of the rest. */
  take({ offset, limit }: Record<string, unknown>): Update[] {
    const from = typeof offset === 'number' ? offset : 0;
    // A higher offset confirms, and so forgets, all before it. A negative one keeps only the last.
    if (from < 0) this.pending = this.pending.slice(from);
    else this.pending = this.pending.filter((update) => update.update_id >= from);
    return this.pending.slice(0, limitOf(limit));
  }

  close(): Promise<void> {
    if (this.#waiting) clearTimeout(this.#waiting.timer);
    this.#waiting = undefined;
    for (const socket of this.#sockets) socket.destroy();
    return new Promise((resolve) => this.#server.close(() => resolve()));
  }

  #release(): void {
    const waiting = this.#waiting;
    if (!waiting) return;
    this.#waiting = undefined;
    clearTimeout(waiting.timer);
    reply(waiting.response, 200, { ok: true, result: this.pending.slice(0, waiting.limit) });
  }

  async #serve(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of incoming) chunks.push(chunk as Buffer);
    } catch {
      return;
    }
    const path = incoming.url ?? '';
    const [, token, method] = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(path) ?? [];
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      return refuse(response, 400, 'Bad Request');
    }
    const request = { method: method ?? '', path, body };
    this.requests.push(request);
    const answer = this.#answers.get(request.method)?.shift();
    if (answer) return answer(response, request);
    if (token !== FAKE_TOKEN) return refuse(response, 401, 'Unauthorized');
    // Method names are case-insensitive.
    switch (request.method.toLowerCase()) {
      case 'getme':
        return reply(response, 200, {
          ok: true,
          result: { id: 1234567, is_bot: true, first_name: 'Inky', username: 'made_up_bot' },
        });
      case 'sendmessage':
        return this.#send(response, body);
      case 'getupdates':
        return this.#updates(response, body);
      default:
        return refuse(response, 404, 'Not Found');
    }
  }

  #send(response: ServerResponse, { chat_id: chatId, text }: Record<string, unknown>): void {
    if (String(chatId) !== String(FAKE_USER)) {
      return refuse(response, 400, 'Bad Request: chat not found');
    }
    if (typeof text !== 'string' || text === '') {
      return refuse(response, 400, 'Bad Request: message text is empty');
    }
    if (text.length > 4096) return refuse(response, 400, 'Bad Request: message is too long');
    this.sent.push(text);
    reply(response, 200, {
      ok: true,
      result: {
        message_id: ++this.#messages,
        chat: { id: FAKE_USER, type: 'private' },
        date: this.now(),
        text,
      },
    });
  }

  #updates(response: ServerResponse, body: Record<string, unknown>): void {
    // Another poll ends the one that is held.
    if (this.#waiting) {
      clearTimeout(this.#waiting.timer);
      refuse(this.#waiting.response, 409, 'Conflict: terminated by other getUpdates request');
      this.#waiting = undefined;
    }
    const result = this.take(body);
    const limit = limitOf(body.limit);
    const seconds = typeof body.timeout === 'number' ? body.timeout : 0;
    if (this.pending.length > 0 || seconds <= 0) {
      return reply(response, 200, { ok: true, result });
    }
    const timer = setTimeout(() => this.#release(), seconds * 1000);
    this.#waiting = { response, limit, timer };
    response.on('close', () => {
      if (this.#waiting?.response !== response) return;
      clearTimeout(timer);
      this.#waiting = undefined;
    });
  }
}
