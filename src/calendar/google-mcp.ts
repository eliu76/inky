// Google's Calendar MCP server behind the calendar interface (plan section 17). Proven only against
// `fakes/google-mcp.ts`: no request of this code has ever reached Google.
//
// The tools give no version of an event and take none: `etag` is the time of its last change, and
// `ifMatch` is not sent, so the gate looks at an event again right before it changes it. A new event
// gets its ID from Google.
//
// Every reply is outside data. Where it leaves open whether an event is solo or free, it is neither.

import { z } from 'zod';
import { GoogleError } from '../google/http.ts';
import { McpClient, type McpCall } from '../google/mcp.ts';
import { GoogleSignIn, type GoogleCredentials } from '../google/signin.ts';
import { parseRfc3339 } from '../time.ts';
import type { Clock } from '../types.ts';
import {
  CalendarError,
  type CalEvent,
  type CalendarConnection,
  type EventTime,
  type ListPage,
  type ListQuery,
  type NewEvent,
  type TimeChange,
  type WriteOptions,
} from './types.ts';

export const GOOGLE_MCP_URL = 'https://calendarmcp.googleapis.com/mcp/v1';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const TIMEOUT_MS = 20_000;
/** A reply may hold its output twice, as an object and as text. */
const MAX_REPLY_BYTES = 16 * 1024 * 1024;
/** As for a page of 250 events with 200 guests each. */
const MAX_REPLY_MARKS = 250_000;
const PAGE_SIZE = 250;
const MAX_PAGE_TOKEN = 8192;

const TOOLS = ['list_events', 'get_event', 'create_event', 'update_event', 'delete_event'];

/** The tools' names of the event types, and the gate's. */
const EVENT_TYPES = new Map([
  ['DEFAULT', 'default'],
  ['OUT_OF_OFFICE', 'outOfOffice'],
  ['FOCUS_TIME', 'focusTime'],
  ['WORKING_LOCATION', 'workingLocation'],
  ['BIRTHDAY', 'birthday'],
  ['FROM_GMAIL', 'fromGmail'],
]);

export type GoogleMcpOptions = {
  calendarId: string;
  credentials: GoogleCredentials;
  /** Called synchronously immediately before every request. What it throws is passed on. */
  beforeRequest: (kind?: 'token_refresh') => void;
  clock: Clock;
  /** The user's, sent with a list. */
  timeZone: string;
  url?: string;
  tokenUrl?: string;
  timeoutMs?: number;
};

// Replies. Unknown fields are dropped. A known field of another type, `null` included, fails the
// whole reply.

const time = z.object({
  dateTime: z.string().optional(),
  date: z.string().optional(),
  timeZone: z.string().optional(),
});

const text = z.string().default('');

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
  updated: text,
  status: z.enum(['confirmed', 'tentative', 'cancelled']).default('confirmed'),
  eventType: z.string().default('DEFAULT'),
  summary: text,
  description: text,
  location: text,
  availability: z.string().optional(),
  transparency: z.string().optional(),
  start: time.default({}),
  end: time.default({}),
  organizer: z.object({ email: z.string().optional(), self: z.boolean().optional() }).optional(),
  attendees: listOf(
    z.object({
      // A guest without an address is still a guest.
      email: text,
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
});

const page = z
  .object({
    // Counted first: a page that holds more than was asked for is not looked at item by item.
    events: z.array(z.unknown()).max(PAGE_SIZE).pipe(z.array(event)).default([]),
    timeZone: z.string().optional(),
    nextPageToken: z.string().min(1).max(MAX_PAGE_TOKEN).optional(),
  })
  // So that some other reply is never taken for an empty calendar.
  .refine(({ events, timeZone }) => events.length > 0 || Boolean(timeZone));

const instantOf = ({ dateTime }: EventTime) =>
  parseRfc3339(dateTime ?? '')?.getTime() ?? Number.NaN;

/**
 * A time without an offset is not placed by its `timeZone`: that is the zone it was made in, and
 * Google may write the time in another.
 */
const placed = (value: EventTime): EventTime =>
  value.dateTime === undefined || parseRfc3339(value.dateTime)
    ? value
    : { dateTime: value.dateTime };

function checked(value: z.infer<typeof event>): CalEvent {
  const { updated, eventType, availability, transparency, attendees, start, end, ...rest } = value;
  const free = availability === 'AVAILABILITY_FREE' && transparency !== 'opaque';
  const found: CalEvent = {
    ...rest,
    etag: updated,
    eventType: EVENT_TYPES.get(eventType) ?? eventType,
    transparency: free ? 'transparent' : 'opaque',
    start: placed(start),
    end: placed(end),
  };
  if (attendees) {
    found.attendees = attendees.map(({ additionalGuests, ...guest }) => {
      // An event with guests who are not listed is never solo.
      if ((additionalGuests ?? 0) > 0) found.attendeesOmitted = true;
      return guest;
    });
  }
  // An end before its start says nothing. One at its start takes no time.
  if (found.start.dateTime !== undefined && found.end.dateTime !== undefined) {
    if (!(instantOf(found.end) >= instantOf(found.start))) found.end = {};
  }
  return found;
}

/** The event a write returned, if it has the times that were sent. */
function written(value: z.infer<typeof event>, start: EventTime, end: EventTime): CalEvent {
  const found = checked(value);
  if (
    found.status === 'cancelled' ||
    instantOf(found.start) !== instantOf(start) ||
    instantOf(found.end) !== instantOf(end)
  ) {
    throw new CalendarError('unknown_result');
  }
  return found;
}

export class GoogleCalendarMcp implements CalendarConnection {
  readonly calendarId: string;
  #timeZone: string;
  #client: McpClient;

  constructor(options: GoogleMcpOptions) {
    const { calendarId, credentials, beforeRequest, clock, timeZone } = options;
    // The tools take a missing one for the user's main calendar.
    if (!calendarId) throw new Error('not a calendar ID');
    this.calendarId = calendarId;
    this.#timeZone = timeZone;
    const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.#client = new McpClient({
      url: options.url ?? GOOGLE_MCP_URL,
      signIn: new GoogleSignIn({
        credentials,
        tokenUrl: options.tokenUrl ?? TOKEN_URL,
        clock,
        timeoutMs,
        beforeRequest,
      }),
      tools: TOOLS,
      beforeRequest: () => beforeRequest(),
      timeoutMs,
      maxBytes: MAX_REPLY_BYTES,
      maxMarks: MAX_REPLY_MARKS,
    });
  }

  async listEvents({ timeMin, timeMax, pageToken }: ListQuery): Promise<ListPage> {
    const { events, nextPageToken } = await this.#read(
      'list_events',
      {
        calendarId: this.calendarId,
        // Both, always: without them the tool starts now and ends a week later.
        startTime: timeMin,
        endTime: timeMax,
        timeZone: this.#timeZone,
        pageSize: PAGE_SIZE,
        pageToken,
        // All of them: without the list, some are left out.
        eventType: [...EVENT_TYPES.keys()],
      },
      page,
    );
    return { events: events.map(checked), ...(nextPageToken ? { nextPageToken } : {}) };
  }

  /** Never "no such event" from a failure: which error would mean that is not known. */
  async getEvent(id: string): Promise<CalEvent> {
    const args = { eventId: id, calendarId: this.calendarId };
    const found = checked(await this.#read('get_event', args, event));
    if (found.id !== id) throw new CalendarError('unreachable');
    return found;
  }

  async insertEvent(newEvent: NewEvent, options: WriteOptions): Promise<CalEvent> {
    const { summary, description, location, transparency, start, end } = newEvent;
    const { attendees, visibility } = newEvent;
    const args = {
      calendarId: this.calendarId,
      summary,
      startTime: start.dateTime,
      endTime: end.dateTime,
      timeZone: start.timeZone,
      attendees,
      description,
      location,
      availability: transparency === 'transparent' ? 'AVAILABILITY_FREE' : 'AVAILABILITY_BUSY',
      // The tool has no "confidential".
      visibility: visibility === 'confidential' ? 'private' : visibility,
    };
    return written(await this.#write('create_event', args, options, event), start, end);
  }

  async patchEventTime(
    id: string,
    { start, end, timeZone }: TimeChange,
    options: WriteOptions,
  ): Promise<CalEvent> {
    const args = {
      eventId: id,
      calendarId: this.calendarId,
      startTime: start,
      endTime: end,
      timeZone,
    };
    const reply = await this.#write('update_event', args, options, event);
    if (reply.id !== id) throw new CalendarError('unknown_result');
    return written(reply, { dateTime: start }, { dateTime: end });
  }

  async deleteEvent(id: string, options: WriteOptions): Promise<void> {
    const args = { eventId: id, calendarId: this.calendarId };
    // The tool answers with the event. Anything else, one still there included, is not the answer.
    const gone = z.object({ id: z.literal(id), status: z.literal('cancelled').optional() });
    await this.#write('delete_event', args, options, gone);
  }

  close(): void {
    this.#client.close();
  }

  // Internals.

  #read<T extends z.ZodType>(tool: string, args: Record<string, unknown>, schema: T) {
    return this.#call(tool, args, schema, { writes: false, allowOnce: false });
  }

  /** Every write says who gets Google's mail: a call that does not say sends it to all. */
  #write<T extends z.ZodType>(
    tool: string,
    args: Record<string, unknown>,
    { sendUpdates, confirmed }: WriteOptions,
    schema: T,
  ) {
    const notificationLevel = sendUpdates === 'all' ? 'ALL' : 'NONE';
    const how = { writes: true, allowOnce: confirmed === true };
    return this.#call(tool, { ...args, notificationLevel }, schema, how);
  }

  async #call<T extends z.ZodType>(
    tool: string,
    args: Record<string, unknown>,
    schema: T,
    how: McpCall,
  ): Promise<z.infer<T>> {
    let output: unknown;
    try {
      output = await this.#client.call(tool, args, how);
    } catch (error) {
      // What `beforeRequest` threw is passed on.
      if (!(error instanceof GoogleError)) throw error;
      // Only a read ends so.
      throw new CalendarError(error.kind === 'tool_failed' ? 'unreachable' : error.kind);
    }
    const read = schema.safeParse(output);
    // The error is not passed on: it can quote the reply.
    if (!read.success) throw new CalendarError(how.writes ? 'unknown_result' : 'unreachable');
    return read.data;
  }
}
