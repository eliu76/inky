// A loopback imitation of Google's Calendar MCP server and of the token address, backed by the fake
// calendar. The five tools take and give the fields of Google's tool pages; the headers, the errors
// and where a result holds its output are assumed, not known.

import type { ServerResponse } from 'node:http';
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
import { listen, type Loopback } from './loopback.ts';
import {
  approvalForm,
  drop,
  FakeMcpServer,
  json,
  messageFor,
  toolError,
  toolOutput,
  type McpRequest,
  type ToolParams,
} from './mcp-server.ts';

export {
  answerWith,
  approvalForm,
  drop,
  json,
  messageFor,
  send,
  sse,
  toolError,
  toolOutput,
  type Answer,
  type McpRequest,
  type ToolParams,
} from './mcp-server.ts';

export const FAKE_CREDENTIALS = {
  clientId: 'made-up-client-id',
  clientSecret: 'made-up-client-secret',
  refreshToken: 'made-up-refresh-token',
};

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

export class FakeGoogleMcp extends FakeMcpServer {
  #calendar: FakeCalendar;
  #clock: Clock;
  /** The calls that wait for the answer to their form, by `requestState`. */
  #asked = new Map<string, Pick<ToolParams, 'name' | 'arguments'>>();
  #forms = 0;
  #ids = 0;
  #asks = 0;

  static async start(
    calendar: FakeCalendar,
    clock: Clock = new FakeClock(),
  ): Promise<FakeGoogleMcp> {
    let fake: FakeGoogleMcp | undefined;
    const server = await listen((incoming, response) => fake!.serve(incoming, response));
    fake = new FakeGoogleMcp(calendar, clock, server);
    return fake;
  }

  private constructor(calendar: FakeCalendar, clock: Clock, server: Loopback) {
    super(server, FAKE_CREDENTIALS);
    this.#calendar = calendar;
    this.#clock = clock;
  }

  /** The next call asks for approval first: it runs when it is sent again with the answer. */
  askNext(): void {
    this.#asks++;
  }

  protected expired(): boolean {
    return this.#calendar.authExpired;
  }

  protected grant(): object {
    return {};
  }

  protected async respond(request: McpRequest, response: ServerResponse): Promise<void> {
    try {
      json(response, messageFor(request, await this.#call(request.message.params)));
    } catch (error) {
      if (error instanceof CalendarError) {
        // No network, or a lost reply: the connection just ends.
        if (error.kind === 'unreachable' || error.kind === 'unknown_result') return drop(response);
        return json(response, messageFor(request, toolError()));
      }
      const { id } = request.message;
      json(response, { jsonrpc: '2.0', id, error: { code: -32602, message: 'Made-up error.' } });
    }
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
