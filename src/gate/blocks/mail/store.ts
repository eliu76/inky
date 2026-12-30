// `mail.json`: all that reading email keeps. What it holds of the mailbox is sealed. The next number
// of a suggestion and the times of the last sends stay plain, so that switching mail off can delete
// the rest without the key, and neither is lost with it.

import { z } from 'zod';
import type { MailService } from '../../../mail/types.ts';
import { readSaved, Unusable, writeSaved } from '../../saved.ts';

/** A larger file is damaged. */
const MAX_BYTES = 4 * 1024 * 1024;

const count = z.int().min(0);
const outer = z.strictObject({
  next: z.int().min(1),
  sentAt: z.array(count),
  sealed: z.base64().optional(),
});
const inner = z.strictObject({
  /** The yes: to which notice, and when. Only mail that arrived after it is read. */
  yes: z.strictObject({ notice: z.string(), at: count }).optional(),
  /** By hash of its ID. */
  mails: z.record(z.string(), z.enum(['sending', 'done', 'lost'])),
  /** By hash of its ID: how many mails a conversation had. */
  threads: z.record(z.string(), count),
  suggestions: z.array(z.looseObject({ number: z.int().min(1) })),
});

export type MailState = Pick<z.infer<typeof outer>, 'next' | 'sentAt'> & z.infer<typeof inner>;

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
   * opened gives no yes and nothing else.
   */
  load(): MailState {
    const { next, sentAt, sealed } = readOuter(this.#path) ?? { next: 1, sentAt: [] };
    let opened: z.infer<typeof inner> = nothing();
    if (sealed !== undefined) {
      try {
        const plain = this.#seal.open(Buffer.from(sealed, 'base64'));
        opened = inner.parse(JSON.parse(plain.toString('utf8')));
      } catch {
        // As if there had never been a yes.
      }
    }
    return { next, sentAt, ...opened };
  }

  save({ next, sentAt, ...rest }: MailState): void {
    const sealed = this.#seal.seal(Buffer.from(JSON.stringify(rest))).toString('base64');
    write(this.#path, { next, sentAt, sealed });
  }
}

/** Deletes the yes and all that came from the mailbox. */
export function forget(path: string): void {
  const file = readOuter(path);
  if (file?.sealed !== undefined) write(path, { next: file.next, sentAt: file.sentAt });
}
