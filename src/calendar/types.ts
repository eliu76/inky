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

/** The values of `visibility` in Google's API description. */
export type Visibility = 'default' | 'public' | 'private' | 'confidential';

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
  /** One of `Visibility`, but what the calendar says is kept, known or not. Missing is "default". */
  visibility?: string;
};

export type NewEvent = Pick<
  CalEvent,
  'id' | 'summary' | 'description' | 'location' | 'transparency' | 'start' | 'end'
> & {
  attendees?: Pick<Attendee, 'email' | 'displayName'>[];
  visibility?: Visibility;
};

export type SendUpdates = 'all' | 'none';

/**
 * The gate alone gives `confirmed`, for a change the user said "yes" to. A connection calls it
 * synchronously right before it answers its service's own approval form, and sends no answer if it
 * throws. Without it no form is answered.
 */
export type WriteOptions = { sendUpdates: SendUpdates; confirmed?: () => void };

export type ListQuery = { timeMin: string; timeMax: string; pageToken?: string };
export type ListPage = { events: CalEvent[]; nextPageToken?: string };
export type TimeChange = { start: string; end: string; timeZone: string };

/**
 * Each method is exactly one HTTP request, apart from a token refresh before it. An implementation
 * takes `beforeRequest: (kind?: 'token_refresh') => void` in its constructor and calls it
 * synchronously immediately before every request, naming only a refresh.
 */
export interface CalendarConnection {
  /** The calendar every request goes to, fixed when the connection is made. */
  readonly calendarId: string;
  listEvents(query: ListQuery): Promise<ListPage>;
  getEvent(id: string): Promise<CalEvent | null>;
  insertEvent(event: NewEvent, options: WriteOptions): Promise<CalEvent>;
  patchEventTime(
    id: string,
    time: TimeChange,
    options: WriteOptions & { ifMatch: string },
  ): Promise<CalEvent>;
  deleteEvent(id: string, options: WriteOptions & { ifMatch: string }): Promise<void>;
  /** Ends what is being sent and sends nothing more. For the end of the gate. */
  close?(): void;
}

/**
 * `turned_down`: the service will not do this request. `try_again`: it did not do it just now, for
 * an old token or too many requests. `too_large`: a read was answered with more than is taken in.
 * All of these, like every kind but `unknown_result`, say after a write that nothing changed.
 */
export type CalendarErrorKind =
  | 'unreachable'
  | 'auth_expired'
  | 'turned_down'
  | 'try_again'
  | 'too_large'
  | 'not_found'
  | 'conflict'
  | 'duplicate'
  | 'needs_approval'
  | 'unknown_result';

export class CalendarError extends Error {
  readonly kind: CalendarErrorKind;

  constructor(kind: CalendarErrorKind, message: string = kind) {
    super(message);
    this.name = 'CalendarError';
    this.kind = kind;
  }
}
