// `add` and a number, typed by the user in Inky's own chat (R76.1). It only finds the draft: the
// gate has the block that adds ask about it. No answer repeats anything of a mail.

import type { Typed } from '../../block.ts';
import type { Settings } from '../../settings.ts';
import { consented } from './consent.ts';
import type { MailStore } from './store.ts';
import { current } from './suggestions.ts';
import { draftOf, type NotAddable } from './title.ts';

export const WHY: ReadonlyMap<NotAddable['why'], string> = new Map([
  ['no_date', 'no day is clear'],
  ['no_time', 'no time is given'],
  ['other_zone', 'the mail names another time zone'],
  ['over', 'its time is over'],
]);

/** Nothing if the message is no `add`. */
export function add(
  text: string,
  { mail, timezone }: Settings,
  record: MailStore | undefined,
  now: Date,
): Typed | undefined {
  const found = /^add (\d{1,6})$/i.exec(text.trim());
  if (!found) return undefined;
  const number = Number(found[1]);
  if (!record || !mail) return { reply: 'Mail is not connected, so there is nothing to add.' };
  if (!consented(record, mail.address)) {
    return { reply: 'Inky has no yes to read your mail, so there is nothing to add.' };
  }
  const { suggestions, next } = record.load();
  const one = current(suggestions, now, timezone).find((each) => each.number === number);
  if (!one) {
    const gone = number > 0 && number < next;
    return {
      reply: gone
        ? `No. ${number} is gone: it was added or turned down, or it is over.`
        : `There is no suggestion No. ${number}.`,
    };
  }
  const draft = draftOf(one, one.fromName, now, timezone);
  if ('why' in draft) return { reply: `No. ${number} cannot be added: ${WHY.get(draft.why)}.` };
  return { draft, ref: number };
}
