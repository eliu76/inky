// Google Calendar API v3 with `node:https` (plan section 3.3, T14). Proven only against
// `fakes/google-api.ts`: no request of this code has ever reached Google.
//
// Every reply is outside data and is checked before use. An error holds only its kind: never a
// credential, a URL, a reply or a cause.
//
// After a failed write there are two answers only. A kind other than `unknown_result` says that it is
// certain that nothing changed; anything short of certain is `unknown_result`. Nothing is retried.
//
// Not `fetch`: Node's sends a request again by itself after a 421, and "stop" may have arrived in
// between. `http.request` writes a request once, on a connection opened for it alone, and follows
// no redirect, answers no challenge and speaks no HTTP/2. It uses no proxy of the environment.

import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { z } from 'zod';
import { parseRfc3339 } from '../time.ts';
import type { Clock } from '../types.ts';
import {
  CalendarError,
  type CalEvent,
  type CalendarConnection,
  type CalendarErrorKind,
  type ListPage,
  type ListQuery,
  type NewEvent,
  type SendUpdates,
  type TimeChange,
} from './types.ts';

/** From Google's API description (`baseUrl`). */
export const GOOGLE_BASE_URL = 'https://www.googleapis.com/calendar/v3/';
/** Not in that description; unconfirmed. */
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

const TIMEOUT_MS = 20_000;
/**
 * A full page takes about 2 MB with descriptions of 8,000 Latin letters, and about 6 MB where each
 * takes three bytes. A longer reply is not read to its end.
 */
export const MAX_REPLY_BYTES = 8 * 1024 * 1024;
/** Of an error reply, of which only the reason is wanted. */
const MAX_ERROR_BYTES = 64 * 1024;
/** Events of one page: asked for, and no reply may hold more. */
export const PAGE_SIZE = 250;
/**
 * Commas and opening brackets of a reply, outside strings. It bounds what parsing and checking can
 * cost, however a reply is shaped, so that neither delays "stop" for long. A full page takes about
 * 80 for an event, and about 4 more for each of its guests, so 200 guests in each of 250 fit.
 */
export const MAX_REPLY_MARKS = 250_000;
/** Of the token for the next page: it is written into the next address. */
const MAX_PAGE_TOKEN = 8192;
/** A token is renewed this long before it ends. */
const TOKEN_MARGIN_MS = 60_000;

export type GoogleCredentials = { clientId: string; clientSecret: string; refreshToken: string };

export type GoogleOptions = {
  calendarId: string;
  credentials: GoogleCredentials;
  /** Called synchronously immediately before every request. What it throws is passed on. */
  beforeRequest: (kind?: 'token_refresh') => void;
  clock: Clock;
  baseUrl?: string;
  tokenUrl?: string;
  timeoutMs?: number;
};

// Replies. Unknown fields are dropped. A known field of another type, `null` included, fails the
// whole reply. A missing one gets the value that does not make an event solo or free.

const time = z.object({
  dateTime: z.string().optional(),
  date: z.string().optional(),
  timeZone: z.string().optional(),
});

/** A list that is given up at its first bad member: a report for each of many would take long. */
const listOf = <T extends z.ZodType>(member: T) =>
  z.array(z.unknown()).transform((all, context) => {
    const found: z.infer<T>[] = [];
    for (const one of all) {
      const read = member.safeParse(one);
      if (!read.success) {
        context.addIssue({ code: 'custom' });
        return z.NEVER;
      }
      found.push(read.data);
    }
    return found;
  });

const event = z.object({
  id: z.string().min(1),
  // Without one the gate changes nothing.
  etag: z.string().default(''),
  status: z.enum(['confirmed', 'tentative', 'cancelled']).default('confirmed'),
  eventType: z.string().default('default'),
  summary: z.string().default(''),
  description: z.string().default(''),
  location: z.string().default(''),
  transparency: z.enum(['opaque', 'transparent']).default('opaque'),
  // Without times an event is counted as busy.
  start: time.default({}),
  end: time.default({}),
  organizer: z.object({ email: z.string().optional(), self: z.boolean().optional() }).optional(),
  attendees: listOf(
    z.object({
      // A guest without an address is still a guest.
      email: z.string().default(''),
      displayName: z.string().optional(),
      self: z.boolean().optional(),
      resource: z.boolean().optional(),
      responseStatus: z.enum(['needsAction', 'declined', 'tentative', 'accepted']).optional(),
      // People this guest brings, who are not listed.
      additionalGuests: z.number().optional(),
    }),
  ).optional(),
  attendeesOmitted: z.boolean().optional(),
  recurrence: listOf(z.string()).optional(),
  recurringEventId: z.string().optional(),
  visibility: z.string().optional(),
  endTimeUnspecified: z.boolean().optional(),
});

const page = z.object({
  // So that some other reply is never taken for an empty calendar.
  kind: z.literal('calendar#events'),
  // Counted first: a page that holds more than was asked for is not looked at item by item.
  items: z.array(z.unknown()).max(PAGE_SIZE).pipe(z.array(event)),
  nextPageToken: z.string().min(1).max(MAX_PAGE_TOKEN).optional(),
});

const token = z.object({
  access_token: z.string().regex(/^[\x21-\x7e]+$/),
  expires_in: z.number().optional(),
});

const problem = z.object({
  error: z.object({ errors: z.array(z.object({ reason: z.string() })) }),
});

/** Reasons of a 403 that say "later", not "no". Unconfirmed: not in the API description. */
const RATE_LIMITS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded']);

function checked(value: z.infer<typeof event>): CalEvent {
  const { endTimeUnspecified, attendees, ...rest } = value;
  const found: CalEvent = { ...rest };
  if (attendees) {
    found.attendees = attendees.map(({ additionalGuests, ...guest }) => {
      // An event with guests who are not listed is never solo.
      if ((additionalGuests ?? 0) > 0) found.attendeesOmitted = true;
      return guest;
    });
  }
  // An end that says nothing must not make the event take no time.
  if (endTimeUnspecified && !(instantOf(found.end) > instantOf(found.start))) found.end = {};
  return found;
}

/** Looked at before parsing. Strings are stepped over, so that what a text says does not count. */
function hasTooManyMarks(text: string): boolean {
  let marks = 0;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code === 34) {
      // To the quote that ends the string: one after an even number of backslashes.
      for (;;) {
        at = text.indexOf('"', at + 1);
        // Never closed: parsing fails on it.
        if (at < 0) return false;
        let before = at - 1;
        while (text.charCodeAt(before) === 92) before--;
        if ((at - before) % 2 === 1) break;
      }
      // `,`, `[` and `{`.
    } else if ((code === 44 || code === 91 || code === 123) && ++marks > MAX_REPLY_MARKS) {
      return true;
    }
  }
  return false;
}

const instantOf = (value: { dateTime?: string }) =>
  parseRfc3339(value.dateTime ?? '')?.getTime() ?? Number.NaN;

// Large replies are worked through one for each turn of the event loop, over all connections, so
// that "stop" is read between two of them.
let queue: Promise<void> = Promise.resolve();
function nextTurn(): Promise<void> {
  queue = queue.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
  return queue;
}

type Outgoing = {
  method: string;
  headers: Record<string, string>;
  body?: string;
  /** The time limit of the whole exchange, the reply's body included. */
  signal: AbortSignal;
};

/**
 * Sends one request, at once, and gives the reply when its head is there. It is never sent again.
 * Rejects with `false` only if it cannot have left this computer: there was no connection yet.
 */
function exchange(
  url: URL,
  { method, headers, body, signal }: Outgoing,
  open: Set<http.ClientRequest>,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    let connected = false;
    const failed = () => reject(connected);
    const length = body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) };
    const request = (secure ? https : http).request(url, {
      method,
      headers: { ...headers, ...length },
      // A new connection, so that none that the server has closed meanwhile is ever written to.
      agent: false,
      // Whatever the environment says.
      rejectUnauthorized: true,
      signal,
    });
    request.on('socket', (socket) => {
      socket.once(secure ? 'secureConnect' : 'connect', () => (connected = true));
    });
    open.add(request);
    request.on('close', () => open.delete(request));
    request.on('response', resolve);
    request.on('error', failed);
    // Some endings, such as an unasked-for change of protocol, come without an error.
    request.on('close', failed);
    request.end(body);
  });
}

/** A reply with more bytes or values than are read. */
class TooLarge extends Error {}

/** The bytes of a reply as text. Throws if it is cut off, too long or too slow. */
async function textOf(response: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  // Leaving the loop early drops the connection, and with it the rest of the body.
  for await (const chunk of response as AsyncIterable<Buffer>) {
    length += chunk.byteLength;
    if (length > limit) throw new TooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Only https, or plain http to this computer itself, and nothing hidden in the address. */
function address(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const loopback = url && (url.hostname === '[::1]' || /^127(\.\d+){3}$/.test(url.hostname));
  const safe = url && (url.protocol === 'https:' || (url.protocol === 'http:' && loopback));
  if (!safe || url.username || url.password || url.search || url.hash) {
    // Without the address: it might hold a secret.
    throw new Error('the calendar address must be https, or http to a loopback address');
  }
  return url.href;
}

/** As one part of a path. "." and ".." would be read as steps through it. */
const isSegment = (value: string) => value !== '' && value !== '.' && value !== '..';

type Request = {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string | undefined>;
  body?: object;
  ifMatch?: string;
};

/** A reply that the API accepted, or the status of one that it did not. */
type Reply = { status: number; text: string };

export class GoogleCalendar implements CalendarConnection {
  readonly calendarId: string;
  // Private, so that printing the connection shows none of them.
  #credentials: GoogleCredentials;
  #beforeRequest: GoogleOptions['beforeRequest'];
  #clock: Clock;
  #events: string;
  #tokenUrl: string;
  #timeoutMs: number;
  #access?: { token: string; until: number };
  /** The requests whose exchange has not ended. */
  #open = new Set<http.ClientRequest>();
  #closed = false;

  constructor(options: GoogleOptions) {
    const { calendarId, credentials, beforeRequest, clock } = options;
    if (!isSegment(calendarId)) throw new Error('not a calendar ID');
    const { clientId, clientSecret, refreshToken } = credentials;
    if (!clientId || !clientSecret || !refreshToken) {
      throw new Error('a Google credential is missing');
    }
    this.calendarId = calendarId;
    this.#credentials = { clientId, clientSecret, refreshToken };
    this.#beforeRequest = beforeRequest;
    this.#clock = clock;
    const base = address(options.baseUrl ?? GOOGLE_BASE_URL).replace(/\/*$/, '/');
    this.#events = `${base}calendars/${encodeURIComponent(calendarId)}/events`;
    this.#tokenUrl = address(options.tokenUrl ?? GOOGLE_TOKEN_URL);
    this.#timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  }

  async listEvents({ timeMin, timeMax, pageToken }: ListQuery): Promise<ListPage> {
    const reply = await this.#send({
      method: 'GET',
      path: '',
      query: {
        timeMin,
        timeMax,
        pageToken,
        singleEvents: 'true',
        showDeleted: 'false',
        maxResults: String(PAGE_SIZE),
      },
    });
    if (reply.status !== 200) throw new CalendarError(this.#readKind(reply));
    const { items, nextPageToken } = await this.#parse(reply.text, page, 'unreachable');
    return { events: items.map(checked), ...(nextPageToken ? { nextPageToken } : {}) };
  }

  async getEvent(id: string): Promise<CalEvent | null> {
    if (!isSegment(id)) return null;
    const reply = await this.#send({ method: 'GET', path: `/${encodeURIComponent(id)}` });
    if (reply.status === 404 || reply.status === 410) return null;
    if (reply.status !== 200) throw new CalendarError(this.#readKind(reply));
    const found = checked(await this.#parse(reply.text, event, 'unreachable'));
    if (found.id !== id) throw new CalendarError('unreachable');
    return found;
  }

  async insertEvent(
    newEvent: NewEvent,
    { sendUpdates }: { sendUpdates: SendUpdates },
  ): Promise<CalEvent> {
    const { id, summary, description, location, transparency, start, end } = newEvent;
    const { attendees, visibility } = newEvent;
    const reply = await this.#send({
      method: 'POST',
      path: '',
      query: { sendUpdates },
      body: {
        id,
        summary,
        description,
        location,
        transparency,
        start,
        end,
        attendees,
        visibility,
      },
    });
    if (reply.status !== 200) throw new CalendarError(this.#writeKind(reply, 'duplicate'));
    return this.#written(reply, id, start, end);
  }

  async patchEventTime(
    id: string,
    { start, end, timeZone }: TimeChange,
    { ifMatch, sendUpdates }: { ifMatch: string; sendUpdates: SendUpdates },
  ): Promise<CalEvent> {
    this.#checkTarget(id, ifMatch);
    const times = {
      start: { dateTime: start, timeZone },
      end: { dateTime: end, timeZone },
    };
    const reply = await this.#send({
      method: 'PATCH',
      path: `/${encodeURIComponent(id)}`,
      query: { sendUpdates },
      body: times,
      ifMatch,
    });
    if (reply.status !== 200) throw new CalendarError(this.#writeKind(reply, 'conflict'));
    return this.#written(reply, id, times.start, times.end);
  }

  async deleteEvent(
    id: string,
    { ifMatch, sendUpdates }: { ifMatch: string; sendUpdates: SendUpdates },
  ): Promise<void> {
    this.#checkTarget(id, ifMatch);
    const reply = await this.#send({
      method: 'DELETE',
      path: `/${encodeURIComponent(id)}`,
      query: { sendUpdates },
      ifMatch,
    });
    if (reply.status !== 200 && reply.status !== 204) {
      throw new CalendarError(this.#writeKind(reply, 'conflict'));
    }
    // A deletion is answered with nothing. Anything else is not the answer to it.
    if (reply.text !== '') throw new CalendarError('unknown_result');
  }

  close(): void {
    this.#closed = true;
    for (const request of this.#open) request.destroy();
  }

  // Internals.

  /**
   * A change to a stored event is tied to one version of it, or is not sent. "*" matches every
   * version, and a list matches any of its members.
   */
  #checkTarget(id: string, ifMatch: string): void {
    if (!isSegment(id)) throw new CalendarError('not_found');
    if (
      typeof ifMatch !== 'string' ||
      ifMatch === '*' ||
      !/^[\x21-\x2b\x2d-\x7e]+$/.test(ifMatch)
    ) {
      throw new CalendarError('conflict');
    }
  }

  /** The event a write returned, if it is the one that was written. */
  async #written(
    reply: Reply,
    id: string,
    start: { dateTime?: string },
    end: { dateTime?: string },
  ): Promise<CalEvent> {
    const found = checked(await this.#parse(reply.text, event, 'unknown_result'));
    // A time that was not sent as one (an all-day date) is not compared.
    const differs = (sent: { dateTime?: string }, got: { dateTime?: string }) =>
      sent.dateTime !== undefined && instantOf(sent) !== instantOf(got);
    if (
      found.id !== id ||
      found.status === 'cancelled' ||
      differs(start, found.start) ||
      differs(end, found.end)
    ) {
      throw new CalendarError('unknown_result');
    }
    return found;
  }

  async #parse<T extends z.ZodType>(
    text: string,
    schema: T,
    otherwise: CalendarErrorKind,
  ): Promise<z.infer<T>> {
    await nextTurn();
    // After a write, which was answered but not confirmed, the result is unknown all the same.
    if (hasTooManyMarks(text)) {
      throw new CalendarError(otherwise === 'unreachable' ? 'too_large' : otherwise);
    }
    try {
      return schema.parse(JSON.parse(text));
    } catch {
      // Neither error is passed on: both can quote the reply.
      throw new CalendarError(otherwise);
    }
  }

  #isRateLimit(text: string): boolean {
    try {
      const { error } = problem.parse(JSON.parse(text));
      return error.errors.some(({ reason }) => RATE_LIMITS.has(reason));
    } catch {
      return false;
    }
  }

  /**
   * The kind of an error status that says the request was not carried out, or nothing for one that
   * does not say so.
   */
  #refusal({ status, text }: Reply): CalendarErrorKind | undefined {
    switch (status) {
      case 400:
        return 'turned_down';
      // The token was not accepted: an old one, as far as anyone knows. Only a refused refresh
      // says that access has expired.
      case 401:
      case 429:
        return 'try_again';
      case 403:
        return this.#isRateLimit(text) ? 'try_again' : 'turned_down';
      case 404:
      case 410:
        return 'not_found';
      case 412:
        return 'conflict';
      default:
        return undefined;
    }
  }

  /** A read changes nothing, whatever became of it. */
  #readKind(reply: Reply): CalendarErrorKind {
    return this.#refusal(reply) ?? 'unreachable';
  }

  #writeKind(reply: Reply, on409: 'duplicate' | 'conflict'): CalendarErrorKind {
    if (reply.status === 409) return on409;
    return this.#refusal(reply) ?? 'unknown_result';
  }

  /** The one request of a method, after a token refresh if one is needed. */
  async #send({ method, path, query = {}, body, ifMatch }: Request): Promise<Reply> {
    const access = await this.#token();
    const url = new URL(`${this.#events}${path}`);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, value);
    }
    const outgoing: Outgoing = {
      method,
      headers: {
        authorization: `Bearer ${access}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(ifMatch === undefined ? {} : { 'if-match': ifMatch }),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.#timeoutMs),
    };
    const writes = method !== 'GET';

    // No `await` between this and the send.
    if (this.#closed) throw new CalendarError('unreachable');
    this.#beforeRequest();
    const sending = exchange(url, outgoing, this.#open);

    let response: IncomingMessage;
    try {
      response = await sending;
    } catch (maybeSent) {
      throw new CalendarError(writes && maybeSent !== false ? 'unknown_result' : 'unreachable');
    }
    const status = response.statusCode!;
    const ok = status >= 200 && status < 300;
    // The next call gets a new token. This one is not sent again.
    if (status === 401) this.#access = undefined;
    try {
      return { status, text: await textOf(response, ok ? MAX_REPLY_BYTES : MAX_ERROR_BYTES) };
    } catch (error) {
      // The status of an error is known even if its text is not.
      if (!ok) return { status, text: '' };
      const read = error instanceof TooLarge ? 'too_large' : 'unreachable';
      throw new CalendarError(writes ? 'unknown_result' : read);
    }
  }

  /** An access token. Whatever fails here, the request it was for has not been sent. */
  async #token(): Promise<string> {
    const cached = this.#access;
    if (cached && this.#clock.monotonicMs() < cached.until) return cached.token;
    const { clientId, clientSecret, refreshToken } = this.#credentials;
    const outgoing: Outgoing = {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
      signal: AbortSignal.timeout(this.#timeoutMs),
    };
    const asked = this.#clock.monotonicMs();

    if (this.#closed) throw new CalendarError('unreachable');
    this.#beforeRequest('token_refresh');
    const sending = exchange(new URL(this.#tokenUrl), outgoing, this.#open);

    let kind: CalendarErrorKind = 'unreachable';
    try {
      const response = await sending;
      // RFC 6749 section 5.2: a grant or client that is not accepted.
      const status = response.statusCode!;
      if (status === 400 || status === 401 || status === 403) kind = 'auth_expired';
      if (status === 429) kind = 'try_again';
      if (status !== 200) {
        response.destroy();
        throw new Error('refused');
      }
      const reply = token.parse(JSON.parse(await textOf(response, MAX_ERROR_BYTES)));
      const lasts = (reply.expires_in ?? 0) * 1000 - TOKEN_MARGIN_MS;
      this.#access = { token: reply.access_token, until: asked + lasts };
      return reply.access_token;
    } catch {
      throw new CalendarError(kind);
    }
  }
}
