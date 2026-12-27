// A loopback imitation of the Google Calendar API v3 and of the token address, backed by the fake
// calendar. What it answers is what `src/calendar/google.ts` expects, not what Google is known to
// do: the status codes, above all, are not in Google's API description.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { CalendarError, type CalEvent, type CalendarErrorKind } from '../src/calendar/types.ts';
import type { FakeCalendar } from './calendar.ts';

export type ApiRequest = {
  method: string;
  /** Path and query, as received. */
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
};

/** Answers one request in place of the imitation. */
export type Answer = (response: ServerResponse, request: ApiRequest) => void;

export const FAKE_CREDENTIALS = {
  clientId: 'made-up-client-id',
  clientSecret: 'made-up-client-secret',
  refreshToken: 'made-up-refresh-token',
};

const STATUS: Partial<Record<CalendarErrorKind, number>> = {
  auth_expired: 401,
  not_found: 404,
  conflict: 412,
  duplicate: 409,
};

export const reply = (response: ServerResponse, status: number, body?: unknown): void => {
  response.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' });
  response.end(body === undefined ? undefined : JSON.stringify(body));
};

/** As the service writes an event: what has its default value is left out. */
export function asReply(event: CalEvent): object {
  const written: Record<string, unknown> = { kind: 'calendar#event', ...event };
  for (const field of ['summary', 'description', 'location']) {
    if (written[field] === '') delete written[field];
  }
  if (event.transparency === 'opaque') delete written.transparency;
  return written;
}

export class FakeGoogleApi {
  /** Every request to the calendar, oldest first. */
  readonly requests: ApiRequest[] = [];
  /** Every request for a token. */
  readonly refreshes: ApiRequest[] = [];
  readonly baseUrl: string;
  readonly tokenUrl: string;
  /** On 127.0.0.1. */
  readonly port: number;
  #calendar: FakeCalendar;
  #answers: Answer[] = [];
  #tokenAnswers: Answer[] = [];
  #issued = new Set<string>();
  #close: () => Promise<void>;
  #sockets: Set<Socket>;

  static async start(calendar: FakeCalendar): Promise<FakeGoogleApi> {
    let api: FakeGoogleApi | undefined;
    const server = createServer((incoming, response) => void api!.#serve(incoming, response));
    const sockets = new Set<Socket>();
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    api = new FakeGoogleApi(calendar, `http://127.0.0.1:${port}`, sockets, async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return api;
  }

  private constructor(
    calendar: FakeCalendar,
    origin: string,
    sockets: Set<Socket>,
    close: () => Promise<void>,
  ) {
    this.#calendar = calendar;
    this.port = Number(new URL(origin).port);
    this.baseUrl = `${origin}/calendar/v3/`;
    this.tokenUrl = `${origin}/token`;
    this.#close = close;
    this.#sockets = sockets;
  }

  /** The connections to it that are open now. */
  get openConnections(): number {
    return this.#sockets.size;
  }

  /** The next request to the calendar gets this answer. */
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

  async #serve(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const request: ApiRequest = {
      method: incoming.method ?? '',
      url: incoming.url ?? '',
      headers: incoming.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    };
    if (request.url === '/token') return this.#token(request, response);
    this.requests.push(request);
    const answer = this.#answers.shift();
    if (answer) return answer(response, request);
    try {
      await this.#calendarRequest(request, response);
    } catch (error) {
      if (!(error instanceof CalendarError)) return reply(response, 400, { error: { code: 400 } });
      const status = STATUS[error.kind];
      // No network, or a lost reply: the connection just ends.
      if (status === undefined) return void response.socket?.destroy();
      reply(response, status, { error: { code: status } });
    }
  }

  #token(request: ApiRequest, response: ServerResponse): void {
    this.refreshes.push(request);
    const answer = this.#tokenAnswers.shift();
    if (answer) return answer(response, request);
    // A grant that has ended is refused here, as RFC 6749 section 5.2 says.
    if (this.#calendar.authExpired) return reply(response, 400, { error: 'invalid_grant' });
    const form = new URLSearchParams(request.body);
    const { clientId, clientSecret, refreshToken } = FAKE_CREDENTIALS;
    if (
      request.method !== 'POST' ||
      form.get('grant_type') !== 'refresh_token' ||
      form.get('client_id') !== clientId ||
      form.get('client_secret') !== clientSecret ||
      form.get('refresh_token') !== refreshToken
    ) {
      return reply(response, 400, { error: 'invalid_grant' });
    }
    const token = `made-up-access-token-${this.refreshes.length}`;
    this.#issued.add(`Bearer ${token}`);
    reply(response, 200, { access_token: token, expires_in: 3600, token_type: 'Bearer' });
  }

  async #calendarRequest(request: ApiRequest, response: ServerResponse): Promise<void> {
    if (!this.#issued.has(request.headers.authorization ?? '')) {
      return reply(response, 401, { error: { code: 401 } });
    }
    const url = new URL(request.url, this.baseUrl);
    const match = /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(url.pathname);
    if (!match || decodeURIComponent(match[1]) !== this.#calendar.calendarId) {
      return reply(response, 404, { error: { code: 404 } });
    }
    const id = match[2] === undefined ? undefined : decodeURIComponent(match[2]);
    const query = url.searchParams;
    const sendUpdates = query.get('sendUpdates') as 'all' | 'none';
    const ifMatch = request.headers['if-match'] ?? '';
    const calendar = this.#calendar;

    if (request.method === 'GET' && id === undefined) {
      const pageToken = query.get('pageToken');
      const page = await calendar.listEvents({
        timeMin: query.get('timeMin')!,
        timeMax: query.get('timeMax')!,
        ...(pageToken === null ? {} : { pageToken }),
      });
      const { nextPageToken } = page;
      return reply(response, 200, {
        kind: 'calendar#events',
        items: page.events.map(asReply),
        ...(nextPageToken ? { nextPageToken } : {}),
      });
    }
    if (request.method === 'GET') {
      const event = await calendar.getEvent(id!);
      if (!event) return reply(response, 404, { error: { code: 404 } });
      return reply(response, 200, asReply(event));
    }
    if (request.method === 'POST' && id === undefined) {
      const event = await calendar.insertEvent(JSON.parse(request.body), { sendUpdates });
      return reply(response, 200, asReply(event));
    }
    if (request.method === 'PATCH' && id !== undefined) {
      const { start, end } = JSON.parse(request.body);
      const time = { start: start.dateTime, end: end.dateTime, timeZone: start.timeZone };
      const event = await calendar.patchEventTime(id, time, { ifMatch, sendUpdates });
      return reply(response, 200, asReply(event));
    }
    if (request.method === 'DELETE' && id !== undefined) {
      await calendar.deleteEvent(id, { ifMatch, sendUpdates });
      return reply(response, 204);
    }
    reply(response, 405, { error: { code: 405 } });
  }
}
