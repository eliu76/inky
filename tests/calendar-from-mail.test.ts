// An event suggested from a mail: always asked, and its title never reaches the assistant (R76.2,
// R76.3, R77.2). The block that hands over the draft is made up.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Draft } from '../src/gate/block.ts';
import type { AnyBlock } from '../src/gate/blocks/index.ts';
import { calendar } from '../src/gate/blocks/calendar/index.ts';
import type { GateResponse } from '../src/types.ts';
import { at, calendarGate, type CalendarGate } from './support/calendar-gate.ts';
import { shipped } from './support/gate-folder.ts';

const SECRET = 'Zebraquux';
const HIDDEN = 'an event from your mail';
const MARK = 'Suggested from an email';
const NOTICE = 'Suggested from an email. Inky cannot check who sent it.';
const ASSUMED = 'Its length of 1 hour is assumed.';
const UNLEARNED =
  'Inky never learned whether this same event was made before, so it may now be made twice.';
const TIMES = { start: at('14:00'), end: at('14:15') };
const DRAFT: Draft = {
  title: `Bill: ${SECRET} Power, 64.00 USD, due Mar 10`,
  ...TIMES,
  assumedEnd: false,
};

let draft: Draft;

/** Hands over the draft for "add N", as the mail block does. */
const post: AnyBlock = {
  name: 'post',
  noun: 'your post',
  operations: new Map(),
  actions: ['post_line'],
  outsideText: [],
  data: { reads: 'Nothing.', keeps: 'Nothing.', wants: [] },
  words: {
    details: () => [],
    askedAgain: () => undefined,
    summary: () => '',
    tooLong: () => '',
  },
  open: () => ({
    run: async () => {
      throw new Error('no operation');
    },
    approved: async () => {
      throw new Error('nothing to approve');
    },
    typed: (text) => (/^add \d+$/.test(text) ? { draft, ref: Number(text.slice(4)) } : undefined),
  }),
};

let g: CalendarGate;
/** Every response the assistant got. */
let answers: GateResponse[];

beforeEach(() => {
  g = calendarGate({ blocks: [calendar, post] });
  draft = DRAFT;
  answers = [];
  policy((text) => text.replace(/(changes_without_code_per_hour:) \d+/, '$1 100'));
});
afterEach(() => g.remove());

const policy = (edit: (text: string) => string) => writeFileSync(g.policyPath, edit(shipped));
const line = (rule: string) =>
  policy((text) => text.replace(/^ {2}add_event_from_email:.*$/m, rule));

async function ask(number = 1): Promise<void> {
  await g.say(`add ${number}`);
  await g.gate.idle();
}
async function yes(): Promise<void> {
  await g.yes();
  await g.gate.idle();
}
async function add(number = 1): Promise<void> {
  await ask(number);
  await yes();
}

async function call(name: string, args: object = {}): Promise<GateResponse> {
  const response = await g.handle(name, args);
  answers.push(response);
  return response;
}
const list = () => call('list_events', { from: at('00:00'), to: at('23:59') });
const create = (title: string, more: object = {}) =>
  call('create_event', { title, ...TIMES, guests: [], ...more });
const mailEvent = () => g.calendar.events().find((event) => event.description === MARK)!;
const lastSent = () => g.chat.sent.at(-1)!;
const open = () => g.gate.openApprovals().length;
/** A response without what differs from one call to the next. */
const bare = (response: GateResponse) =>
  JSON.stringify(response).replace(/"(actionId|eventId|expiresAt)":"[^"]*"/g, '"$1":""');

describe('the question', () => {
  test('is the usual one and says where it comes from; nothing is written before the code', async () => {
    await ask();
    const lines = g.question().split('\n');
    expect(lines).toContain('Action: Create an event');
    expect(lines).toContain(`Title: «${DRAFT.title}»`);
    expect(lines).toContain('Guests: none');
    expect(lines).toContain(`Description: «${MARK}»`);
    expect(lines).toContain('Location: none');
    expect(lines).toContain(NOTICE);
    expect(lines).not.toContain(ASSUMED);
    expect(g.writes()).toEqual([]);
    expect(g.logged()).toContain('add_event_from_email:ask:add_event_from_email');
  });

  test('says that a length of 1 hour is assumed', async () => {
    draft = { ...DRAFT, end: at('15:00'), assumedEnd: true };
    await ask();
    expect(g.question().split('\n')).toContain(ASSUMED);
  });

  test('the "yes" makes exactly that event, without guests or place', async () => {
    await add();
    expect(g.writes()).toHaveLength(1);
    const [sent, options] = g.writes()[0]!.args as [Record<string, unknown>, object];
    expect(sent).toMatchObject({ summary: DRAFT.title, description: MARK, location: '' });
    expect(sent).not.toHaveProperty('attendees');
    expect(options).toEqual({ sendUpdates: 'none' });
    expect(g.records()).toMatchObject([{ kind: 'create', state: 'done', fromMail: true }]);
  });

  test.each([
    ['says allow', 'add_event_from_email: allow'],
    ['allows it for a solo event', 'add_event_from_email: { solo: allow, others: allow }'],
  ])('is asked although the policy %s', async (_, rule) => {
    line(`  ${rule}`);
    await ask();
    expect(open()).toBe(1);
    expect(g.writes()).toEqual([]);
  });

  test.each([
    ['says refuse', '  add_event_from_email: refuse'],
    ['refuses a solo event', '  add_event_from_email: { solo: refuse, others: ask }'],
    ['is missing', ''],
  ])('is refused if the line %s, whatever create_event says', async (_, rule) => {
    line(rule);
    await ask();
    expect(open()).toBe(0);
    expect(lastSent()).toContain('The policy does not allow this.');
    expect(g.logged().some((one) => one.startsWith('add_event_from_email:refuse:'))).toBe(true);
  });

  test.each([
    ['no title', ''],
    ['a title longer than any event may have', 'x'.repeat(201)],
  ])('is not asked about a draft with %s', async (_, title) => {
    draft = { ...DRAFT, title };
    await ask();
    expect(open()).toBe(0);
    expect(lastSent()).toContain('The suggestion is not valid.');
  });

  test.each([
    [
      'whose time is over',
      { start: '2026-03-01T09:00:00-08:00', end: '2026-03-01T09:15:00-08:00' },
    ],
    ['that ends before it starts', { end: at('13:00') }],
    ['with a time that is none', { start: 'tomorrow' }],
  ])('is not asked about a draft %s', async (_, more) => {
    draft = { ...DRAFT, ...more };
    await ask();
    expect(open()).toBe(0);
    expect(g.writes()).toEqual([]);
  });
});

describe('after the code', () => {
  test.each(['', '  add_event_from_email: refuse'])(
    'the policy is asked about this name again (%j)',
    async (rule) => {
      await ask();
      line(rule);
      await yes();
      expect(g.writes()).toEqual([]);
    },
  );

  test('"stop" ends the question', async () => {
    await ask();
    const code = /"yes (\d{6})"/.exec(g.question())![1];
    await g.say('stop');
    await g.say('start');
    await g.say(`yes ${code}`);
    expect(g.writes()).toEqual([]);
  });

  test('a new overlap asks again, and the next "yes" makes it', async () => {
    await ask();
    g.seed('other', { start: { dateTime: TIMES.start }, end: { dateTime: TIMES.end } });
    await yes();
    expect(g.writes()).toEqual([]);
    expect(g.question()).toContain('another event now takes that time');
    expect(g.question().split('\n')).toContain(NOTICE);
    await yes();
    expect(g.writes()).toHaveLength(1);
    expect(mailEvent().summary).toBe(DRAFT.title);
  });

  test('a time that has passed is not sent', async () => {
    // The clock of the test starts at 10:00 on that day.
    draft = { ...DRAFT, start: '2026-03-02T10:05:00-08:00', end: '2026-03-02T10:20:00-08:00' };
    await ask();
    const code = /"yes (\d{6})"/.exec(g.question())![1];
    g.clock.advance(6 * 60_000);
    await g.say(`yes ${code}`);
    expect(g.writes()).toEqual([]);
  });
});

describe('the same event again', () => {
  test.each(['insert lost', 'made by the assistant'])(
    'is said in the question, if %s and never learned',
    async (how) => {
      g.calendar.lostReply();
      if (how === 'insert lost') await add();
      else await create(DRAFT.title);
      await ask(2);
      expect(g.question().split('\n')).toContain(UNLEARNED);
    },
  );

  /** The same answers to a right and to a wrong guess: the overlap in both names no title. */
  async function sameAnswers(): Promise<void> {
    const right = await create(DRAFT.title);
    expect(right).toMatchObject({
      status: 'ok',
      result: { overlapCount: 1, overlaps: [{ untrusted: { title: HIDDEN } }] },
    });
    // What the guess itself made would be in the way of the next.
    g.calendar.externalEdit(g.eventIdOf(right), { status: 'cancelled' });
    g.boot();
    const wrong = await create('Another');
    expect(open()).toBe(0);
    expect(bare(wrong)).toBe(bare(right));
    expect(bare(right)).not.toContain(SECRET);
  }

  test('an assistant cannot confirm a title after an addition with an unknown result', async () => {
    g.calendar.lostReply();
    await add();
    await sameAnswers();
  });

  test('nor after an addition that was never saved as done', async () => {
    g.calendar.lostReply();
    await add();
    g.boot();
    await sameAnswers();
  });

  test('nor after the undo of a cancel of it with an unknown result', async () => {
    await add();
    await call('cancel_event', { eventId: mailEvent().id });
    await yes();
    g.calendar.lostReply('insertEvent');
    expect(await call('undo')).toMatchObject({ reason: 'unknown_result' });
    expect(g.records().at(-1)).toMatchObject({
      kind: 'cancel',
      state: 'undoing',
      asked: { title: DRAFT.title },
      fromMail: true,
    });
    await sameAnswers();
  });

  test('an unlearned create of the assistant still asks the assistant', async () => {
    g.calendar.lostReply();
    await create('Planning');
    expect(await create('Planning')).toMatchObject({ status: 'pending_approval' });
  });

  test('an undo file without the mark is read', async () => {
    g.calendar.lostReply();
    await create('Planning');
    const path = join(g.folder, 'undo.json');
    expect(readFileSync(path, 'utf8')).not.toContain('fromMail');
    g.boot();
    expect(await create('Planning')).toMatchObject({ status: 'pending_approval' });
  });
});

describe('the assistant never learns the title', () => {
  const nothingToldOfIt = () => {
    expect(JSON.stringify(answers)).not.toContain(SECRET);
    expect(JSON.stringify(g.logged())).not.toContain(SECRET);
  };

  test('in a list, only the time and fixed words', async () => {
    await add();
    g.calendar.externalEdit(mailEvent().id, {
      location: `${SECRET} Street`,
      attendees: [{ email: 'a@example.com', displayName: SECRET }],
    });
    const listed = await list();
    expect(listed).toMatchObject({
      result: {
        events: [
          {
            start: TIMES.start,
            end: TIMES.end,
            untrusted: { title: HIDDEN, description: '', location: '', guestNames: [] },
          },
        ],
      },
    });
    nothingToldOfIt();
  });

  test('in overlaps, while the user is shown it', async () => {
    await add();
    const made = await create('Call');
    expect(made).toMatchObject({
      result: { overlapCount: 1, overlaps: [{ untrusted: { title: HIDDEN } }] },
    });
    await create('With a guest', { guests: ['a@example.com'] });
    expect(g.question()).toContain(SECRET);
    await yes();
    const eventId = g.eventIdOf(made);
    await call('move_event', { eventId, start: at('14:05'), end: at('14:25') });
    await call('undo');
    await call('find_free_time', {
      durationMinutes: 30,
      range: { type: 'dates', from: '2026-03-09', to: '2026-03-10' },
    });
    nothingToldOfIt();
  });

  test('after the user renamed and moved it, and in every undo and refusal', async () => {
    await add();
    const eventId = mailEvent().id;
    g.calendar.externalEdit(eventId, {
      summary: `${SECRET} renamed`,
      description: `${MARK}<br>paid`,
      start: { dateTime: at('16:00') },
      end: { dateTime: at('16:30') },
    });
    expect(JSON.stringify(await list())).toContain(HIDDEN);
    // The change of the event refuses the undo.
    expect(await call('undo')).toMatchObject({ reason: 'event_changed' });
    await call('move_event', { eventId, start: at('17:00'), end: at('17:30') });
    await call('undo');
    g.calendar.lostReply();
    await call('move_event', { eventId, start: at('18:00'), end: at('18:30') });
    await call('undo');
    await call('cancel_event', { eventId });
    await yes();
    await call('undo');
    await list();
    await call('create_event', { title: 'Call', start: at('18:00'), end: at('18:30'), guests: [] });
    g.calendar.offline = true;
    await list();
    await call('cancel_event', { eventId });
    g.calendar.offline = false;
    g.boot();
    await list();
    await call('undo');
    await call('get_policy');
    nothingToldOfIt();
  });

  test('a new addition with an unknown result is not undone or described', async () => {
    g.calendar.lostReply();
    await add();
    await call('undo');
    await list();
    nothingToldOfIt();
  });

  test('once the user deletes the description, the title is an ordinary one', async () => {
    await add();
    g.calendar.externalEdit(mailEvent().id, { description: '' });
    expect(JSON.stringify(await list())).toContain(SECRET);
  });
});
