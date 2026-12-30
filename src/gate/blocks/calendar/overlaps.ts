// The events that already take the time a change asks for, and what is said of them.

import { shortened } from '../../message.ts';
import { cut, inTurns } from './bounds.ts';
import { earlierFirst, interval, isBusy, text, writtenTime } from './event.ts';
import { isFromMail } from './operations.ts';
import { MAX_OVERLAPS, span } from './question.ts';
import { readAround, type Source } from './read.ts';

/** Of the title of an overlapping event, in a question, a note or a result. */
const MAX_OVERLAP_TITLE = 200;

type Found = {
  id: string;
  title: string;
  /** Set if the title is not for the assistant. The user's question and notes still name it. */
  fromMail?: true;
  start?: string;
  end?: string;
};

/** `ids` holds every overlap, for R3.4. Only the first few are formatted, to be listed. */
export type Overlaps = { ids: string[]; listed: Found[] };

export const NO_OVERLAPS: Overlaps = { ids: [], listed: [] };

/** The busy events that share time with `times`, earliest first. */
export async function findOverlaps(
  source: Source,
  times: { from: number; to: number },
  timeZone: string,
  except?: string,
): Promise<Overlaps> {
  const events = await readAround(source, times);
  const busy = events.filter((event) => event.id !== except && isBusy(event));
  const timed = await inTurns(source.operation, busy, (event) => ({
    event,
    at: interval(event, timeZone),
  }));
  const overlapping = timed
    .filter(({ at }) => at.to > at.from && at.from < times.to && at.to > times.from)
    .sort((a, b) => earlierFirst(a.at.from, b.at.from));
  return {
    ids: overlapping.map(({ event }) => event.id),
    // Writing a time in a zone is slow, and others decide how many events there are.
    listed: overlapping.slice(0, MAX_OVERLAPS).map(({ event, at }) => {
      const start = at.unreadable ? undefined : writtenTime(at.from, timeZone);
      const end = at.unreadable ? undefined : writtenTime(at.to, timeZone);
      return {
        id: event.id,
        title: cut(text(event.summary), MAX_OVERLAP_TITLE),
        ...(isFromMail(event.description) ? { fromMail: true as const } : {}),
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
