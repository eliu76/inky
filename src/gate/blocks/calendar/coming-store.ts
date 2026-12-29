// `event-reminders.json` (R66, R68.3): which events have had a reminder, and how many messages went
// today. It holds no title or place, and of an event only a SHA-256 and the start. A file that
// cannot be trusted is replaced by a day that is used up. So is one dated ahead, which is put aside:
// what it marks as used counts again from the next day, and its count on its own date.

import { z } from 'zod';
import { addDays, isDate } from '../../../time.ts';
import { readSaved, Unusable, writeSaved } from '../../saved.ts';

export const MAX_MESSAGES = 5;
const MAX_BYTES = 512 * 1024;
const KEPT_DAYS = 2;
const UNUSABLE =
  'The record of event reminders is damaged, cannot be read or is dated ahead, so no event reminder is sent today.';

const date = z.string().refine(isDate);
const used = {
  day: date,
  count: z.int().min(0).max(MAX_MESSAGES),
  unreadSaid: z.boolean(),
  sent: z.array(
    z.strictObject({ event: z.string().regex(/^[0-9a-f]{64}$/), start: z.int(), on: date }),
  ),
};
const file = z.strictObject({
  version: z.literal(1),
  ...used,
  aside: z.array(z.strictObject(used)).optional(),
});
export type Saved = z.infer<typeof file>;

const fresh = (day: string, count = 0): Saved => ({
  version: 1,
  day,
  count,
  unreadSaid: false,
  sent: [],
});

/** The record as of a later day, `day`. */
function newDay({ aside = [], ...saved }: Saved, day: string): Saved {
  const own = aside.filter((one) => one.day === day);
  const ahead = aside.filter((one) => one.day > day).map((one) => ({ ...one, sent: [] }));
  return {
    ...saved,
    day,
    count: Math.max(0, ...own.map(({ count }) => count)),
    unreadSaid: own.some(({ unreadSaid }) => unreadSaid),
    sent: [...saved.sent, ...aside.flatMap(({ sent }) => sent)],
    ...(ahead.length > 0 && { aside: ahead }),
  };
}

/** Every method is synchronous and none throws. */
export class ComingStore {
  #path: string | undefined;
  #say: (line: string) => void;
  #told = false;

  /** Without a path nothing can be saved, so nothing is to be sent. */
  constructor(path: string | undefined, say: (line: string) => void) {
    this.#path = path;
    this.#say = say;
  }

  /**
   * As of `today`, or nothing if it cannot be used now. The day saved is never turned back, so that
   * another time zone or a clock set back brings no new count.
   */
  read(today: string): Saved | undefined {
    if (this.#path === undefined) return undefined;
    let aside: Saved['aside'];
    try {
      const bytes = readSaved(this.#path, MAX_BYTES);
      const saved = bytes ? parsed(bytes) : fresh(today);
      if (saved.day > addDays(today, 1)) {
        const { day, count, unreadSaid, sent } = saved;
        aside = [...(saved.aside ?? []), { day, count, unreadSaid, sent }];
        throw new Unusable();
      }
      this.#told = false;
      const next = today > saved.day ? newDay(saved, today) : saved;
      const oldest = addDays(next.day, -KEPT_DAYS);
      const sent = next.sent.filter(({ on }) => on >= oldest);
      const erases = sent.length < next.sent.length;
      next.sent = sent;
      // If that fails, they are erased, and taken back from aside, at a later read.
      if (erases || (saved.aside && next !== saved)) this.#write(next);
      return next;
    } catch (error) {
      if (!(error instanceof Unusable)) return undefined;
      if (!this.#told) this.#say(UNUSABLE);
      this.#told = true;
      const usedUp = { ...fresh(today, MAX_MESSAGES), ...(aside && { aside }) };
      return this.#write(usedUp) ? usedUp : undefined;
    }
  }

  /** False, and nothing is to be sent, if `edit` says no or the edit cannot be saved. */
  update(today: string, edit: (saved: Saved) => boolean): boolean {
    const saved = this.read(today);
    return saved !== undefined && edit(saved) && this.#write(saved);
  }

  #write(saved: Saved): boolean {
    try {
      const bytes = Buffer.from(`${JSON.stringify(saved)}\n`);
      // Checked as when read, so that none is written that would then count as damaged.
      if (bytes.length > MAX_BYTES) return false;
      parsed(bytes);
      writeSaved(this.#path!, bytes);
      return true;
    } catch {
      return false;
    }
  }
}

function parsed(bytes: Buffer): Saved {
  try {
    return file.parse(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw new Unusable();
  }
}
