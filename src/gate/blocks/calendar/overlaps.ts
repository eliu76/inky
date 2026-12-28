// The events that already take the time a change asks for, and what is said of them.

import { shortened } from '../../message.ts';
import { cut, inTurns } from './bounds.ts';
import { interval, isBusy, writtenTime } from './event.ts';
import { span } from './question.ts';
import { readAll, type Source } from './read.ts';

const MAX_LISTED = 5;
const DAY_MS = 86_400_000;
/** The last instant that RFC 3339 can write. */
const LAST_MS = Date.UTC(9999, 11, 31, 23, 59, 59);

/** Of the title of an overlapping event, in a question, a note or a result. */
const MAX_OVERLAP_TITLE = 200;

type Found = { id: string; title: string; start?: string; end?: string };

/** `ids` holds every overlap, for R3.4. Only the first few are formatted, to be listed. */
export type Overlaps = { ids: string[]; listed: Found[] };

export const NO_OVERLAPS: Overlaps = { ids: [], listed: [] };

/** For a question. */
export const about = ({ ids, listed }: Overlaps) => ({
  overlaps: listed,
  overlapCount: ids.length,
});

/** The busy events that share time with `times`, earliest first. */
export async function findOverlaps(
  source: Source,
  times: { from: number; to: number },
  timeZone: string,
  except?: string,
): Promise<Overlaps> {
  // Two days more on each side: the calendar may place an all-day event by another time zone.
  const events = await readAll(
    source,
    new Date(times.from - 2 * DAY_MS).toISOString(),
    new Date(Math.min(times.to + 2 * DAY_MS, LAST_MS)).toISOString(),
  );
  const busy = events.filter((event) => event.id !== except && isBusy(event));
  const timed = await inTurns(source.operation, busy, (event) => ({
    event,
    at: interval(event, timeZone),
  }));
  const overlapping = timed
    .filter(({ at }) => at.to > at.from && at.from < times.to && at.to > times.from)
    .sort((a, b) => (a.at.from < b.at.from ? -1 : a.at.from > b.at.from ? 1 : 0));
  return {
    ids: overlapping.map(({ event }) => event.id),
    // Writing a time in a zone is slow, and others decide how many events there are.
    listed: overlapping.slice(0, MAX_LISTED).map(({ event, at }) => {
      const start = at.unreadable ? undefined : writtenTime(at.from, timeZone);
      const end = at.unreadable ? undefined : writtenTime(at.to, timeZone);
      return {
        id: event.id,
        title: typeof event.summary === 'string' ? cut(event.summary, MAX_OVERLAP_TITLE) : '',
        ...(start && end ? { start, end } : {}),
      };
    }),
  };
}

/** For a note. Titles are outside text, so they are only in a note for the user's own chat. */
export function overlapNote({ ids, listed }: Overlaps, timeZone: string, titles: boolean): string {
  if (ids.length === 0) return '';
  const each = listed.map((other) => {
    const time = span(other.start, other.end, timeZone);
    return titles ? `${shortened(other.title)}, ${time}` : time;
  });
  const more = ids.length - each.length;
  if (more > 0) each.push(`and ${more} more`);
  return `This overlaps: ${each.join('; ')}.`;
}
