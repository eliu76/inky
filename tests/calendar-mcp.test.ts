// The calendar connection to Google's tools, against a loopback imitation: what is asked of them.
// Nothing here shows what Google itself does.

import { describe, expect, test } from 'vitest';
import {
  all,
  answer,
  connect,
  END,
  env,
  failure,
  move,
  newEvent,
  none,
  read,
  right,
  sent,
  setUp,
  START,
  week,
  ZONE,
} from './support/calendar-mcp.ts';

setUp();

describe('what is asked', () => {
  test('a list names the calendar, both times, the zone and every event type', async () => {
    const connection = connect();
    answer({ timeZone: ZONE, nextPageToken: 'page-2' });
    expect(await connection.listEvents(week)).toEqual({ events: [], nextPageToken: 'page-2' });
    answer({ timeZone: ZONE });
    await connection.listEvents({ ...week, pageToken: 'page-2' });
    const args = {
      calendarId: 'primary',
      startTime: week.timeMin,
      endTime: week.timeMax,
      timeZone: ZONE,
      pageSize: 250,
      eventType: [
        'DEFAULT',
        'OUT_OF_OFFICE',
        'FOCUS_TIME',
        'WORKING_LOCATION',
        'BIRTHDAY',
        'FROM_GMAIL',
      ],
    };
    expect(sent().map((one) => [one.name, one.arguments])).toStrictEqual([
      ['list_events', args],
      ['list_events', { ...args, pageToken: 'page-2' }],
    ]);
  });

  test('a read names the event and the calendar', async () => {
    await read({});
    expect(sent()[0]).toMatchObject({ name: 'get_event' });
    expect(sent()[0]!.arguments).toStrictEqual({ eventId: 'abc123', calendarId: 'primary' });
  });

  test('a new event goes without an ID, and says who gets mail', async () => {
    answer(right);
    await connect().insertEvent(newEvent, { sendUpdates: 'none' });
    answer(right);
    await connect().insertEvent(
      {
        ...newEvent,
        description: 'Notes',
        location: 'Room 1',
        transparency: 'transparent',
        visibility: 'confidential',
        attendees: [{ email: 'sam@example.com' }],
      },
      { sendUpdates: 'all' },
    );
    const plain = {
      calendarId: 'primary',
      summary: 'Planning',
      startTime: START,
      endTime: END,
      timeZone: ZONE,
      description: '',
      location: '',
      availability: 'AVAILABILITY_BUSY',
      notificationLevel: 'NONE',
    };
    expect(sent().map((one) => [one.name, one.arguments])).toStrictEqual([
      ['create_event', plain],
      [
        'create_event',
        {
          ...plain,
          attendees: [{ email: 'sam@example.com' }],
          description: 'Notes',
          location: 'Room 1',
          availability: 'AVAILABILITY_FREE',
          visibility: 'private',
          notificationLevel: 'ALL',
        },
      ],
    ]);
  });

  test.each([
    [none, 'NONE'],
    [all, 'ALL'],
  ])('a move and a cancel say who gets mail: %o', async (options, notificationLevel) => {
    answer(right);
    await connect().patchEventTime('abc123', move, options);
    answer(right);
    await connect().deleteEvent('abc123', options);
    const target = { eventId: 'abc123', calendarId: 'primary' };
    expect(sent().map((one) => [one.name, one.arguments])).toStrictEqual([
      [
        'update_event',
        { ...target, startTime: START, endTime: END, timeZone: ZONE, notificationLevel },
      ],
      ['delete_event', { ...target, notificationLevel }],
    ]);
  });

  test('a connection needs a calendar', () => {
    expect(() => connect({ calendarId: '' })).toThrow('not a calendar ID');
  });

  test('nothing is sent once it is closed', async () => {
    const connection = connect();
    connection.close();
    expect(await failure(connection.deleteEvent('abc123', none))).toBe('unreachable');
    expect(env.fake.refreshes).toEqual([]);
    expect(env.fake.requests).toEqual([]);
  });
});

describe("Google's own approval", () => {
  const seed = () =>
    env.calendar.seed({ id: 'abc123', start: { dateTime: START }, end: { dateTime: END } });

  test.each([undefined, false])('is not given when confirmed is %s', async (confirmed) => {
    seed();
    env.fake.askNext();
    const options = { ...none, confirmed };
    expect(await failure(connect().deleteEvent('abc123', options))).toBe('needs_approval');
    expect(env.fake.requests).toHaveLength(1);
    expect(env.calendar.events()).toMatchObject([{ status: 'confirmed' }]);
  });

  test('is given for a change the user said yes to', async () => {
    seed();
    env.fake.askNext();
    await connect().deleteEvent('abc123', { ...none, confirmed: true });
    expect(env.fake.requests).toHaveLength(2);
    expect(env.calendar.events()).toMatchObject([{ status: 'cancelled' }]);
  });

  test('is never given for a read', async () => {
    seed();
    env.fake.askNext();
    expect(await failure(connect().getEvent('abc123'))).toBe('needs_approval');
    expect(env.fake.requests).toHaveLength(1);
  });
});
