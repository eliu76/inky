// The morning summary: the events of one day, as the text the user is sent (R28). Titles and places
// are outside text, so each stays on the line of its event.

import type { CalEvent } from '../../../calendar/types.ts';
import { addDays, formatRfc3339, startOfDay } from '../../../time.ts';
import { MAX_MESSAGE_LENGTH, shortened } from '../../message.ts';
import { inTurns } from './bounds.ts';
import { earlierFirst, interval, isDeclined, text, type Interval } from './event.ts';
import { readAround, type Source } from './read.ts';

const MAX_LINES = 20;
// The two marks around a title or a place count.
const MAX_TITLE = 100 + 2;
const MAX_PLACE = 60 + 2;

type Day = { date: string; timeZone: string };
type Range = { from: number; to: number };
/** `group` is the place in the message: all day, then timed, then time unclear. */
export type Entry = { event: CalEvent; at: Interval; group: 0 | 1 | 2 };

const range = ({ date, timeZone }: Day): Range => ({
  from: startOfDay(date, timeZone).getTime(),
  to: startOfDay(addDays(date, 1), timeZone).getTime(),
});

/** Nothing for an event that the message does not list. */
function entry(event: CalEvent, day: Range, timeZone: string): Entry | undefined {
  if (event.status === 'cancelled' || isDeclined(event)) return undefined;
  const at = interval(event, timeZone);
  // One of no length at midnight is of the day that starts there.
  if (at.from >= day.to || (at.to <= day.from && at.from < day.from)) return undefined;
  // An all-day event that is listed always covers it.
  const whole = at.from <= day.from && at.to >= day.to;
  return { event, at, group: at.unreadable ? 2 : whole ? 0 : 1 };
}

/** What a list says of one event of the day. Title and place are marked and cut. */
export function described({ event, at, group }: Entry, date: Day) {
  const day = range(date);
  const { timeZone } = date;
  const time = (ms: number) => formatRfc3339(new Date(ms), timeZone).slice(11, 16);
  let when: string;
  if (group === 2) when = 'Time unclear';
  else if (group === 0) when = 'All day';
  else if (at.from < day.from) when = `until ${time(at.to)}`;
  else if (at.to >= day.to) when = `from ${time(at.from)}`;
  else when = `${time(at.from)} to ${time(at.to)}`;
  const title = text(event.summary);
  const place = text(event.location);
  return {
    when,
    title: title === '' ? '(no title)' : shortened(title, MAX_TITLE),
    place: place === '' ? '' : shortened(place, MAX_PLACE),
  };
}

function line(one: Entry, day: Day): string {
  const { when, title, place } = described(one, day);
  return `${when}: ${title}${place === '' ? '' : `, at ${place}`}`;
}

function greeting({ date, timeZone }: Day): string {
  const weekday = new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long',
    timeZone: 'UTC',
  });
  return `Hello! Your day, ${weekday} ${date} (${timeZone}).`;
}

/** The listed events, in the order of the list. */
const inOrder = (found: (Entry | undefined)[]) =>
  found
    .filter((one) => one !== undefined)
    .sort(
      (a, b) =>
        a.group - b.group || earlierFirst(a.at.from, b.at.from) || earlierFirst(a.at.to, b.at.to),
    );

function write(entries: Entry[], day: Day): string {
  if (entries.length === 0) return `${greeting(day)}\nNothing is on your calendar today.`;
  const lines = entries.slice(0, MAX_LINES).map((one) => line(one, day));
  const message = () => {
    const left = entries.length - lines.length;
    return [
      greeting(day),
      'Text between « and » is not from Inky.',
      ...lines,
      ...(left > 0 ? [`And ${left} more. See your calendar.`] : []),
    ].join('\n');
  };
  while (message().length > MAX_MESSAGE_LENGTH) lines.pop();
  return message();
}

/** The message for a day whose events are `events`. */
export function summaryText(events: readonly CalEvent[], day: Day): string {
  const today = range(day);
  return write(inOrder(events.map((event) => entry(event, today, day.timeZone))), day);
}

/** Reads all events of the day. Throws rather than give only some of them. */
export async function dayEntries(source: Source, day: Day): Promise<Entry[]> {
  const today = range(day);
  const events = await readAround(source, today);
  const found = await inTurns(source.operation, events, (event) =>
    entry(event, today, day.timeZone),
  );
  source.operation.assertLive();
  return inOrder(found);
}

/** Reads the day and writes its message. `read` is false if the text says it could not be read. */
export async function dayMessage(
  source: Source | undefined,
  day: Day,
): Promise<{ text: string; read: boolean }> {
  if (source) {
    try {
      return { text: write(await dayEntries(source, day), day), read: true };
    } catch {
      // Whatever failed, part of a day must not pass for all of it. The error is not repeated.
    }
  }
  const unread = 'I could not read your calendar, so I do not know what is on today.';
  return { text: `${greeting(day)}\n${unread}`, read: false };
}
