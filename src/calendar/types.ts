// The calendar connection contract (plan section 3.3).

export type EventTime = { dateTime?: string; date?: string; timeZone?: string };

export type ResponseStatus = 'needsAction' | 'declined' | 'tentative' | 'accepted';

export type Attendee = {
  email: string;
  displayName?: string;
  self?: boolean;
  resource?: boolean;
  responseStatus?: ResponseStatus;
};

export type CalEvent = {
  id: string;
  etag: string;
  status: 'confirmed' | 'tentative' | 'cancelled';
  eventType: string;
  summary: string;
  description: string;
  location: string;
  transparency: 'opaque' | 'transparent';
  start: EventTime;
  end: EventTime;
  organizer?: { email?: string; self?: boolean };
  attendees?: Attendee[];
  attendeesOmitted?: boolean;
  recurrence?: string[];
  recurringEventId?: string;
};

export type NewEvent = Pick<
  CalEvent,
  'id' | 'summary' | 'description' | 'location' | 'transparency' | 'start' | 'end'
> & { attendees?: Pick<Attendee, 'email' | 'displayName'>[] };

export type SendUpdates = 'all' | 'none';

export type ListQuery = { timeMin: string; timeMax: string; pageToken?: string };
export type ListPage = { events: CalEvent[]; nextPageToken?: string };
export type TimeChange = { start: string; end: string; timeZone: string };

/**
 * Each method is exactly one HTTP request. An implementation takes `beforeRequest: () => void`
 * in its constructor and calls it synchronously immediately before every request.
 */
export interface CalendarConnection {
  /** The calendar every request goes to, fixed when the connection is made. */
  readonly calendarId: string;
  listEvents(query: ListQuery): Promise<ListPage>;
  getEvent(id: string): Promise<CalEvent | null>;
  insertEvent(event: NewEvent, options: { sendUpdates: SendUpdates }): Promise<CalEvent>;
  patchEventTime(
    id: string,
    time: TimeChange,
    options: { ifMatch: string; sendUpdates: SendUpdates },
  ): Promise<CalEvent>;
  deleteEvent(id: string, options: { ifMatch: string; sendUpdates: SendUpdates }): Promise<void>;
}

export type CalendarErrorKind =
  'unreachable' | 'auth_expired' | 'not_found' | 'conflict' | 'duplicate' | 'unknown_result';

export class CalendarError extends Error {
  readonly kind: CalendarErrorKind;

  constructor(kind: CalendarErrorKind, message: string = kind) {
    super(message);
    this.name = 'CalendarError';
    this.kind = kind;
  }
}
