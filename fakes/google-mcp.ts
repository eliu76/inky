// A loopback imitation of Google's Calendar MCP server and of the token address, backed by the fake
// calendar. The five tools take and give the fields of Google's tool pages; the headers, the errors
// and where a result holds its output are assumed, not known.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import {
  CalendarError,
  type CalEvent,
  type SendUpdates,
  type Visibility,
} from '../src/calendar/types.ts';
import { formatRfc3339 } from '../src/time.ts';
import type { Clock } from '../src/types.ts';
import type { FakeCalendar } from './calendar.ts';
import { FakeClock } from './clock.ts';

export const FAKE_CREDENTIALS = {
  clientId: 'made-up-client-id',
  clientSecret: 'made-up-client-secret',
  refreshToken: 'made-up-refresh-token',
};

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
export type Answer = (response: ServerResponse, request: McpRequest) => void;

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

export function send(response: ServerResponse, type: string, text: string, status = 200): void {
  response.writeHead(status, { 'content-type': type });
  response.end(text);
}

export const json = (response: ServerResponse, body: unknown, status = 200): void =>
  send(response, 'application/json', JSON.stringify(body), status);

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

/** The connection ends without a reply. */
export const drop: Answer = (response) => void response.socket?.destroy();

const EVENT_TYPES: Record<string, string> = {
  default: 'DEFAULT',
  outOfOffice: 'OUT_OF_OFFICE',
  focusTime: 'FOCUS_TIME',
  workingLocation: 'WORKING_LOCATION',
  birthday: 'BIRTHDAY',
  fromGmail: 'FROM_GMAIL',
};
/** What `list_events` gives if no type is named. */
const LISTED_TYPES = ['DEFAULT', 'OUT_OF_OFFICE', 'FOCUS_TIME', 'FROM_GMAIL'];

/** An event as the tools give it: no `etag` and no `transparency`, but `updated`. */
export function asToolEvent({ etag, transparency, eventType, ...event }: CalEvent): object {
  const version = Number(etag.slice(1, -1));
  const written: Record<string, unknown> = {
    ...event,
    updated: new Date(Date.UTC(2026, 0, 1) + version * 1000).toISOString(),
    eventType: EVENT_TYPES[eventType] ?? eventType,
    availability: transparency === 'transparent' ? 'AVAILABILITY_FREE' : 'AVAILABILITY_BUSY',
  };
  for (const field of ['summary', 'description', 'location']) {
    if (written[field] === '') delete written[field];
  }
  return written;
}

export class FakeGoogleMcp {
  /** Every call, oldest first. */
  readonly requests: McpRequest[] = [];
  /** Every request for a token. */
  readonly refreshes: McpRequest[] = [];
  readonly url: string;
  readonly tokenUrl: string;
  #calendar: FakeCalendar;
  #clock: Clock;
  #answers: (Answer | undefined)[] = [];
  #tokenAnswers: Answer[] = [];
  #issued = new Set<string>();
  /** The calls that wait for the answer to their form, by `requestState`. */
  #asked = new Map<string, Pick<ToolParams, 'name' | 'arguments'>>();
  #forms = 0;
  #ids = 0;
  #asks = 0;
  #close: () => Promise<void>;

  static async start(
    calendar: FakeCalendar,
    clock: Clock = new FakeClock(),
  ): Promise<FakeGoogleMcp> {
    let fake: FakeGoogleMcp | undefined;
    const server = createServer((incoming, response) => void fake!.#serve(incoming, response));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    fake = new FakeGoogleMcp(calendar, clock, `http://127.0.0.1:${port}`, async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    return fake;
  }

  private constructor(
    calendar: FakeCalendar,
    clock: Clock,
    origin: string,
    close: () => Promise<void>,
  ) {
    this.#calendar = calendar;
    this.#clock = clock;
    this.url = `${origin}/mcp/v1`;
    this.tokenUrl = `${origin}/token`;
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

  /** The next call asks for approval first: it runs when it is sent again with the answer. */
  askNext(): void {
    this.#asks++;
  }

  close(): Promise<void> {
    return this.#close();
  }

  async #serve(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const token = incoming.url === '/token';
    const request: McpRequest = {
      method: incoming.method ?? '',
      url: incoming.url ?? '',
      headers: incoming.headers,
      body,
      message: token ? ({} as McpRequest['message']) : JSON.parse(body),
    };
    if (token) return this.#token(request, response);
    this.requests.push(request);
    const answer = this.#answers.shift();
    if (answer) return answer(response, request);
    if (request.url !== '/mcp/v1') return json(response, {}, 404);
    if (!this.#issued.has(request.headers.authorization ?? '')) return json(response, {}, 401);
    if (this.#calendar.authExpired) return json(response, {}, 401);
    try {
      json(response, messageFor(request, await this.#call(request.message.params)));
    } catch (error) {
      if (error instanceof CalendarError) {
        // No network, or a lost reply: the connection just ends.
        if (error.kind === 'unreachable' || error.kind === 'unknown_result')
          return drop(response, request);
        return json(response, messageFor(request, toolError()));
      }
      const { id } = request.message;
      json(response, { jsonrpc: '2.0', id, error: { code: -32602, message: 'Made-up error.' } });
    }
  }

  #token(request: McpRequest, response: ServerResponse): void {
    this.refreshes.push(request);
    const answer = this.#tokenAnswers.shift();
    if (answer) return answer(response, request);
    const form = new URLSearchParams(request.body);
    const { clientId, clientSecret, refreshToken } = FAKE_CREDENTIALS;
    if (
      this.#calendar.authExpired ||
      form.get('grant_type') !== 'refresh_token' ||
      form.get('client_id') !== clientId ||
      form.get('client_secret') !== clientSecret ||
      form.get('refresh_token') !== refreshToken
    ) {
      return json(response, { error: 'invalid_grant' }, 400);
    }
    const token = `made-up-access-token-${this.refreshes.length}`;
    this.#issued.add(`Bearer ${token}`);
    json(response, { access_token: token, expires_in: 3600, token_type: 'Bearer' });
  }

  /** The result of a call: a form, or what the tool gave. */
  async #call({ name, arguments: args, requestState, inputResponses }: ToolParams) {
    const asked = this.#asked.get(requestState ?? '');
    const bound = asked && isDeepStrictEqual(asked, { name, arguments: args });
    if (requestState !== undefined && bound) {
      this.#asked.delete(requestState);
      const answer = (inputResponses as any)?.approval_choice;
      const allowed = answer?.action === 'accept' && answer.content?.approval_choice;
      if (allowed !== 'ALLOW_ONCE') return toolError('UserDeniedAction');
    } else if (requestState !== undefined || this.#asks > 0) {
      if (requestState === undefined) this.#asks--;
      const state = `made-up-state-${++this.#forms}`;
      this.#asked.set(state, { name, arguments: args });
      return approvalForm(undefined, state);
    }
    return toolOutput(await this.#run(name, args));
  }

  async #run(name: string, args: Record<string, any>): Promise<object> {
    const calendar = this.#calendar;
    if ((args.calendarId ?? 'primary') !== calendar.calendarId) {
      throw new CalendarError('not_found');
    }
    // Google's tool pages name no such value.
    if (args.visibility === 'confidential') throw new Error('no such visibility');
    // Google sends mail to everyone unless the call says otherwise.
    const sendUpdates: SendUpdates = args.notificationLevel === 'NONE' ? 'none' : 'all';
    const current = () => calendar.events().find((event) => event.id === args.eventId);

    switch (name) {
      case 'list_events': {
        const { endTime, pageSize = 100, pageToken } = args;
        const own = calendar.pageSize;
        calendar.pageSize = Math.min(pageSize, 250, own);
        // The calendar has made its page when the call returns.
        const listed = calendar.listEvents({
          timeMin: args.startTime ?? formatRfc3339(this.#clock.now(), calendar.timeZone),
          timeMax: endTime,
          ...(pageToken === undefined ? {} : { pageToken }),
        });
        calendar.pageSize = own;
        const page = await listed;
        const types: string[] = args.eventType?.length ? args.eventType : LISTED_TYPES;
        const events = page.events.filter((event) =>
          types.includes(EVENT_TYPES[event.eventType] ?? event.eventType),
        );
        return {
          timeZone: calendar.timeZone,
          ...(events.length ? { events: events.map(asToolEvent) } : {}),
          ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}),
        };
      }
      case 'get_event': {
        const event = await calendar.getEvent(args.eventId);
        if (!event) throw new CalendarError('not_found');
        return asToolEvent(event);
      }
      case 'create_event': {
        const { startTime, endTime, timeZone, attendees, availability } = args;
        const event = await calendar.insertEvent(
          {
            id: `mcp${String(++this.#ids).padStart(5, '0')}`,
            summary: args.summary,
            description: args.description ?? '',
            location: args.location ?? '',
            transparency: availability === 'AVAILABILITY_FREE' ? 'transparent' : 'opaque',
            start: { dateTime: startTime, timeZone },
            end: { dateTime: endTime, timeZone },
            ...(attendees?.length ? { attendees } : {}),
            ...(args.visibility ? { visibility: args.visibility as Visibility } : {}),
          },
          { sendUpdates },
        );
        return asToolEvent(event);
      }
      case 'update_event': {
        const time = { start: args.startTime, end: args.endTime, timeZone: args.timeZone };
        const ifMatch = current()?.etag ?? '';
        const options = { ifMatch, sendUpdates };
        return asToolEvent(await calendar.patchEventTime(args.eventId, time, options));
      }
      case 'delete_event': {
        const ifMatch = current()?.etag ?? '';
        await calendar.deleteEvent(args.eventId, { ifMatch, sendUpdates });
        return asToolEvent(current()!);
      }
      default:
        throw new Error('no such tool');
    }
  }
}
