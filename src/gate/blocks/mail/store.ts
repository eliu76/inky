// `mail.json`: all that reading email keeps. What it holds of the mailbox is sealed. The next number
// of a suggestion and the times of the last sends stay plain, so that switching mail off can delete
// the rest without the key, and neither is lost with it.

import { z } from 'zod';
import type { MailService } from '../../../mail/types.ts';
import { readSaved, Unusable, writeSaved } from '../../saved.ts';

/** A larger file is damaged. */
const MAX_BYTES = 4 * 1024 * 1024;
// What strangers can fill without end, so that the file stays below that. A held mail or a
// conversation that is forgotten is only looked at again.
const MAX_SUGGESTIONS = 200;
const MAX_HELD = 5000;
const MAX_THREADS = 1000;

/** Of mails that go to the reader in any 24 hours (R73.4). */
export const DAILY_LIMIT = 20;

const count = z.int().min(0);
const outer = z.strictObject({
  next: z.int().min(1),
  sentAt: z.array(count),
  sealed: z.base64().optional(),
});
const text = z.string().nullable();
/** A finding that passed the checks, with what the tab shows of its mail. */
const suggestion = z.strictObject({
  number: z.int().min(1),
  /** When it was saved. */
  at: count,
  kind: z.enum(['bill', 'appointment', 'booking', 'event', 'deadline']),
  date: text,
  start: text,
  end: text,
  amount: text,
  currency: text,
  otherZone: z.boolean(),
  words: z.string(),
  workedOut: z.boolean(),
  from: z.string(),
  fromName: z.string(),
  subject: z.string(),
});

export type Suggestion = z.infer<typeof suggestion>;

/** What the last rounds came to, for the tab. */
const last = z.strictObject({
  /** When the mailbox was last read. */
  readAt: count.optional(),
  /** Why the last round did not do all of its work. */
  problem: z
    .enum([
      'unreachable',
      'auth_expired',
      'wrong_mailbox',
      'refused',
      'too_large',
      'needs_approval',
      'bad_reply',
      'reader',
    ])
    .optional(),
  /** Mails that have not gone to the reader yet. */
  waiting: count,
  /** There were more conversations than are looked at. */
  more: z.boolean(),
});

const inner = z.strictObject({
  /** The yes: to which notice, and when. Only mail that arrived after it is read. */
  yes: z.strictObject({ notice: z.string(), at: count }).optional(),
  /** By hash of its ID. */
  mails: z.record(z.string(), z.enum(['sending', 'done', 'lost', 'held'])),
  /** By hash of its ID: when a mail of `mails` arrived. */
  arrived: z.record(z.string(), count).optional(),
  /** A mail that arrived up to then is not read: it may have been forgotten from `mails`. */
  floor: count.optional(),
  /** By hash of its ID: what a conversation held when it was last dealt with. */
  threads: z.record(z.string(), z.string()),
  suggestions: z.array(suggestion),
  last: last.optional(),
});

export type MailState = Pick<z.infer<typeof outer>, 'next' | 'sentAt'> & z.infer<typeof inner>;

/** The tables of the record by key, to look up and change. `keep` puts them back. */
export const tablesOf = ({ mails, arrived, threads }: MailState) => ({
  mails: new Map(Object.entries(mails)),
  arrived: new Map(Object.entries(arrived ?? {})),
  threads: new Map(Object.entries(threads)),
});

export type Tables = ReturnType<typeof tablesOf>;

export function keep(state: MailState, { mails, arrived, threads }: Tables): void {
  state.mails = Object.fromEntries(mails);
  state.arrived = Object.fromEntries(arrived);
  state.threads = Object.fromEntries(threads);
}

/** Keeps the newest of each: all are in the order they came. */
function bounded<T extends z.infer<typeof inner>>(state: T): T {
  const held = Object.entries(state.mails).filter(([, is]) => is === 'held');
  const gone = new Set(held.slice(0, -MAX_HELD).map(([id]) => id));
  const without = <V>(table: Record<string, V>) =>
    Object.fromEntries(Object.entries(table).filter(([id]) => !gone.has(id)));
  return {
    ...state,
    mails: without(state.mails),
    ...(state.arrived && { arrived: without(state.arrived) }),
    threads: Object.fromEntries(Object.entries(state.threads).slice(-MAX_THREADS)),
    suggestions: state.suggestions.slice(-MAX_SUGGESTIONS),
  };
}

const nothing = () => ({ mails: {}, threads: {}, suggestions: [] });

/** Nothing if there is no file. Throws `Unusable` for one that is damaged. */
function readOuter(path: string): z.infer<typeof outer> | undefined {
  const data = readSaved(path, MAX_BYTES);
  if (data === undefined) return undefined;
  try {
    return outer.parse(JSON.parse(data.toString('utf8')));
  } catch {
    throw new Unusable();
  }
}

const write = (path: string, file: z.infer<typeof outer>) =>
  writeSaved(path, Buffer.from(JSON.stringify(file)));

export class MailStore {
  #path: string;
  #seal: Pick<MailService, 'seal' | 'open'>;

  constructor(path: string, seal: Pick<MailService, 'seal' | 'open'>) {
    this.#path = path;
    this.#seal = seal;
  }

  /**
   * Throws if the counts cannot be read: then nothing may be sent. A sealed part that cannot be
   * opened gives no yes and nothing else, and is marked `damaged`.
   */
  load(): MailState & { damaged?: true } {
    const { next, sentAt, sealed } = readOuter(this.#path) ?? { next: 1, sentAt: [] };
    let opened: z.infer<typeof inner> = nothing();
    if (sealed !== undefined) {
      try {
        const plain = this.#seal.open(Buffer.from(sealed, 'base64'));
        opened = inner.parse(JSON.parse(plain.toString('utf8')));
      } catch {
        // As if there had never been a yes.
        return { next, sentAt, ...opened, damaged: true };
      }
    }
    return { next, sentAt, ...opened };
  }

  save({ next, sentAt, damaged: _, ...rest }: MailState & { damaged?: true }): void {
    const sealed = this.#seal.seal(Buffer.from(JSON.stringify(bounded(rest)))).toString('base64');
    write(this.#path, { next, sentAt, sealed });
  }
}

/**
 * Deletes the yes and all that came from the mailbox, also a damaged file. Its counts are lost with
 * it, so as many mails as a day allows are then taken to have been sent `now`.
 */
export function forget(path: string, now: Date): void {
  let file;
  try {
    file = readOuter(path);
  } catch (error) {
    if (!(error instanceof Unusable)) throw error;
    write(path, { next: 1, sentAt: Array<number>(DAILY_LIMIT).fill(now.getTime()) });
    return;
  }
  if (file?.sealed !== undefined) write(path, { next: file.next, sentAt: file.sentAt });
}
