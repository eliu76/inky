// For the tests of the calendar connection to Google's tools: a fake server for each test, and the
// connection on it.

import { inspect } from 'node:util';
import { afterEach, beforeEach, expect } from 'vitest';
import { FakeCalendar } from '../../fakes/calendar.ts';
import { FakeClock } from '../../fakes/clock.ts';
import { answerWith, FAKE_CREDENTIALS, FakeGoogleMcp, toolOutput } from '../../fakes/google-mcp.ts';
import { GoogleCalendarMcp, type GoogleMcpOptions } from '../../src/calendar/google-mcp.ts';
import type { NewEvent } from '../../src/calendar/types.ts';

export const ZONE = 'America/Los_Angeles';
export const START = '2026-03-03T10:00:00-08:00';
export const END = '2026-03-03T10:30:00-08:00';
export const week = { timeMin: '2026-03-02T00:00:00-08:00', timeMax: '2026-03-09T00:00:00-08:00' };
export const newEvent: NewEvent = {
  id: 'abc123',
  summary: 'Planning',
  description: '',
  location: '',
  transparency: 'opaque',
  start: { dateTime: START, timeZone: ZONE },
  end: { dateTime: END, timeZone: ZONE },
};
export const move = { start: START, end: END, timeZone: ZONE };
export const none = { ifMatch: 'v1', sendUpdates: 'none' as const };
export const all = { ifMatch: 'v1', sendUpdates: 'all' as const };
/** An event as the tools give it, the user's own and nobody else in it. */
export const right = {
  id: 'abc123',
  updated: '2026-03-01T00:00:00Z',
  organizer: { self: true },
  start: { dateTime: START },
  end: { dateTime: END },
  availability: 'AVAILABILITY_BUSY',
};

/** What belongs to the test that is running. */
export const env = {} as { calendar: FakeCalendar; fake: FakeGoogleMcp };

export function setUp(): void {
  beforeEach(async () => {
    env.calendar = new FakeCalendar();
    env.fake = await FakeGoogleMcp.start(env.calendar);
  });
  afterEach(() => env.fake.close());
}

export function connect(extra: Partial<GoogleMcpOptions> = {}): GoogleCalendarMcp {
  return new GoogleCalendarMcp({
    calendarId: 'primary',
    credentials: FAKE_CREDENTIALS,
    beforeRequest: () => {},
    clock: new FakeClock(),
    timeZone: ZONE,
    url: env.fake.url,
    tokenUrl: env.fake.tokenUrl,
    ...extra,
  });
}

export const answer = (output: unknown) => env.fake.next(answerWith(toolOutput(output)));
export const sent = () => env.fake.requests.map(({ message }) => message.params);

export async function read(output: object) {
  answer({ ...right, ...output });
  return connect().getEvent('abc123');
}

/** The kind of the error, which must hold nothing of a reply. */
export async function failure(call: Promise<unknown>): Promise<string> {
  const error = await call.then(
    () => expect.fail('it succeeded'),
    (thrown: unknown) => thrown as Error & { kind: string },
  );
  expect(error).toMatchObject({ name: 'CalendarError', message: error.kind });
  expect(inspect(error, { showHidden: true, depth: 9 })).not.toMatch(/made-up|Made-up|abc123/);
  return error.kind;
}
