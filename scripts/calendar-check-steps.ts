// The questions of the check, as steps the user says yes to, and the report. The report holds fixed
// words, numbers and made-up times only: it is pasted to someone else.

import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { parseRfc3339 } from '../src/time.ts';
import type { Account } from './calendar-check.ts';
import { Ended, errorWords, number, word, type Reply } from './calendar-check-wire.ts';

const QUESTIONS = {
  series: 'A weekly event is listed as single dates, not as one series',
  typed: 'All typed guests come back',
  quiet: 'No mail is sent when none is asked for',
  mail: 'Mail is sent when it is asked for',
  long: 'A list of 190 guests comes back whole',
  self: 'An own event says that you organise it',
  forms: 'Changes to events without guests need no confirmation from Google',
  twice: 'Both times 01:30 of the night the clocks go back stay apart',
  local: 'A time without an offset is read in the zone sent with it',
  noStart: 'A list without a start leaves out the past',
  allDay: 'An all-day event says whether it is free or busy',
  workingLocation: 'A working location says whether it is free or busy',
  birthday: 'A birthday says whether it is free or busy',
  holiday: 'A holiday says whether it is free or busy',
  noLengthAdd: 'An event without length can be added (as a restore does)',
  noLengthMove: 'An event without length can be moved',
  unknown: 'A read of an event that never was gives an error that can be told',
  deleted: 'A read of a deleted event can be told',
  status: 'A delete answers that the event is cancelled',
  empty: 'A list of nothing names the time zone',
  shape: 'Replies have the form Inky expects',
  updated: 'Events carry the time of their last change',
  types: 'Event types are spelled as expected',
};

type Question = keyof typeof QUESTIONS;
export type Verdict = 'good' | 'different' | 'not found out';
export type Answers = Map<Question, [Verdict, string]>;

const ZONE = 'America/Los_Angeles';
/** Google's help: at most 200 people can be invited to an event. */
const CROWD = 190;
const ADDRESS = /^[\w.+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** A time of a reply, in UTC, with whether it came with an offset. */
function moment(value: unknown): { utc: string; offset: boolean } {
  const text = typeof value === 'string' ? value : '';
  const offset = /(Z|[+-]\d\d:\d\d)$/.test(text);
  const instant = parseRfc3339(offset ? text : `${text}Z`);
  return { utc: instant ? instant.toISOString() : 'none', offset };
}

/**
 * Whether an error says that the event is not there, and so differs from what a limit, a lost
 * sign-in or a broken request gives. Nothing if the call was answered with one of the first two.
 */
function toldMissing(reply: Reply): boolean | undefined {
  const codes = [reply.http, number(reply.error?.code)];
  if (reply.lost || reply.refused || reply.form) return undefined;
  if (codes.some((code) => code === 401 || code === 429 || code >= 500)) return undefined;
  const reasons = [reply.error?.details].flat().map((one) => word(one?.reason));
  return (
    codes.some((code) => code === 404 || code === 410) ||
    word(reply.error?.status) === 'NOT_FOUND' ||
    reasons.some((reason) => /not_?found|deleted/i.test(reason))
  );
}

export async function steps(account: Account, answers: Answers): Promise<void> {
  const note = (key: Question, good: boolean, detail: string) =>
    answers.set(key, [good ? 'good' : 'different', detail]);
  const unseen = (key: Question, why: string) => answers.set(key, ['not found out', why]);
  /** One part of the check. An odd reply ends it, and not the ones after it. */
  const part = async (run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      if (error instanceof Ended) throw error;
      account.say('Something unexpected went wrong in this question. The check goes on.');
    }
  };
  const at = (day: string, from = '10:00', to = '11:00') => ({
    startTime: `${day}T${from}:00-08:00`,
    endTime: `${day}T${to}:00-08:00`,
    timeZone: ZONE,
  });
  /** The event just added, as read. Without it, the question says which call failed. */
  const read = async (key: Question, made: { id?: string; reply: Reply }) => {
    const reply = made.id ? await account.get(made.id) : made.reply;
    if (made.id && reply.output) return reply.output;
    unseen(key, errorWords(reply));
    return undefined;
  };
  const move = (what: string, eventId: string, day: string) =>
    account.write(what, 'update_event', { eventId, ...at(day, '12:00', '13:00') });

  await account.step('The program adds one made-up event in the year 2020 and lists it again.');
  const past = await account.create('a past event', at('2020-01-15'));
  const pastTitle = account.title('a past event');
  const isPast = (one: Record<string, any>) => one.id === past.id || one.summary === pastTitle;
  if (!(await account.everything()).events.some(isPast)) {
    // Without this, an empty list would not show that the account is empty.
    account.say(`The new event was not listed (${errorWords(past.reply)}), so the check stops.`);
    return;
  }
  await part(async () => {
    const own = await read('self', past);
    if (own) {
      const self = own.organizer?.self === true;
      note('self', self, `organizer.self ${self}`);
    }
  });

  await part(async () => {
    await account.step('It adds a weekly event, three weeks long, and looks how it is listed.');
    const weekly = await account.create('the weekly event', {
      ...at('2027-11-01'),
      recurrenceData: ['RRULE:FREQ=WEEKLY;COUNT=3'],
    });
    if (!weekly.id) return void unseen('series', errorWords(weekly.reply));
    const range = { startTime: '2027-10-31T00:00:00Z', endTime: '2027-11-30T00:00:00Z' };
    const list = await account.list(range);
    if ('failed' in list) return void unseen('series', list.failed);
    const title = account.title('the weekly event');
    const listed = list.events.filter(
      (one) => one.summary === title || one.recurringEventId === weekly.id,
    );
    if (listed.length === 0) return void unseen('series', 'the event was not listed');
    const named = listed.filter((one) => one.recurringEventId !== undefined).length;
    const dates = new Set(listed.map((one) => moment(one.start?.dateTime).utc)).size;
    const single = listed.length === 3 && dates === 3;
    note('series', single, `${listed.length} entries, ${named} name their series`);
  });

  await part(async () => {
    const typed = (
      await account.ask(
        '\nTo see whether guests come back: type up to 20 addresses of your own, with commas ' +
          'between, or nothing to skip. They get no mail, but may see the made-up event in their ' +
          'calendar: ',
      )
    )
      .split(',')
      .map((one) => one.trim())
      .filter(Boolean);
    if (typed.length > 20 || !typed.every((one) => ADDRESS.test(one))) {
      return account.say('That is not a list of at most 20 addresses, so this step is left out.');
    }
    if (typed.length === 0) return;
    await account.step(
      `It adds an event with these guests and moves it, without mail: ${typed.join(', ')}`,
    );
    const attendees = typed.map((email) => ({ email }));
    const made = await account.create('an event with your guests', {
      ...at('2027-11-02'),
      attendees,
    });
    const found = await read('typed', made);
    if (found) {
      const back = new Set(
        (found.attendees ?? []).map((one: any) => String(one?.email).toLowerCase()),
      );
      const count = typed.filter((one) => back.has(one.toLowerCase())).length;
      note('typed', count === typed.length, `typed ${typed.length}, came back ${count}`);
    }
    if (!made.id) return void unseen('quiet', errorWords(made.reply));
    const moved = await move('move an event with your guests', made.id, '2027-11-02');
    account.later.push(async () => {
      const got = await account.ask(
        `Did any of these guests get a mail: ${typed.join(', ')}? Do not count an invitation ` +
          'from the step that sends one mail. Type yes or no: ',
      );
      // An invitation that the mail step sends to the same address is not this one.
      if (got === 'yes') note('quiet', false, 'mail arrived: yes');
      else if (got === 'no' && moved.output) note('quiet', true, 'mail arrived: no');
      else if (got === 'no') unseen('quiet', `the move: ${errorWords(moved)}`);
    });
  });

  await part(async () => {
    await account.step(
      `It adds an event with ${CROWD} made-up guests at example.com. No mail is sent.`,
    );
    const attendees = Array.from({ length: CROWD }, (_, n) => ({
      email: `made-up-guest-${n}@example.com`,
    }));
    const long = await account.create(`an event with ${CROWD} guests`, {
      ...at('2027-11-03'),
      attendees,
    });
    const whole = await read('long', long);
    if (whole) {
      const guests: any[] = whole.attendees ?? [];
      const sent = new Set(attendees.map((one) => one.email));
      const count = new Set(guests.map((one) => one?.email).filter((email) => sent.has(email)))
        .size;
      const omitted = whole.attendeesOmitted === true;
      const more = guests.some((one) => one?.additionalGuests > 0);
      const all = count === CROWD && !omitted && !more;
      note('long', all, `${count} came back, omitted ${omitted}, more counted ${more}`);
    }
    if (long.id) await move(`move an event with ${CROWD} guests`, long.id, '2027-11-03');
  });

  await part(async () => {
    const address = await account.ask(
      '\nTo see whether Google sends mail: type one address of your own, or nothing to skip: ',
    );
    if (!address) return;
    if (!ADDRESS.test(address)) return account.say('That is not one address; left out.');
    await account.step(
      `Now Google SENDS one mail, an invitation to a made-up event, to ${address}`,
    );
    const sent = await account.create('an event that sends one mail', {
      ...at('2027-11-04'),
      attendees: [{ email: address }],
      notificationLevel: 'ALL',
    });
    if (!sent.id) return void unseen('mail', errorWords(sent.reply));
    account.later.push(async () => {
      const got = await account.ask('Did the mail with the invitation arrive? Type yes or no: ');
      if (got === 'yes' || got === 'no') note('mail', got === 'yes', `arrived: ${got}`);
    });
  });

  await part(async () => {
    await account.step(
      'It adds two events at 01:30 in the night the clocks go back in Los Angeles.',
    );
    const results: string[] = [];
    let apart = true;
    for (const [label, offset] of [
      ['the first 01:30', '-07:00'],
      ['the second 01:30', '-08:00'],
    ]) {
      const startTime = `2027-11-07T01:30:00${offset}`;
      const made = await account.create(label!, {
        startTime,
        endTime: `2027-11-07T01:45:00${offset}`,
        timeZone: ZONE,
      });
      const found = await read('twice', made);
      if (!found) continue;
      const back = moment(found.start?.dateTime);
      apart &&= back.offset && back.utc === moment(startTime).utc;
      results.push(
        `sent ${moment(startTime).utc} got ${back.utc}${back.offset ? '' : ' no offset'}`,
      );
    }
    // One that came back wrong is an answer; one right one alone is not.
    if (results.length === 2 || !apart) note('twice', apart, results.join('; '));
  });

  await part(async () => {
    await account.step('It adds an event whose time has no offset, only a time zone.');
    const plain = await account.create('a time without offset', {
      startTime: '2027-11-10T10:00:00',
      endTime: '2027-11-10T11:00:00',
      timeZone: ZONE,
    });
    const placed = await read('local', plain);
    if (!placed) return;
    const back = moment(placed.start?.dateTime);
    const right = back.offset && back.utc === '2027-11-10T18:00:00.000Z';
    note('local', right, `got ${back.utc}${back.offset ? ' with' : ' without'} offset`);
  });

  await part(async () => {
    await account.step('It adds an all-day event, a working location and a birthday, all made up.');
    const day = (date: string, next: string) => ({
      startTime: `${date}T00:00:00`,
      endTime: `${next}T00:00:00`,
      timeZone: ZONE,
      allDay: true,
    });
    const kinds = [
      ['allDay', 'an all-day event', 'DEFAULT', day('2027-11-15', '2027-11-16')],
      [
        'workingLocation',
        'a working location',
        'WORKING_LOCATION',
        {
          ...day('2027-11-16', '2027-11-17'),
          eventType: 'WORKING_LOCATION',
          workingLocationProperties: { type: 'HOME_OFFICE' },
          availability: undefined,
        },
      ],
      [
        'birthday',
        'a birthday',
        'BIRTHDAY',
        { ...day('2027-11-17', '2027-11-18'), eventType: 'BIRTHDAY' },
      ],
    ] as const;
    const made = [];
    for (const [key, label, type, args] of kinds) {
      made.push({ key, label, type, ...(await account.create(label, args)) });
    }
    const listed = await account.list({
      startTime: '2027-11-14T00:00:00Z',
      endTime: '2027-11-20T00:00:00Z',
    });
    for (const { key, label, type, id, reply } of made) {
      if (!id) unseen(key, errorWords(reply));
      else if ('failed' in listed) unseen(key, listed.failed);
      else {
        const found = listed.events.find((one) => one.id === id);
        const kind = `type ${word(found?.eventType)}`;
        if (!found) unseen(key, `${label} was not listed`);
        else if (found.eventType !== type) unseen(key, `it came back with ${kind}`);
        else if (key === 'allDay' && !found.start?.date) unseen(key, 'it came back with a time');
        else {
          const { availability } = found;
          note(key, availability !== undefined, `availability ${word(availability)}, ${kind}`);
        }
      }
    }
  });

  await part(async () => {
    await account.step('It adds an event that takes no time, moves it and deletes it.');
    /** "good" only if it comes back as sent: still without length. */
    const kept = (key: Question, reply: Reply, time: string) => {
      if (!reply.output) return void unseen(key, errorWords(reply));
      const start = moment(reply.output.start?.dateTime).utc;
      const end = moment(reply.output.end?.dateTime).utc;
      const sent = moment(time).utc;
      note(key, start === sent && end === sent, `accepted, start ${start}, end ${end}`);
    };
    const point = at('2027-11-18', '10:00', '10:00');
    const none = await account.create('an event without length', point);
    kept('noLengthAdd', none.reply, point.startTime);
    if (!none.id) return void unseen('noLengthMove', 'there was no event to move');
    const later = at('2027-11-18', '14:00', '14:00');
    const moved = await account.write('move an event without length', 'update_event', {
      eventId: none.id,
      ...later,
    });
    kept('noLengthMove', moved, later.startTime);
    // By its ID: a list may leave out an event without length.
    await account.delete('delete an event without length', none.id);
  });

  await part(async () => {
    await account.step('It adds an event without guests, moves it, deletes it and reads it again.');
    const gone = await account.create('an event to delete', at('2027-11-19'));
    if (!gone.id) {
      unseen('status', errorWords(gone.reply));
      return void unseen('deleted', errorWords(gone.reply));
    }
    await move('move an event without guests', gone.id, '2027-11-19');
    const reply = await account.delete('delete an event without guests', gone.id);
    if (!reply.output) {
      unseen('status', errorWords(reply));
      return void unseen('deleted', `the delete: ${errorWords(reply)}`);
    }
    const status = reply.output.status;
    note('status', status === 'cancelled', `status ${word(status)}`);
    const after = await account.get(gone.id);
    const told = after.output ? after.output.status === 'cancelled' : toldMissing(after);
    if (told === undefined) return void unseen('deleted', errorWords(after));
    const detail = after.output
      ? `an event with status ${word(after.output.status)}`
      : errorWords(after);
    note('deleted', told, detail);
  });

  await part(async () => {
    await account.step('It reads an event that never was.');
    const missing = await account.get(`abcdef${randomBytes(8).toString('hex')}`);
    if (missing.output) return void note('unknown', false, 'an event came back');
    const told = toldMissing(missing);
    if (told === undefined) return void unseen('unknown', errorWords(missing));
    note('unknown', told, errorWords(missing));
  });

  // The list without a start comes last: what Google makes of it is the least known.
  await account.step('It lists a day that has nothing, and lists without a start time.');
  await part(async () => {
    const empty = await account.list({
      startTime: '1990-01-01T00:00:00Z',
      endTime: '1990-01-02T00:00:00Z',
    });
    if ('failed' in empty) return void unseen('empty', empty.failed);
    if (empty.events.length > 0) return void unseen('empty', 'the list was not empty');
    const output = empty.first.output!;
    const named = typeof output.timeZone === 'string';
    note('empty', named, `timeZone ${named}, events field ${output.events !== undefined}`);
  });
  await part(async () => {
    const open = await account.list({ endTime: '2100-01-01T00:00:00Z' });
    if ('failed' in open) return void unseen('noStart', open.failed);
    const old = open.events.some(isPast);
    const later = open.events.some((one) => account.isOwn(one) && !isPast(one));
    // A list that shows nothing at all does not show that it is the past that is left out.
    if (!old && !later) return void unseen('noStart', 'nothing of the check was listed');
    note('noStart', !old, `2020 event listed ${old}, later events listed ${later}`);
  });
}

/** What all replies together show. */
function overall(account: Account, answers: Answers): void {
  const { replies, forms } = account;
  const results = replies.filter(
    (reply) => reply.http === 200 && reply.code === undefined && !reply.isError,
  );
  const count = (of: (reply: Reply) => boolean) => results.filter(of).length;
  const untyped = count((reply) => reply.resultType === undefined);
  const blocks = [...new Set(results.map((reply) => reply.blocks))].join(' or ');
  const several = count((reply) => reply.events > 1);
  const listable = (events: unknown) =>
    events === undefined ||
    (Array.isArray(events) && events.every((one) => typeof one?.id === 'string'));
  const odd = count(
    (reply) => !reply.form && (!reply.output || !listable(reply.output.events) || reply.blocks > 1),
  );
  if (results.length > 0) {
    answers.set('shape', [
      untyped || several || odd ? 'different' : 'good',
      `${results.length} results: without resultType ${untyped}, as object ` +
        `${count((reply) => reply.structured)}, content blocks ${blocks}, as event stream ` +
        `${count((reply) => reply.stream)}, with several messages ${several}`,
    ]);
  }
  const events = results
    .flatMap((reply) => reply.output?.events ?? (reply.output?.id ? [reply.output] : []))
    .filter((event) => typeof event?.id === 'string' && account.isOwn(event));
  if (events.length > 0) {
    const without = events.filter((event) => !parseRfc3339(String(event.updated))).length;
    answers.set('updated', [without ? 'different' : 'good', `missing on ${without}`]);
    const types = [...new Set(events.map((event) => word(event.eventType)))].sort();
    const known = /^(DEFAULT|WORKING_LOCATION|BIRTHDAY|none)$/;
    const spelled = types.every((type) => known.test(type));
    if (types.some((type) => type !== 'none')) {
      answers.set('types', [spelled ? 'good' : 'different', types.join(', ')]);
    }
  }
  const solo = [...forms].filter(
    ([what]) => !/ with (your|\d+) guests|sends one mail|saying no/.test(what),
  );
  if (solo.length > 0) {
    const asked = solo.some(([, answer]) => answer.startsWith('form'));
    // "good" needs an add, a move and a delete that succeeded, and none that failed.
    const whole =
      solo.every(([, answer]) => answer === 'no form') &&
      ['add ', 'move ', 'delete '].every((verb) => solo.some(([what]) => what.startsWith(verb)));
    const all = [...forms].map(([what, answer]) => `\n      ${what}: ${answer}`).join('');
    const verdict = asked ? 'different' : whole ? 'good' : 'not found out';
    answers.set('forms', [verdict, `by call:${all}`]);
  }
}

export function writeReport(file: string, account: Account, answers: Answers): string {
  try {
    overall(account, answers);
  } catch {
    // What could not be worked out stays "not found out".
  }
  const lines = Object.entries(QUESTIONS).map(([key, question]) => {
    const [verdict, detail] = answers.get(key as Question) ?? ['not found out', ''];
    return `- ${verdict}: ${question}${detail ? ` (${detail})` : ''}`;
  });
  const text = `Inky calendar check\n${lines.join('\n')}\n`;
  writeFileSync(file, text);
  return text;
}
