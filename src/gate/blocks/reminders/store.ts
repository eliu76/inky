// `reminders.json` (R56.1, R56.4). It is one whole file, replaced at each save. What is kept in
// memory is only ever what the file holds, and every caller gets its own copy of it. A file that
// cannot be understood is left as it is. Its texts are outside text, so no error holds any of it.

import { z } from 'zod';
import { isDate } from '../../../time.ts';
import type { Clock } from '../../../types.ts';
import { readSaved, Unusable, writeSaved } from '../../saved.ts';
import type { Saved } from './types.ts';

/** A larger file is damaged. */
const MAX_BYTES = 4 * 1024 * 1024;
/** What `grows` may bring it to, so that there is always room to mark what was sent. */
const MAX_GROWN_BYTES = MAX_BYTES / 2;
const ENDED_KEPT_MS = 7 * 24 * 60 * 60_000;
const CHANGE_KEPT_MS = 24 * 60 * 60_000;

// Bounded so that each can be shown as a time.
const instant = z.int().min(0).max(8.64e15);
const date = z.string().refine(isDate);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const schedule = z.discriminatedUnion('every', [
  z.strictObject({ every: z.literal('once'), date, time, shiftMs: instant.optional() }),
  z.strictObject({ every: z.literal('day'), time }),
  z.strictObject({
    every: z.literal('week'),
    days: z.array(z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'])).min(1),
    time,
  }),
  z.strictObject({ every: z.literal('month'), day: z.int().min(1).max(31), time }),
]);
const content = { text: z.string(), schedule };
const file: z.ZodType<Saved> = z.strictObject({
  version: z.literal(1),
  reminders: z.array(
    z.strictObject({
      ...content,
      id: z.string(),
      since: instant,
      used: z.array(date).optional(),
      open: z
        .strictObject({
          at: instant,
          actionId: z.string(),
          sending: z.boolean(),
          unsure: z.boolean(),
        })
        .optional(),
      lastMissed: instant.optional(),
      ended: z
        .strictObject({ at: instant, how: z.enum(['sent', 'unsure', 'missed', 'deleted']) })
        .optional(),
    }),
  ),
  changes: z.array(
    z.strictObject({
      actionId: z.string(),
      at: instant,
      reminderId: z.string(),
      before: z.strictObject(content).optional(),
      after: z.strictObject(content).optional(),
      undone: z.literal(true).optional(),
    }),
  ),
  untold: z.int().min(0),
  notes: z.array(z.strictObject({ id: z.string(), text: z.string() })),
});

const none = (): Saved => ({ version: 1, reminders: [], changes: [], untold: 0, notes: [] });

/** Without what is too old to be kept. */
const current = (saved: Saved, now: number): Saved => ({
  ...saved,
  reminders: saved.reminders.filter(({ ended }) => !ended || now - ended.at < ENDED_KEPT_MS),
  changes: saved.changes.filter(({ at }) => now - at < CHANGE_KEPT_MS),
});

function parsed(bytes: Buffer): Saved {
  try {
    return file.parse(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw new Unusable();
  }
}

/** Every method is synchronous. */
export class ReminderStore {
  #path: string | undefined;
  #clock: Clock;
  /** As last read or written. No bytes if there was no file. */
  #known: { bytes?: Buffer; saved: Saved } = { saved: none() };
  #damaged = false;

  /** Without a path there is nothing saved, and nothing can be. */
  constructor(path: string | undefined, clock: Clock) {
    this.#path = path;
    this.#clock = clock;
    try {
      this.read();
    } catch {
      // Said by whoever needs it.
    }
  }

  /** Throws if the file is damaged or cannot be read. What has become too old is erased. */
  read(): Saved {
    const saved = this.#load();
    const kept = current(saved, this.#clock.now().getTime());
    if (
      kept.reminders.length < saved.reminders.length ||
      kept.changes.length < saved.changes.length
    ) {
      try {
        this.update(() => {});
      } catch {
        // Erased at a later read or save.
      }
    }
    return structuredClone(this.#known.saved);
  }

  /**
   * Edits a copy and saves it whole. Throws if it was not saved. `grows` is for what adds to the
   * file, which is refused earlier.
   */
  update<T>(edit: (saved: Saved) => T, grows = false): T {
    if (this.#path === undefined) throw new Error('there is nowhere to save reminders');
    const saved = structuredClone(this.#load());
    const result = edit(saved);
    const bytes = Buffer.from(`${JSON.stringify(current(saved, this.#clock.now().getTime()))}\n`);
    if (bytes.length > (grows ? MAX_GROWN_BYTES : MAX_BYTES)) {
      throw new Error('the reminders file is full');
    }
    // Checked as when read, so that none is written that would then count as damaged.
    const next = parsed(bytes);
    try {
      writeSaved(this.#path, bytes);
    } catch (error) {
      // The file may have been replaced all the same.
      try {
        this.#load();
      } catch {
        // As the next read will say.
      }
      throw error;
    }
    this.#known = { bytes, saved: next };
    return result;
  }

  /** From memory alone. */
  last(): Saved | 'damaged' {
    return this.#damaged ? 'damaged' : structuredClone(this.#known.saved);
  }

  /** The file as it is now. Bytes, not times or sizes, tell that it is unchanged. */
  #load(): Saved {
    if (this.#path === undefined) return this.#known.saved;
    try {
      const bytes = readSaved(this.#path, MAX_BYTES);
      if (!bytes) this.#known = { saved: none() };
      else if (!this.#known.bytes?.equals(bytes)) this.#known = { bytes, saved: parsed(bytes) };
    } catch (error) {
      if (error instanceof Unusable) this.#damaged = true;
      throw error;
    }
    this.#damaged = false;
    return this.#known.saved;
  }
}
