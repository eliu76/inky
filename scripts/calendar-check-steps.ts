// The questions of the check, as steps the user says yes to, and the report. The report holds fixed
// words, numbers and made-up times only: it is pasted to someone else.

import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { parseRfc3339 } from '../src/time.ts';
import type { Account } from './calendar-check.ts';
import { errorWords, word, type Reply } from './calendar-check-wire.ts';

const QUESTIONS = {
  series: 'A weekly event is listed as single dates, not as one series',
  typed: 'All typed guests come back',
  quiet: 'No mail is sent when none is asked for',
  mail: 'Mail is sent when it is asked for',
  long: 'A list of 250 guests comes back whole',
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

export type Verdict = 'good' | 'different';
export type Answers = Map<keyof typeof QUESTIONS, [Verdict, string]>;

const ZONE = 'America/Los_Angeles';
const ADDRESS = /^[\w.+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** A time of a reply, in UTC, with whether it came with an offset. */
function moment(value: unknown): { utc: string; offset: boolean } {
  const text = typeof value === 'string' ? value : '';
  const offset = /(Z|[+-]\d\d:\d\d)$/.test(text);
  const instant = parseRfc3339(offset ? text : `${text}Z`);
  return { utc: instant ? instant.toISOString() : 'none', offset };
}

export async function steps(account: Account, answers: Answers): Promise<void> {
  const note = (key: keyof typeof QUESTIONS, good: boolean, detail: string) =>
    answers.set(key, [good ? 'good' : 'different', detail]);
  const at = (day: string, from = '10:00', to = '11:00') => ({
    startTime: `${day}T${from}:00-08:00`,
    endTime: `${day}T${to}:00-08:00`,
    timeZone: ZONE,
  });
  const read = async (id: string | undefined) => (id ? (await account.get(id)).output : undefined);
  const move = (what: string, eventId: string, day: string) =>
    account.write(what, 'update_event', { eventId, ...at(day, '12:00', '13:00') });

  await account.step('The program adds one made-up event in the year 2020 and lists it again.');
  const past = await account.create('a past event', at('2020-01-15'));
  const { events } = await account.everything();
  if (!past.id || !events.some((one) => one.id === past.id)) {
    // Without this, an empty list would not show that the account is empty.
    account.say(`The new event was not listed (${errorWords(past.reply)}), so the check stops.`);
    return;
  }
  const own = await read(past.id);
  if (own)
    note('self', own.organizer?.self === true, `organizer.self ${own.organizer?.self === true}`);

  await account.step('It adds a weekly event, three weeks long, and looks how it is listed.');
  const weekly = await account.create('the weekly event', {
    ...at('2027-11-01'),
    recurrenceData: ['RRULE:FREQ=WEEKLY;COUNT=3'],
  });
  if (weekly.id) {
    const range = { startTime: '2027-10-31T00:00:00Z', endTime: '2027-11-30T00:00:00Z' };
    const title = account.title('the weekly event');
    const listed = (await account.list(range)).events.filter(
      (one) => one.summary === title || one.recurringEventId === weekly.id,
    );
    const named = listed.filter((one) => one.recurringEventId !== undefined).length;
    note('series', listed.length === 3, `${listed.length} entries, ${named} name their series`);
  }

  const typed = (
    await account.ask(
      '\nTo see whether guests come back: type up to 20 addresses of your own, with commas between, ' +
        'or nothing to skip. They get no mail, but may see the made-up event in their calendar: ',
    )
  )
    .split(',')
    .map((one) => one.trim())
    .filter(Boolean);
  if (typed.length > 20 || !typed.every((one) => ADDRESS.test(one))) {
    account.say('That is not a list of at most 20 addresses, so this step is left out.');
  } else if (typed.length > 0) {
    await account.step(
      `It adds an event with these guests and moves it, without mail: ${typed.join(', ')}`,
    );
    const attendees = typed.map((email) => ({ email }));
    const made = await account.create('an event with your guests', {
      ...at('2027-11-02'),
      attendees,
    });
    const found = await read(made.id);
    if (found) {
      const back = new Set(
        (found.attendees ?? []).map((one: any) => String(one?.email).toLowerCase()),
      );
      const count = typed.filter((one) => back.has(one.toLowerCase())).length;
      note('typed', count === typed.length, `typed ${typed.length}, came back ${count}`);
    }
    if (made.id) {
      await move('move an event with your guests', made.id, '2027-11-02');
      const got = await account.ask('Did any of these guests get a mail? Type yes or no: ');
      if (got === 'yes' || got === 'no') note('quiet', got === 'no', `mail arrived: ${got}`);
    }
  }

  await account.step('It adds an event with 250 made-up guests at example.com. No mail is sent.');
  const crowd = Array.from({ length: 250 }, (_, n) => ({
    email: `made-up-guest-${n}@example.com`,
  }));
  const long = await account.create('an event with 250 guests', {
    ...at('2027-11-03'),
    attendees: crowd,
  });
  const whole = await read(long.id);
  if (whole) {
    const guests: any[] = whole.attendees ?? [];
    const count = guests.filter((one) => String(one?.email).startsWith('made-up-guest-')).length;
    const omitted = whole.attendeesOmitted === true;
    const more = guests.some((one) => one?.additionalGuests > 0);
    note('long', count === 250, `${count} came back, omitted ${omitted}, more counted ${more}`);
  }
  if (long.id) await move('move an event with 250 guests', long.id, '2027-11-03');

  const address = await account.ask(
    '\nTo see whether Google sends mail: type one address of your own, or nothing to skip: ',
  );
  if (address && !ADDRESS.test(address)) account.say('That is not one address; left out.');
  else if (address) {
    await account.step(
      `Now Google SENDS one mail, an invitation to a made-up event, to ${address}`,
    );
    const sent = await account.create('an event that sends one mail', {
      ...at('2027-11-04'),
      attendees: [{ email: address }],
      notificationLevel: 'ALL',
    });
    if (sent.id) {
      const got = await account.ask('Look in that mailbox. Did the mail arrive? Type yes or no: ');
      if (got === 'yes' || got === 'no') note('mail', got === 'yes', `arrived: ${got}`);
    }
  }

  await account.step('It adds two events at 01:30 in the night the clocks go back in Los Angeles.');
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
    const found = await read(made.id);
    if (!found) continue;
    const back = moment(found.start?.dateTime);
    apart &&= back.offset && back.utc === moment(startTime).utc;
    results.push(`sent ${moment(startTime).utc} got ${back.utc}${back.offset ? '' : ' no offset'}`);
  }
  if (results.length === 2) note('twice', apart, results.join('; '));

  await account.step('It adds an event whose time has no offset, only a time zone.');
  const plain = await account.create('a time without offset', {
    startTime: '2027-11-10T10:00:00',
    endTime: '2027-11-10T11:00:00',
    timeZone: ZONE,
  });
  const placed = await read(plain.id);
  if (placed) {
    const back = moment(placed.start?.dateTime);
    const right = back.offset && back.utc === '2027-11-10T18:00:00.000Z';
    note('local', right, `got ${back.utc}${back.offset ? ' with' : ' without'} offset`);
  }

  await account.step('It adds an all-day event, a working location and a birthday, all made up.');
  const day = (date: string, next: string) => ({
    startTime: `${date}T00:00:00`,
    endTime: `${next}T00:00:00`,
    timeZone: ZONE,
    allDay: true,
  });
  const kinds = [
    ['allDay', 'an all-day event', day('2027-11-15', '2027-11-16')],
    [
      'workingLocation',
      'a working location',
      {
        ...day('2027-11-16', '2027-11-17'),
        eventType: 'WORKING_LOCATION',
        workingLocationProperties: { type: 'HOME_OFFICE' },
        availability: undefined,
      },
    ],
    ['birthday', 'a birthday', { ...day('2027-11-17', '2027-11-18'), eventType: 'BIRTHDAY' }],
  ] as const;
  const made = [];
  for (const [key, label, args] of kinds) {
    made.push([key, label, (await account.create(label, args)).id] as const);
  }
  const now = (await account.everything()).events;
  for (const [key, label, id] of made) {
    const found = now.find((one) => one.summary === account.title(label) || one.id === id);
    if (!found) continue;
    const availability = found.availability;
    note(
      key,
      availability !== undefined,
      `availability ${word(availability)}, type ${word(found.eventType)}`,
    );
  }

  await account.step('It adds an event that takes no time, moves it and deletes it.');
  const point = at('2027-11-18', '10:00', '10:00');
  const none = await account.create('an event without length', point);
  const lengths = (reply: Reply) =>
    reply.output
      ? `accepted, start ${moment(reply.output.start?.dateTime).utc}, ` +
        `end ${moment(reply.output.end?.dateTime).utc}`
      : errorWords(reply);
  if (!none.reply.form && !none.reply.refused) {
    note('noLengthAdd', none.reply.output !== undefined, lengths(none.reply));
  }
  if (none.id) {
    const moved = await account.write('move an event without length', 'update_event', {
      eventId: none.id,
      ...at('2027-11-18', '14:00', '14:00'),
    });
    if (!moved.form && !moved.refused) {
      note('noLengthMove', moved.output !== undefined, lengths(moved));
    }
    // By its ID: a list may leave out an event without length.
    await account.write('delete an event without length', 'delete_event', { eventId: none.id });
  }

  await account.step('It lists without a start time, and lists a day that has nothing.');
  const open = await account.list({ endTime: '2100-01-01T00:00:00Z' });
  const old = open.events.some((one) => one.id === past.id);
  const later = open.events.some((one) => one.summary === account.title('the weekly event'));
  note('noStart', !old, `2020 event listed ${old}, 2027 event listed ${later}`);
  const empty = await account.list({
    startTime: '1990-01-01T00:00:00Z',
    endTime: '1990-01-02T00:00:00Z',
  });
  const output = empty.first.output!;
  const named = typeof output.timeZone === 'string';
  note('empty', named, `timeZone ${named}, events field ${output.events !== undefined}`);

  await account.step('It adds an event without guests, moves it, deletes it and reads it again.');
  const gone = await account.create('an event to delete', at('2027-11-19'));
  if (gone.id) {
    await move('move an event without guests', gone.id, '2027-11-19');
    const reply = await account.write('delete an event without guests', 'delete_event', {
      eventId: gone.id,
    });
    if (reply.output) {
      const status = reply.output.status;
      note('status', status === 'cancelled', `status ${word(status)}`);
      const after = await account.get(gone.id);
      if (after.form || after.refused) return;
      const cancelled = after.output?.status === 'cancelled';
      const failed = !after.output && (after.code !== undefined || after.error !== undefined);
      note(
        'deleted',
        cancelled || failed,
        after.output ? `an event with status ${word(after.output.status)}` : errorWords(after),
      );
    }
  }
  await account.step('It reads an event that never was.');
  const missing = await account.get(`abcdef${randomBytes(8).toString('hex')}`);
  const told = !missing.output && (missing.code !== undefined || missing.error !== undefined);
  if (missing.form || missing.refused) return;
  note('unknown', told, missing.output ? 'an event came back' : errorWords(missing));
}

/** What all replies together show. */
function overall(account: Account, answers: Answers): void {
  const { replies, forms } = account;
  if (replies.length === 0) return;
  const results = replies.filter((reply) => reply.http === 200 && reply.code === undefined);
  const count = (of: (reply: Reply) => boolean) => results.filter(of).length;
  const untyped = count((reply) => reply.resultType === undefined);
  const blocks = [...new Set(results.map((reply) => reply.blocks))].join(' or ');
  const several = count((reply) => reply.events > 1);
  answers.set('shape', [
    untyped || several || count((reply) => !reply.form && reply.blocks > 1) ? 'different' : 'good',
    `${results.length} results: without resultType ${untyped}, as object ` +
      `${count((reply) => reply.structured)}, content blocks ${blocks}, as event stream ` +
      `${count((reply) => reply.stream)}, with several messages ${several}`,
  ]);
  const events = results
    .flatMap((reply) => reply.output?.events ?? (reply.output?.id ? [reply.output] : []))
    .filter((event) => account.isOwn(event));
  if (events.length > 0) {
    const without = events.filter((event) => !parseRfc3339(String(event.updated))).length;
    answers.set('updated', [without ? 'different' : 'good', `missing on ${without}`]);
    const types = [...new Set(events.map((event) => word(event.eventType)))].sort();
    const known = /^(DEFAULT|WORKING_LOCATION|BIRTHDAY|none)$/;
    const spelled = types.every((type) => known.test(type));
    answers.set('types', [spelled ? 'good' : 'different', types.join(', ')]);
  }
  const solo = [...forms].filter(
    ([what]) => !/ with (your|250) guests|sends one mail|saying no/.test(what),
  );
  if (solo.length > 0) {
    const asked = solo.some(([, answer]) => answer.startsWith('form'));
    const all = [...forms].map(([what, answer]) => `\n      ${what}: ${answer}`).join('');
    answers.set('forms', [asked ? 'different' : 'good', `by call:${all}`]);
  }
}

export function writeReport(file: string, account: Account, answers: Answers): string {
  overall(account, answers);
  const lines = Object.entries(QUESTIONS).map(([key, question]) => {
    const [verdict, detail] = answers.get(key as keyof typeof QUESTIONS) ?? ['not found out', ''];
    return `- ${verdict}: ${question}${detail ? ` (${detail})` : ''}`;
  });
  const text = `Inky calendar check\n${lines.join('\n')}\n`;
  writeFileSync(file, text);
  return text;
}
