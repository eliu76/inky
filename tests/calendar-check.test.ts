// The check program the user runs against Google (scripts/calendar-check.ts), here against a loopback
// imitation only: what it may change, and what it may show.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import {
  answerWith,
  approvalForm,
  drop,
  FAKE_CREDENTIALS,
  FakeGoogleMcp,
  json,
  messageFor,
  toolError,
  toolOutput,
  type Answer,
  type McpRequest,
} from '../fakes/google-mcp.ts';
import { runCheck, type Options } from '../scripts/calendar-check.ts';

let calendar: FakeCalendar;
let fake: FakeGoogleMcp;
let folder: string;
let shown: string[];

beforeEach(async () => {
  calendar = new FakeCalendar();
  fake = await FakeGoogleMcp.start(calendar);
  folder = mkdtempSync(join(tmpdir(), 'inky-check-'));
  shown = [];
  rules.length = 0;
});
afterEach(async () => {
  await fake.close();
  rmSync(folder, { recursive: true });
});

const GUESTS = 'pat@example.org, kim@example.org';
const MAILBOX = 'lee@example.org';

/** The user: says yes to every step, unless `answer` says otherwise. */
type User = (question: string, sentence: string) => string | undefined;
const usual: User = (question) => {
  if (question.startsWith('Type yes')) return 'yes';
  if (question.startsWith('Type once')) return 'once';
  if (question.includes('up to 20 addresses')) return GUESTS;
  if (question.includes('type one address')) return MAILBOX;
  return question.startsWith('Did any') ? 'no' : 'yes';
};

async function run(user: User = () => undefined, extra: Partial<Options> = {}): Promise<string> {
  shown = [];
  await runCheck({
    credentials: FAKE_CREDENTIALS,
    folder,
    url: fake.url,
    tokenUrl: fake.tokenUrl,
    say: (line) => void shown.push(line),
    ask: async (question) => {
      const sentence = shown.at(-1) ?? '';
      shown.push(question);
      return user(question, sentence) ?? usual(question, sentence)!;
    },
    ...extra,
  });
  return shown.join('\n');
}

const calls = () => fake.requests.map(({ message }) => message.params);
const writes = () => calls().filter(({ name }) => !['list_events', 'get_event'].includes(name));
const remaining = () => calendar.events().filter((event) => event.status !== 'cancelled');
const report = () => readFileSync(join(folder, 'calendar-check-report.txt'), 'utf8');
const foreign = () =>
  calendar.seed({
    id: 'theirs',
    summary: 'Secret dentist',
    start: { dateTime: '2026-05-05T10:00:00-07:00' },
    end: { dateTime: '2026-05-05T11:00:00-07:00' },
  });

/** Lets `count` calls through to the imitation before `answer` takes one. */
function after(count: number, answer: Answer): void {
  for (let n = 0; n < count; n++) fake.next(undefined as unknown as Answer);
  fake.next(answer);
}

describe('a whole run', () => {
  test('answers the questions and leaves no event behind', async () => {
    await run();
    expect(remaining()).toEqual([]);
    expect(calendar.events().length).toBeGreaterThanOrEqual(8);
    expect(report()).toContain('- good: All typed guests come back (typed 2, came back 2)');
    expect(report()).toContain('- good: A list of 190 guests comes back whole (190 came back');
    expect(report()).toContain('- good: Mail is sent when it is asked for');
    expect(report()).toContain('- good: A read of a deleted event can be told');
    expect(report()).toContain('- good: A delete answers that the event is cancelled');
    // The imitation knows no series and no time without an offset.
    expect(report()).toContain('- different: A weekly event is listed as single dates');
    expect(report()).toContain('- not found out: A time without an offset');
    expect(report()).toContain('- not found out: A holiday');
    expect(shown.join('\n')).toContain('All made-up events are deleted.');
  });

  test('every change says who gets mail: nobody, but in the one announced step', async () => {
    await run();
    const levels = writes().map(({ arguments: args }) => [args.notificationLevel, args.attendees]);
    expect(levels.filter(([level]) => level === 'ALL')).toEqual([['ALL', [{ email: MAILBOX }]]]);
    expect(levels.every(([level]) => level === 'ALL' || level === 'NONE')).toBe(true);
    expect(calendar.invites).toHaveLength(1);
    expect(shown.join('\n')).toContain(
      `SENDS one mail, an invitation to a made-up event, to ${MAILBOX}`,
    );
  });

  test('guests are those typed and made-up ones at example.com', async () => {
    await run();
    const guests = writes().flatMap(({ arguments: args }) => args.attendees ?? []);
    const others = guests.filter(({ email }) => !/^made-up-guest-\d+@example\.com$/.test(email));
    expect(others.map(({ email }) => email)).toEqual([...GUESTS.split(', '), MAILBOX]);
    expect(guests).toHaveLength(193);
    expect(writes().every(({ arguments: args }) => args.calendarId === 'primary')).toBe(true);
    const added = writes().filter(({ name }) => name === 'create_event');
    expect(added.every((one) => one.arguments.summary.startsWith('MADE UP (Inky check) '))).toBe(
      true,
    );
  });

  test('neither the report nor the screen holds a secret or a text of a reply', async () => {
    const screen = await run();
    const secrets = [...Object.values(FAKE_CREDENTIALS), 'made-up-access-token', 'Made-up error'];
    for (const text of [screen, report()]) {
      for (const secret of secrets) expect(text).not.toContain(secret);
    }
    expect(report()).not.toMatch(/@|MADE UP \(|made-up|mcp0|abcdef|America/);
  });

  test('typed text that is not up to 20 addresses is left out and not shown again', async () => {
    const many = Array.from({ length: 21 }, (_, n) => `a${n}@example.org`).join(',');
    for (const typed of [many, 'hunter2']) {
      const screen = await run((question) => (question.includes('address') ? typed : undefined));
      expect(screen).not.toContain(typed);
      expect(writes().flatMap(({ arguments: args }) => args.attendees ?? [])).toHaveLength(190);
      fake.requests.length = 0;
    }
  });
});

describe('an account with events of its own', () => {
  test('is refused with counts and types only, and nothing is changed', async () => {
    foreign();
    const screen = await run();
    expect(screen).toContain('holds 1 events that this program did not make (types: DEFAULT 1)');
    expect(screen).toContain('separate');
    expect(screen).not.toContain('dentist');
    expect(writes()).toEqual([]);
    expect(remaining()).toHaveLength(1);
  });

  test('also if the event is on the second page', async () => {
    calendar.pageSize = 1;
    writeFileSync(
      join(folder, 'calendar-check.json'),
      JSON.stringify({ tag: 'aaaa', titles: [], ids: ['mine'] }),
    );
    calendar.seed({ ...foreign(), id: 'mine' });
    calendar.seed({ ...foreign(), id: 'theirs2' });
    await run();
    expect(calls().map((one) => one.arguments.pageToken)).toContain('page-1');
    expect(writes()).toEqual([]);
  });

  test.each([
    ['another field', { items: [{ id: 'x' }] }],
    ['events that are no list', { timeZone: 'UTC', events: 'x' }],
    ['an event without an ID', { events: [{}] }],
  ])('a reply with %s is not taken for an empty calendar', async (_, output) => {
    fake.next(answerWith(toolOutput(output)));
    expect(await run()).toContain('could not be listed');
    expect(writes()).toEqual([]);
  });

  test('a list that does not show the first new event ends the check', async () => {
    // The two lists before it, the create, then the list that should show it.
    after(3, answerWith(toolOutput({ timeZone: 'UTC' })));
    expect(await run()).toContain('was not listed');
    expect(writes().map(({ name }) => name)).toEqual(['create_event', 'delete_event']);
    expect(remaining()).toEqual([]);
  });
});

describe('without "yes"', () => {
  test.each(['', 'y', 'Yes', 'no'])('"%s" at the start sends nothing', async (typed) => {
    await run(() => typed);
    expect(fake.requests).toEqual([]);
    expect(fake.refreshes).toEqual([]);
    expect(existsSync(join(folder, 'calendar-check-report.txt'))).toBe(false);
  });

  test('a later step changes nothing', async () => {
    await run((_, sentence) => (sentence.includes('in the year 2020') ? 'no' : undefined));
    expect(writes()).toEqual([]);
    expect(report()).toContain('- not found out: All typed guests');
  });

  test('what was made stays until the next run, which deletes it', async () => {
    const screen = await run((_, sentence) =>
      /weekly event|deletes the made-up/.test(sentence) ? 'no' : undefined,
    );
    expect(remaining()).toHaveLength(1);
    expect(screen).toContain('Run the same command again');
    await run((_, sentence) => (sentence.includes('in the year 2020') ? 'no' : undefined));
    expect(remaining()).toEqual([]);
  });
});

describe('failures', () => {
  test('a create without a reply is not sent again, and its event is deleted', async () => {
    calendar.lostReply('insertEvent');
    const screen = await run();
    expect(screen).toContain('No answer came from Google when asked to add a past event');
    const past = writes().filter((one) => String(one.arguments.summary).includes('a past event'));
    expect(past).toHaveLength(1);
    expect(screen).toContain('All made-up events are deleted.');
    expect(remaining()).toEqual([]);
  });

  test('the title of an event is on file before it is asked for', async () => {
    let onFile = '';
    after(2, (response, request) => {
      onFile = readFileSync(join(folder, 'calendar-check.json'), 'utf8');
      response.socket!.destroy();
    });
    await run();
    expect(onFile).toContain(writes()[0]!.arguments.summary);
  });

  test('an event that cannot be deleted is named', async () => {
    const refuse: Answer = (response, request) =>
      json(response, messageFor(request, { resultType: 'complete', isError: true, content: [] }));
    const screen = await run((_, sentence) => {
      if (sentence.includes('weekly event')) return 'no';
      if (sentence.includes('deletes the made-up')) fake.next(refuse);
    });
    expect(screen).toContain(
      'Still in the calendar (titles start "MADE UP (Inky check)"): a past event.',
    );
  });

  test('a damaged record stops the program before anything is sent', async () => {
    writeFileSync(join(folder, 'calendar-check.json'), '{');
    expect(await run()).toContain('cannot be read');
    expect(fake.requests).toEqual([]);
    expect(readFileSync(join(folder, 'calendar-check.json'), 'utf8')).toBe('{');
  });

  test('an unforeseen error is not shown', async () => {
    const screen = await run((_, sentence) => {
      if (sentence.includes('weekly event')) throw new Error('unforeseen-value');
      return undefined;
    });
    expect(screen).toContain('Something unexpected went wrong');
    expect(screen).not.toContain('unforeseen-value');
    expect(remaining()).toEqual([]);
  });

  test('values that Google refuses are not shown', async () => {
    const credentials = { ...FAKE_CREDENTIALS, refreshToken: 'wrong-token-value' };
    const screen = await run(undefined, { credentials });
    expect(screen).toContain('did not accept the three values');
    expect(screen).not.toContain('wrong-token-value');
    expect(fake.requests).toEqual([]);
  });
});

describe("Google's confirmation", () => {
  const answers = () =>
    calls().flatMap(
      (one: any) => one.inputResponses?.approval_choice.content.approval_choice ?? [],
    );
  const asked = (choices?: string[]) => (_: string, sentence: string) => {
    if (sentence.includes('in the year 2020')) {
      fake.next(answerWith(approvalForm(choices)));
    }
    return undefined;
  };

  test('"once" allows it once', async () => {
    const screen = await run((question, sentence) => {
      if (sentence.includes('in the year 2020')) fake.askNext();
      return undefined;
    });
    expect(screen).toContain('Google asks for its own confirmation to add a past event.');
    expect(answers()).toEqual(['ALLOW_ONCE']);
    expect(report()).toContain(
      '- different: Changes to events without guests need no confirmation',
    );
    expect(report()).toContain('add a past event: form (ALLOW_ONCE, DENY_ONCE)');
  });

  test.each(['no', 'yes', 'always', 'ALLOW_TOOL_ALWAYS', ''])('"%s" does not', async (typed) => {
    await run((question, sentence) => {
      if (question.startsWith('Type once')) return typed;
      return asked(['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'])(question, sentence);
    });
    expect(answers()).toEqual(['DENY_ONCE']);
    expect(report()).toContain('saying no: ');
  });

  test('a form without "once" or "no" to choose gets no answer', async () => {
    const screen = await run(asked(['ALLOW_TOOL_ALWAYS']));
    expect(screen).toContain('does not answer');
    expect(screen).not.toContain('Type once');
    expect(screen).not.toContain('Made-up preview');
    expect(answers()).toEqual([]);
  });

  test('without "no" to choose, saying no sends nothing', async () => {
    await run((question, sentence) => {
      if (question.startsWith('Type once')) return 'no';
      return asked(['ALLOW_ONCE'])(question, sentence);
    });
    expect(answers()).toEqual([]);
  });
});

test('started without values of its own, it takes none of the real Inky and sends nothing', () => {
  const script = fileURLToPath(new URL('../scripts/calendar-check.ts', import.meta.url));
  const env = {
    PATH: process.env['PATH'],
    GOOGLE_CLIENT_ID: 'real-id',
    GOOGLE_CLIENT_SECRET: 'real-secret',
    GOOGLE_REFRESH_TOKEN: 'real-token',
  };
  const done = spawnSync(process.execPath, [script], { env, input: 'yes\n', encoding: 'utf8' });
  expect(done.status).toBe(1);
  expect(done.stdout).toContain('Set INKY_CHECK_GOOGLE_CLIENT_ID, ');
  expect(done.stdout).not.toContain('real-');
});

/** Answers every call that `of` picks with `answer`, by the first such rule; the imitation the rest. */
const rules: [(params: McpRequest['message']['params']) => boolean, Answer][] = [];
function when(of: (typeof rules)[number][0], answer: Answer): void {
  if (rules.push([of, answer]) > 1) return;
  vi.spyOn(fake.requests, 'push').mockImplementation((request) => {
    const rule = rules.find(([picks]) => picks(request.message.params));
    if (rule) fake.next(rule[1]);
    return Array.prototype.push.call(fake.requests, request);
  });
}
const status =
  (code: number): Answer =>
  (response) =>
    json(response, {}, code);
const failed = (reason?: string) => answerWith(toolError(reason));
const line = (question: string) =>
  report()
    .split('\n')
    .find((one) => one.includes(`: ${question}`));
const tool =
  (name: string, label = '') =>
  (params: McpRequest['message']['params']) =>
    params.name === name && String(params.arguments.summary ?? '').includes(label);
const readOf = (label: string) => (params: McpRequest['message']['params']) =>
  params.name === 'get_event' &&
  calendar
    .events()
    .some((one) => one.id === params.arguments.eventId && one.summary.includes(label));
const neverMade = (params: McpRequest['message']['params']) =>
  params.name === 'get_event' && params.arguments.eventId.startsWith('abcdef');
const openList = (params: McpRequest['message']['params']) =>
  params.name === 'list_events' && params.arguments.startTime === undefined;

describe('"good" only from calls that succeeded', () => {
  const FORMS = 'Changes to events without guests';

  test.each([403, 429, 500])('creates refused with HTTP %s are not "no form"', async (code) => {
    when(
      (params) => tool('create_event')(params) && !params.arguments.summary.includes('past'),
      status(code),
    );
    await run();
    expect(line(FORMS)).toMatch(/^- not found out/);
    expect(report()).toContain(`add the weekly event: failed: HTTP ${code}`);
  });

  test('one refused delete is enough for "not found out"', async () => {
    when((params) => params.name === 'delete_event', failed());
    await run();
    expect(line(FORMS)).toMatch(/^- not found out/);
  });

  test('a run in which every change succeeds says "good"', async () => {
    // Those that the imitation refuses, and the one it cannot delete.
    const refused = /without (length|offset)|all-day|working location|birthday/;
    when(
      (params) => params.name === 'create_event' && refused.test(params.arguments.summary),
      answerWith(toolOutput({ id: 'x' })),
    );
    when(
      (params) => params.arguments.eventId === 'x',
      answerWith(toolOutput({ status: 'cancelled' })),
    );
    await run();
    expect(line(FORMS)).toMatch(/^- good/);
  });

  test('if nothing succeeds after the start, nothing is "good"', async () => {
    when((params) => params.name !== 'list_events', status(403));
    const screen = await run();
    const good = report()
      .split('\n')
      .filter((one) => one.startsWith('- good'));
    expect(good.filter((one) => !one.includes('Replies have the form'))).toEqual([]);
    expect(screen).toContain('HTTP 403');
  });

  test('a failed move says nothing about mail', async () => {
    when(tool('update_event'), failed());
    await run();
    expect(line('No mail is sent')).toMatch(/^- not found out: .*tool error/);
  });

  test.each([
    ['Both times 01:30', readOf('the second 01:30')],
    ['A list of 190 guests', readOf('190 guests')],
    ['An own event says', readOf('a past event')],
    ['All typed guests', readOf('your guests')],
    ['A time without an offset', tool('create_event', 'without offset')],
    ['An all-day event', tool('create_event', 'all-day')],
    ['A list without a start', openList],
    ['A delete answers', (params: any) => params.name === 'delete_event'],
  ])('a failed call leaves "%s" not found out, with its words', async (question, of) => {
    when(of, failed('backendError'));
    await run();
    expect(line(question)).toMatch(/^- not found out: .*tool error.*reason backendError/);
  });

  test.each([
    ['BIRTHDAY', /^- good/],
    ['DEFAULT', /^- not found out: .*it came back with type DEFAULT/],
    [undefined, /^- not found out: .*type none/],
  ])('a birthday that came back with type %s', async (eventType, verdict) => {
    when(tool('create_event', 'a birthday'), answerWith(toolOutput({ id: 'b1' })));
    const found = { id: 'b1', eventType, availability: 'AVAILABILITY_FREE' };
    when(
      (params) => params.arguments.startTime === '2027-11-14T00:00:00Z',
      answerWith(toolOutput({ events: [found] })),
    );
    when((params) => params.arguments.eventId === 'b1', answerWith(toolOutput({})));
    await run();
    expect(line('A birthday says')).toMatch(verdict);
  });

  test('a list of nothing that shows nothing later does not show that the past is left out', async () => {
    when(openList, answerWith(toolOutput({ timeZone: 'UTC' })));
    await run();
    expect(line('A list without a start')).toMatch(/^- not found out/);
  });
});

describe('errors that can be told', () => {
  const UNKNOWN = 'A read of an event that never was';

  test.each([429, 401, 500, 503])('HTTP %s for a missing event is not "good"', async (code) => {
    when(neverMade, status(code));
    await run();
    expect(line(UNKNOWN)).toMatch(new RegExp(`^- not found out: .*HTTP ${code}`));
  });

  test('an error without anything of its own cannot be told', async () => {
    await run();
    expect(line(UNKNOWN)).toMatch(/^- different: .*HTTP 200, tool error, no error details/);
  });

  test('"not found" can', async () => {
    when(neverMade, failed('notFound'));
    await run();
    expect(line(UNKNOWN)).toMatch(/^- good: .*reason notFound/);
  });

  test('an event without length that comes back with a length is different', async () => {
    const longer = toolOutput({
      id: 'x',
      start: { dateTime: '2027-11-18T10:00:00-08:00' },
      end: { dateTime: '2027-11-18T10:30:00-08:00' },
    });
    when(tool('create_event', 'without length'), answerWith(longer));
    await run();
    expect(line('An event without length can be added')).toMatch(/^- different/);
  });
});

describe('what may be left', () => {
  const hide = () => {
    // A list that leaves out the event without length, which can be added here.
    when(tool('create_event', 'without length'), answerWith(toolOutput({ id: 'hidden1' })));
  };

  test('a delete that failed is not told as deleted, though no list shows the event', async () => {
    hide();
    when((params) => params.arguments.eventId === 'hidden1', failed());
    const screen = await run();
    expect(screen).not.toContain('All made-up events are deleted.');
    expect(screen).toMatch(/May be left in the calendar \(.*an event without length/);
    // The next run looks again, by ID.
    fake.requests.length = 0;
    const second = await run((_, sentence) => (sentence.includes('year 2020') ? 'no' : undefined));
    expect(calls().map((one) => one.arguments.eventId)).toContain('hidden1');
    expect(second).toContain('an event without length');
    expect(second).not.toContain('All made-up events are deleted.');
  });

  test('a create without a reply, of an event no list shows, is named', async () => {
    when(tool('create_event', 'without length'), drop);
    const screen = await run();
    expect(screen).not.toContain('All made-up events are deleted.');
    expect(screen).toMatch(/May be left in the calendar \(.*an event without length/);
    const second = await run((_, sentence) => (sentence.includes('year 2020') ? 'no' : undefined));
    expect(second).toContain('an event without length');
  });
});

describe('one failure does not end the rest', () => {
  test.each([
    ['a create without a reply', tool('create_event', 'weekly'), drop],
    ['a read without a reply', readOf('190 guests'), drop],
    ['the open list refused', openList, failed()],
    ['an odd list', openList, answerWith(toolOutput({ events: [null] }))],
    ['odd guests', readOf('190 guests'), answerWith(toolOutput({ attendees: 'x' }))],
    [
      'an odd error code',
      neverMade,
      answerWith({ isError: true, _meta: { 'google.com/error': { code: { toString: 1 } } } }),
    ],
  ])('%s', async (_, of, answer) => {
    when(of, answer);
    const screen = await run();
    expect(line('A delete answers')).toMatch(/^- good/);
    expect(screen).toContain('saved as local/calendar-check-report.txt');
    expect(remaining()).toEqual([]);
  });

  test('access refused for everything ends early and says so', async () => {
    let gone = false;
    when((params) => (gone ||= tool('create_event', 'weekly')(params)), status(401));
    const screen = await run();
    expect(screen).toContain('refuses access');
    expect(screen).not.toContain('type up to 20');
    expect(screen).not.toContain('All made-up events are deleted.');
    expect(screen).toContain('a past event');
  });

  test('the list without a start comes last', async () => {
    await run();
    const reads = calls().filter((one) => !one.arguments.summary);
    const at = reads.findIndex(openList);
    const later = reads.slice(at + 1).filter((one) => one.name === 'get_event');
    expect(later).toEqual([]);
    expect(writes().findIndex((one) => one.name === 'create_event')).toBeGreaterThanOrEqual(0);
    expect(
      calls()
        .slice(calls().findIndex(openList) + 1)
        .map((one) => one.name),
    ).not.toContain('create_event');
  });

  test('mail is asked about at the end, after waiting', async () => {
    const screen = await run();
    const wait = screen.indexOf('Wait a few minutes');
    expect(wait).toBeGreaterThan(screen.indexOf('All made-up events are deleted.'));
    expect(screen.indexOf('Did any of these guests')).toBeGreaterThan(wait);
    expect(screen.indexOf('Did the mail')).toBeGreaterThan(wait);
  });
});

test('a list with an event that is none is not the form Inky expects', async () => {
  when(openList, answerWith(toolOutput({ events: [null] })));
  await run();
  expect(line('Replies have the form')).toMatch(/^- different/);
});

test('a run without any successful reply says nothing about their form', async () => {
  when(() => true, status(403));
  await run();
  expect(line('Replies have the form')).toMatch(/^- not found out/);
});
