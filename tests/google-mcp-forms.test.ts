// The client of Google's MCP servers: approval forms, "stop" and closing, and the imitation itself.

import { describe, expect, test, vi } from 'vitest';
import {
  answerWith,
  approvalForm,
  drop,
  json,
  messageFor,
  toolError,
  toolOutput,
  type Answer,
  type McpRequest,
} from '../fakes/google-mcp.ts';
import type { McpClient } from '../src/google/mcp.ts';
import {
  ALLOWED,
  ARGS,
  connect,
  env,
  failure,
  OUTPUT,
  READ,
  setUp,
  Stop,
  WRITE,
} from './support/google-mcp.ts';

setUp();

const APPROVAL = {
  approval_choice: { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } },
};

describe('an approval form', () => {
  test('is answered with "once", the same arguments and its own state', async () => {
    env.fake.next(
      answerWith(approvalForm(['ALLOW_TOOL_ALWAYS', 'ALLOW_ONCE', 'DENY_ONCE'], 's-7')),
    );
    env.fake.next(answerWith(toolOutput(OUTPUT)));
    const args = structuredClone(ARGS);
    const call = connect().call('delete_event', args, ALLOWED);
    // What the caller does with its object afterwards does not change what is approved.
    args.eventId = 'other';
    expect(await call).toEqual(OUTPUT);
    const [first, second] = env.fake.requests.map((r) => r.message);
    expect(second!.id).not.toBe(first!.id);
    expect(second!.params).toEqual({
      ...first!.params,
      requestState: 's-7',
      inputResponses: APPROVAL,
    });
    expect(second!.params.arguments).toEqual(ARGS);
    expect(env.allowed).toEqual(['token_refresh', 'request', 'request']);
  });

  /** A form with one part of it changed. */
  const changed = (change: (form: any) => void): object => {
    const form = approvalForm();
    change(form);
    return form;
  };
  const params = (form: any) => form.inputRequests.approval_choice.params;

  test.each<[string, object]>([
    ['without "once"', approvalForm(['ALLOW_TOOL_ALWAYS', 'DENY_ONCE'])],
    ['with "once" only in other words', approvalForm(['allow_once', 'ALLOW_ONCE '])],
    [
      'with no choices',
      changed((f) => delete params(f).requestedSchema.properties.approval_choice.enum),
    ],
    ['of another mode', changed((f) => (params(f).mode = 'url'))],
    ['without a mode', changed((f) => delete params(f).mode)],
    [
      'of another method',
      changed((f) => (f.inputRequests.approval_choice.method = 'sampling/createMessage')),
    ],
    [
      'under another key',
      changed((f) => (f.inputRequests = { other: f.inputRequests.approval_choice })),
    ],
    [
      'with a second request',
      changed((f) => (f.inputRequests.other = f.inputRequests.approval_choice)),
    ],
    [
      'that asks for more',
      changed((f) => (params(f).requestedSchema.properties.password = { type: 'string' })),
    ],
    ['without state', changed((f) => delete f.requestState)],
    ['with an empty state', changed((f) => (f.requestState = ''))],
    ['with too long a state', changed((f) => (f.requestState = 'x'.repeat(64 * 1024 + 1)))],
  ])('%s is not answered', async (_, form) => {
    env.fake.next(answerWith(form));
    const client = connect({ maxBytes: 200_000 });
    expect(await failure(client.call('delete_event', ARGS, ALLOWED))).toBe('needs_approval');
    expect(env.fake.requests).toHaveLength(1);
  });

  test.each<[string, object]>([
    ['no requests at all', { resultType: 'input_required' }],
    ['only a state', { resultType: 'input_required', requestState: 'state-1' }],
    ['an empty list of requests', changed((f) => (f.inputRequests = {}))],
    ['requests that are a list', changed((f) => (f.inputRequests = [params(f)]))],
    ['a request without a method', changed((f) => (f.inputRequests.approval_choice = {}))],
    ['output beside it', changed((f) => (f.structuredContent = OUTPUT))],
    ['output as text beside it', changed((f) => (f.content = [{ type: 'text', text: '{}' }]))],
  ])('that is none, with %s, leaves a write unknown', async (_, result) => {
    const client = connect();
    env.fake.next(answerWith(result));
    expect(await failure(client.call('delete_event', ARGS, ALLOWED))).toBe('unknown_result');
    env.fake.next(answerWith(result));
    expect(await failure(client.call('get_event', ARGS, READ))).toBe('tool_failed');
    expect(env.fake.requests).toHaveLength(2);
  });

  test.each([READ, WRITE])('is not answered without `allowOnce`: %j', async (how) => {
    env.fake.next(answerWith(approvalForm()));
    expect(await failure(connect().call('delete_event', ARGS, how))).toBe('needs_approval');
    expect(env.fake.requests).toHaveLength(1);
  });

  test('that comes again is not answered again', async () => {
    env.fake.next(answerWith(approvalForm()));
    env.fake.next(answerWith(approvalForm(['ALLOW_ONCE'], 'state-2')));
    expect(await failure(connect().call('delete_event', ARGS, ALLOWED))).toBe('needs_approval');
    expect(env.fake.requests).toHaveLength(2);
  });

  test('with the wrong id is not answered', async () => {
    env.fake.next((response, request) =>
      json(response, { ...messageFor(request, approvalForm()), id: 99 }),
    );
    expect(await failure(connect().call('delete_event', ARGS, ALLOWED))).toBe('unknown_result');
    expect(env.fake.requests).toHaveLength(1);
  });

  test.each<[string, Answer, string]>([
    ['a lost reply', drop, 'unknown_result'],
    ['a failed tool', answerWith(toolError()), 'unknown_result'],
    ['a refusal', answerWith(toolError('UserDeniedAction')), 'turned_down'],
    ['status 401', (response) => json(response, {}, 401), 'try_again'],
  ])('then %s to the answer is told apart', async (_, answer, kind) => {
    env.fake.next(answerWith(approvalForm()));
    env.fake.next(answer);
    expect(await failure(connect().call('delete_event', ARGS, ALLOWED))).toBe(kind);
    expect(env.fake.requests).toHaveLength(2);
  });
});

describe('"stop"', () => {
  /** A call that gets a form, with a token that is not kept, so that each request needs one. */
  async function stoppedAt(at: number) {
    env.stopAt = at;
    env.fake.nextToken((response) => json(response, { access_token: 'made-up-a', expires_in: 0 }));
    env.fake.nextToken((response) => json(response, { access_token: 'made-up-b', expires_in: 0 }));
    env.fake.next(answerWith(approvalForm()));
    const error: any = await connect()
      .call('delete_event', ARGS, ALLOWED)
      .then(
        () => expect.fail('it succeeded'),
        (thrown: unknown) => thrown,
      );
    expect(error).toBeInstanceOf(Stop);
    expect(env.allowed).toHaveLength(at);
    expect(env.fake.refreshes.length + env.fake.requests.length).toBe(at);
    return error.nothingDone;
  }

  test.each([0, 1])('before request %i sends no more, and says no more', async (at) => {
    expect(await stoppedAt(at)).toBeUndefined();
  });

  test.each([2, 3])('before request %i, after the form, says nothing was done', async (at) => {
    expect(await stoppedAt(at)).toBe(true);
  });

  test('is read between two large replies, of two clients', async () => {
    const reply = toolOutput({ large: 'x'.repeat(40_000) });
    const held: (() => void)[] = [];
    const hold: Answer = (response, request) => {
      held.push(() => answerWith({ ...reply, content: [] })(response, request));
      // Both at once, so that both are there to be read in the same turn.
      if (held.length === 2) for (const release of held) release();
    };
    const order: string[] = [];
    const parse = JSON.parse;
    vi.spyOn(JSON, 'parse').mockImplementation((text) => {
      if (text.includes('"large"')) {
        order.push('reply');
        if (order.length === 1) setImmediate(() => order.push('stop'));
      }
      return parse(text);
    });
    const calls = [connect(), connect()].map((client) => {
      env.fake.next(hold);
      return client.call('get_event', ARGS, READ);
    });
    await Promise.all(calls);
    expect(order).toEqual(['reply', 'stop', 'reply']);
  });

  test('a token that cannot be had for the answer leaves nothing done', async () => {
    env.fake.nextToken((response) => json(response, { access_token: 'made-up-a', expires_in: 0 }));
    env.fake.nextToken((response) => json(response, {}, 400));
    env.fake.next(answerWith(approvalForm()));
    expect(await failure(connect().call('delete_event', ARGS, ALLOWED))).toBe('auth_expired');
    expect(env.fake.requests).toHaveLength(1);
  });
});

describe('closing', () => {
  test('ends a call under way, and sends none after it', async () => {
    const client = connect({ timeoutMs: 60_000 });
    const arrived = Promise.withResolvers<void>();
    env.fake.next(() => arrived.resolve());
    const pending = failure(client.call('delete_event', ARGS, WRITE));
    await arrived.promise;
    client.close();
    expect(await pending).toBe('unknown_result');
    expect(await failure(client.call('delete_event', ARGS, WRITE))).toBe('unreachable');
    expect(env.fake.requests).toHaveLength(1);
  });

  test('ends a refresh under way, and sends nothing', async () => {
    // Far longer than the test may take: only closing can end the refresh.
    const client = connect({ signInTimeoutMs: 60_000 });
    const arrived = Promise.withResolvers<void>();
    env.fake.nextToken(() => arrived.resolve());
    const pending = failure(client.call('delete_event', ARGS, WRITE));
    await arrived.promise;
    client.close();
    expect(await pending).toBe('unreachable');
    expect(env.fake.refreshes).toHaveLength(1);
    expect(env.fake.requests).toEqual([]);
  });

  test('between a form and its answer sends no answer', async () => {
    const client: McpClient = connect({
      signInGate: (kind) => {
        // The second refresh: the form has been read, and its answer is being prepared.
        if (env.allowed.length === 2) client.close();
        env.allowed.push(kind);
      },
    });
    for (const token of ['made-up-a', 'made-up-b']) {
      env.fake.nextToken((response) => json(response, { access_token: token, expires_in: 0 }));
    }
    env.fake.next(answerWith(approvalForm()));
    expect(await failure(client.call('delete_event', ARGS, ALLOWED))).toBe('unreachable');
    expect(env.fake.requests).toHaveLength(1);
  });
});

describe('the imitation', () => {
  const times = {
    startTime: '2026-03-03T10:00:00-08:00',
    endTime: '2026-03-03T10:30:00-08:00',
    timeZone: 'America/Los_Angeles',
  };
  const week = {
    calendarId: 'primary',
    startTime: '2026-03-02T00:00:00-08:00',
    endTime: '2026-03-09T00:00:00-08:00',
  };

  test('runs the five tools on the fake calendar, after a form too', async () => {
    const client = connect();
    env.fake.askNext();
    const made = (await client.call(
      'create_event',
      {
        calendarId: 'primary',
        summary: 'Planning',
        ...times,
        attendees: [{ email: 'guest@example.com' }],
        notificationLevel: 'NONE',
      },
      ALLOWED,
    )) as { id: string; updated: string };
    expect(env.fake.requests).toHaveLength(2);
    expect(env.calendar.events()).toHaveLength(1);
    const ids = { calendarId: 'primary', eventId: made.id };

    const moved = await client.call(
      'update_event',
      { ...ids, ...times, endTime: '2026-03-03T11:00:00-08:00', notificationLevel: 'ALL' },
      WRITE,
    );
    expect(moved).toMatchObject({ end: { dateTime: '2026-03-03T11:00:00-08:00' } });
    expect(await client.call('get_event', ids, READ)).toEqual(moved);
    expect(await client.call('list_events', week, READ)).toMatchObject({ events: [moved] });
    await client.call('delete_event', { ...ids, notificationLevel: 'NONE' }, WRITE);
    expect(await client.call('list_events', week, READ)).toEqual({
      timeZone: 'America/Los_Angeles',
    });
    expect(env.calendar.invites.map((one) => one.kind)).toEqual(['update']);
  });

  test('runs nothing for a form that is not answered, and can lose a reply', async () => {
    const client = connect();
    const create = { summary: 'Planning', ...times };
    env.fake.askNext();
    await failure(client.call('create_event', create, WRITE));
    expect(env.calendar.events()).toEqual([]);
    env.calendar.lostReply();
    expect(await failure(client.call('create_event', create, WRITE))).toBe('unknown_result');
    expect(env.calendar.events()).toHaveLength(1);
  });

  test('refuses the visibility "confidential", and makes nothing', async () => {
    const create = { summary: 'Planning', ...times, visibility: 'confidential' };
    expect(await failure(connect().call('create_event', create, WRITE))).toBe('unknown_result');
    expect(env.calendar.events()).toEqual([]);
  });

  /** Events an hour long, one on each day from the day the fake clock starts. */
  const seed = (count: number) => {
    for (let i = 0; i < count; i++) {
      const at = (hour: number) => ({
        dateTime: new Date(Date.UTC(2026, 2, 2, hour + i * 24)).toISOString(),
      });
      env.calendar.seed({ id: `event${i}`, start: at(20), end: at(21) });
    }
  };
  type Page = { events: { id: string }[]; nextPageToken?: string };
  const list = async (client: McpClient, args: object) =>
    (await client.call('list_events', { ...week, ...args }, READ)) as Page;

  test('keeps to `pageSize`', async () => {
    seed(3);
    const client = connect();
    const first = await list(client, { pageSize: 2 });
    expect(first.events.map((e) => e.id)).toEqual(['event0', 'event1']);
    const second = await list(client, { pageSize: 2, pageToken: first.nextPageToken });
    expect(second.events.map((e) => e.id)).toEqual(['event2']);
    expect(second.nextPageToken).toBeUndefined();
    expect(env.calendar.pageSize).toBe(250);
  });

  test.each([
    [undefined, 100],
    [1000, 250],
  ])('gives for a `pageSize` of %s at most %i', async (pageSize, most) => {
    env.calendar.pageSize = 1000;
    seed(251);
    const client = connect({ maxBytes: 1_000_000, maxMarks: 100_000 });
    const page = await list(client, { pageSize, endTime: '2027-01-01T00:00:00-08:00' });
    expect(page.events).toHaveLength(most);
  });

  test('takes a missing `startTime` as now', async () => {
    seed(2);
    // The first event is over at 13:00 in Los Angeles.
    env.clock.advance(4 * 60 * 60 * 1000);
    const page = await list(connect(), { startTime: undefined });
    expect(page.events.map((e) => e.id)).toEqual(['event1']);
  });

  test('refuses a token it did not give', async () => {
    const sent: McpRequest[] = [];
    env.fake.nextToken((response, request) => {
      sent.push(request);
      json(response, { access_token: 'made-up-other', expires_in: 3600 });
    });
    expect(await failure(connect().call('list_events', week, READ))).toBe('try_again');
  });
});
