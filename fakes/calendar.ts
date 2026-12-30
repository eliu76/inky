import {
  CalendarError,
  type CalEvent,
  type CalendarConnection,
  type EventTime,
  type ListPage,
  type ListQuery,
  type NewEvent,
  type SendUpdates,
  type TimeChange,
} from '../src/calendar/types.ts';
import { formatRfc3339, parseRfc3339, startOfDay } from '../src/time.ts';

export type Method = Exclude<keyof CalendarConnection, 'calendarId'>;
type WriteMethod = 'insertEvent' | 'patchEventTime' | 'deleteEvent';

export type FakeRequest = {
  method: Method;
  /** The arguments exactly as sent. */
  args: unknown[];
  /** True once the change took effect. Always false for reads. */
  applied: boolean;
};

export type FakeInvite = {
  kind: 'invite' | 'update' | 'cancellation';
  eventId: string;
  to: string[];
};

export type Hold = {
  /** Resolves when the held request has been sent. */
  received: Promise<void>;
  /** Delivers the reply. */
  release(): void;
};

export type SeedEvent = Partial<CalEvent> & Pick<CalEvent, 'id' | 'start' | 'end'>;

/** Without what a connection is only told, and sends to no service. */
const asSent = <T extends object>(options: T) => {
  const { confirmed: _, ...sent } = options as T & { confirmed?: () => void };
  return sent;
};

// Printable ASCII with one "@" and a dot in the domain.
const ADDRESS = /^[\w.!#$%&'*+/=?^`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

type PendingHold = { method?: Method; arrived(): void; released: Promise<void> };

/**
 * An in-memory calendar that behaves like the real one where it matters. It returns events in
 * the order they were added, not by time, and writes times in the calendar's own time zone.
 * Misuse that the real service would reject as a bad request throws a plain Error.
 */
export class FakeCalendar implements CalendarConnection {
  /** Every request sent, oldest first. */
  readonly requests: FakeRequest[] = [];
  /** Every message guests would have received. */
  readonly invites: FakeInvite[] = [];
  beforeRequest: () => void;
  /** No network: requests fail and nothing changes. */
  offline = false;
  /** Access has expired: requests fail and nothing changes. */
  authExpired = false;
  pageSize: number;
  readonly calendarId: string;
  readonly userEmail: string;
  readonly timeZone: string;

  #events = new Map<string, CalEvent>();
  #version = 0;
  #losses: (WriteMethod | undefined)[] = [];
  #ownIds: boolean;
  #afterRead: (() => void)[] = [];
  #holds: PendingHold[] = [];

  constructor(
    options: {
      beforeRequest?: () => void;
      pageSize?: number;
      calendarId?: string;
      userEmail?: string;
      timeZone?: string;
      /** A new event gets an ID of the calendar's own, whatever was sent. */
      ownIds?: boolean;
    } = {},
  ) {
    this.#ownIds = options.ownIds ?? false;
    this.beforeRequest = options.beforeRequest ?? (() => {});
    this.pageSize = options.pageSize ?? 250;
    this.calendarId = options.calendarId ?? 'primary';
    this.userEmail = options.userEmail ?? 'owner@example.com';
    this.timeZone = options.timeZone ?? 'America/Los_Angeles';
  }

  // Test controls. None of these counts as a request.

  /** Puts an event on the calendar. Without an organizer it is the user's own. */
  seed(event: SeedEvent): CalEvent {
    const stored: CalEvent = {
      status: 'confirmed',
      eventType: 'default',
      summary: '',
      description: '',
      location: '',
      transparency: 'opaque',
      organizer: { email: this.userEmail, self: true },
      ...structuredClone(event),
      etag: this.#nextEtag(),
    };
    this.#events.set(stored.id, stored);
    return structuredClone(stored);
  }

  /** Someone else changes an event. */
  externalEdit(id: string, changes: Partial<Omit<CalEvent, 'id' | 'etag'>>): CalEvent {
    const event = this.#events.get(id);
    if (!event) throw new Error(`fake calendar: no event ${id}`);
    Object.assign(event, structuredClone(changes), { etag: this.#nextEtag() });
    return structuredClone(event);
  }

  /** Once, after the next `getEvent` has its reply: the calendar changes before the one after. */
  afterNextRead(change: () => void): void {
    this.#afterRead.push(change);
  }

  /** Everything stored, including cancelled events. */
  events(): CalEvent[] {
    return structuredClone([...this.#events.values()]);
  }

  /** The next write (of `method`, if given) is applied, but its reply never arrives. */
  lostReply(method?: WriteMethod): void {
    this.#losses.push(method);
  }

  /** The next request (of `method`, if given) takes effect at once; its reply waits. */
  holdReply(method?: Method): Hold {
    const received = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    this.#holds.push({ method, arrived: received.resolve, released: released.promise });
    return { received: received.promise, release: released.resolve };
  }

  // The connection.

  listEvents(query: ListQuery): Promise<ListPage> {
    return this.#send('listEvents', [query], () => {
      const min = this.#instant(query.timeMin);
      const max = this.#instant(query.timeMax);
      if (max <= min) throw new Error('fake calendar: timeMax must be after timeMin');
      const matching = [...this.#events.values()].filter(
        (event) =>
          event.status !== 'cancelled' &&
          this.#time(event.end) > min &&
          this.#time(event.start) < max,
      );
      const from = query.pageToken === undefined ? 0 : this.#offset(query.pageToken);
      const to = from + this.pageSize;
      return {
        events: matching.slice(from, to),
        ...(to < matching.length ? { nextPageToken: `page-${to}` } : {}),
      };
    });
  }

  getEvent(id: string): Promise<CalEvent | null> {
    // A deleted event is still returned, with status "cancelled".
    return this.#send('getEvent', [id], () => {
      const found = structuredClone(this.#events.get(id) ?? null);
      this.#afterRead.shift()?.();
      return found;
    });
  }

  insertEvent(event: NewEvent, options: { sendUpdates: SendUpdates }): Promise<CalEvent> {
    return this.#send('insertEvent', [event, asSent(options)], (request) => {
      this.#checkSendUpdates(options.sendUpdates);
      for (const guest of event.attendees ?? []) {
        if (!ADDRESS.test(guest.email)) {
          throw new Error(`fake calendar: invalid guest address ${JSON.stringify(guest.email)}`);
        }
      }
      const { visibility = 'default' } = event;
      if (!['default', 'public', 'private', 'confidential'].includes(visibility)) {
        throw new Error(`fake calendar: invalid visibility ${JSON.stringify(visibility)}`);
      }
      if (!/^[a-v0-9]{5,1024}$/.test(event.id)) {
        throw new Error(`fake calendar: invalid event id ${event.id}`);
      }
      // The ID of a deleted event stays taken.
      if (this.#events.has(event.id)) throw new CalendarError('duplicate');
      const stored: CalEvent = {
        ...structuredClone(event),
        ...(this.#ownIds ? { id: `own${String(this.#version).padStart(5, '0')}` } : {}),
        ...this.#range(event.start, event.end),
        etag: this.#nextEtag(),
        status: 'confirmed',
        eventType: 'default',
        organizer: { email: this.userEmail, self: true },
      };
      if (event.attendees) {
        stored.attendees = event.attendees.map((guest) => ({
          ...guest,
          responseStatus: 'needsAction' as const,
          ...(guest.email === this.userEmail ? { self: true } : {}),
        }));
      }
      this.#events.set(stored.id, stored);
      request.applied = true;
      this.#notify('invite', stored, options.sendUpdates);
      return stored;
    });
  }

  patchEventTime(
    id: string,
    time: TimeChange,
    options: { ifMatch: string; sendUpdates: SendUpdates },
  ): Promise<CalEvent> {
    return this.#send('patchEventTime', [id, time, asSent(options)], (request) => {
      this.#checkSendUpdates(options.sendUpdates);
      const event = this.#current(id, options.ifMatch);
      const zone = time.timeZone;
      Object.assign(
        event,
        this.#range(
          { dateTime: time.start, timeZone: zone },
          { dateTime: time.end, timeZone: zone },
        ),
        { etag: this.#nextEtag() },
      );
      request.applied = true;
      this.#notify('update', event, options.sendUpdates);
      return event;
    });
  }

  deleteEvent(id: string, options: { ifMatch: string; sendUpdates: SendUpdates }): Promise<void> {
    return this.#send('deleteEvent', [id, asSent(options)], (request) => {
      this.#checkSendUpdates(options.sendUpdates);
      const event = this.#current(id, options.ifMatch);
      event.status = 'cancelled';
      event.etag = this.#nextEtag();
      request.applied = true;
      this.#notify('cancellation', event, options.sendUpdates);
    });
  }

  // Internals.

  async #send<T>(method: Method, args: unknown[], run: (request: FakeRequest) => T): Promise<T> {
    // Nothing may be awaited between this call and the request taking effect.
    this.beforeRequest();
    const request: FakeRequest = { method, args: structuredClone(args), applied: false };
    this.requests.push(request);

    const index = this.#holds.findIndex((h) => h.method === undefined || h.method === method);
    const hold = index < 0 ? undefined : this.#holds.splice(index, 1)[0];

    let reply: { value: T } | { error: unknown };
    try {
      if (this.offline) throw new CalendarError('unreachable');
      if (this.authExpired) throw new CalendarError('auth_expired');
      const lost = this.#takeLoss(method);
      try {
        reply = { value: structuredClone(run(request)) };
      } catch (error) {
        // A misuse is a mistake in the code under test, and stays visible even if the reply is lost.
        if (!(error instanceof CalendarError)) throw error;
        reply = { error };
      }
      // Whatever happened, the caller cannot know it.
      if (lost) reply = { error: new CalendarError('unknown_result') };
    } catch (error) {
      reply = { error };
    }

    if (hold) {
      hold.arrived();
      await hold.released;
    }
    if ('error' in reply) throw reply.error;
    return reply.value;
  }

  #takeLoss(method: Method): boolean {
    if (method === 'listEvents' || method === 'getEvent') return false;
    const index = this.#losses.findIndex((m) => m === undefined || m === method);
    if (index < 0) return false;
    this.#losses.splice(index, 1);
    return true;
  }

  #current(id: string, ifMatch: string): CalEvent {
    const event = this.#events.get(id);
    if (!event || event.status === 'cancelled') throw new CalendarError('not_found');
    if (event.etag !== ifMatch) throw new CalendarError('conflict');
    return event;
  }

  #nextEtag(): string {
    return `"${++this.#version}"`;
  }

  #checkSendUpdates(value: string): void {
    if (value !== 'all' && value !== 'none') {
      throw new Error(`fake calendar: invalid sendUpdates ${JSON.stringify(value)}`);
    }
  }

  #checkTimeZone(timeZone: string): void {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone });
    } catch {
      throw new Error(`fake calendar: invalid time zone ${JSON.stringify(timeZone)}`);
    }
  }

  #instant(value: string): number {
    const instant = parseRfc3339(value);
    if (!instant) throw new Error(`fake calendar: not an RFC 3339 time with offset: ${value}`);
    return instant.getTime();
  }

  #time(time: EventTime): number {
    if (time.date !== undefined) return startOfDay(time.date, this.timeZone).getTime();
    return this.#instant(time.dateTime ?? '');
  }

  /** Checks a timed range and writes it as the service would return it. */
  #range(start: EventTime, end: EventTime): { start: EventTime; end: EventTime } {
    const allDay = start.date !== undefined;
    for (const time of [start, end]) {
      if ((time.date !== undefined) !== allDay || (allDay && time.dateTime !== undefined)) {
        throw new Error('fake calendar: an event cannot mix date and dateTime');
      }
      if (time.timeZone !== undefined) this.#checkTimeZone(time.timeZone);
    }
    if (this.#time(end) <= this.#time(start)) {
      throw new Error('fake calendar: end must be after start');
    }
    const write = (time: EventTime): EventTime =>
      time.dateTime === undefined
        ? { ...time }
        : {
            ...time,
            dateTime: formatRfc3339(new Date(this.#instant(time.dateTime)), this.timeZone),
          };
    return { start: write(start), end: write(end) };
  }

  #offset(pageToken: string): number {
    const match = /^page-(\d+)$/.exec(pageToken);
    if (!match) throw new Error('fake calendar: invalid page token');
    return Number(match[1]);
  }

  #notify(kind: FakeInvite['kind'], event: CalEvent, sendUpdates: SendUpdates): void {
    const to = (event.attendees ?? []).filter((a) => !a.self).map((a) => a.email);
    if (sendUpdates === 'all' && to.length > 0) {
      this.invites.push({ kind, eventId: event.id, to });
    }
  }
}
