// What the reader found, kept until it is added, turned down or over (R76.4).

import { DAY_MS, localDate } from '../../../time.ts';
import type { Mail } from '../../../mail/types.ts';
import type { Finding } from './findings.ts';
import type { MailState, Suggestion } from './store.ts';

const KEPT_MS = 30 * DAY_MS;
/** Of what the sender chose, as much as is looked at or shown. */
const MAX_NAME = 1000;
const MAX_ADDRESS = 320;
const MAX_SUBJECT = 200;

/** Those that have not gone by their age or their date. */
export function current(all: Suggestion[], now: Date, timeZone: string): Suggestion[] {
  const today = localDate(now, timeZone);
  return all.filter(
    ({ at, date }) => now.getTime() - at < KEPT_MS && (date === null || date >= today),
  );
}

/** Each gets a number that no other has had. */
export function suggest(
  state: MailState,
  findings: Finding[],
  { from, fromName, subject }: Pick<Mail, 'from' | 'fromName' | 'subject'>,
  now: Date,
): void {
  for (const finding of findings) {
    state.suggestions.push({
      ...finding,
      number: state.next++,
      at: now.getTime(),
      from: from.slice(0, MAX_ADDRESS),
      fromName: fromName.slice(0, MAX_NAME),
      subject: subject.slice(0, MAX_SUBJECT),
    });
  }
}

export function drop(state: MailState, number: number): void {
  state.suggestions = state.suggestions.filter((one) => one.number !== number);
}
