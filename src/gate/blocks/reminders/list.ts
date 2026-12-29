// What the assistant is told of the reminders: the list, and each one in it.

import type { Answer, ReadContext } from '../../block.ts';
import type { ReminderParts } from './operations.ts';
import { refusal } from './problems.ts';
import { comingAt, repeatInWords, whenInWords } from './times.ts';
import type { Content, Saved } from './types.ts';

/** What the assistant is told of one reminder. */
export function about(id: string, { text, schedule }: Content, next: number, zone: string) {
  return {
    reminderId: id,
    repeat: repeatInWords(schedule),
    next: whenInWords(next, zone),
    untrusted: { text },
  };
}

/** The reminders that have not ended, each with when it comes next. */
export const soonestFirst = (saved: Saved, now: number, zone: string) =>
  saved.reminders
    .filter(({ ended }) => !ended)
    .map((one) => ({ one, next: comingAt(one.schedule, now, zone, one.used) }))
    .sort((a, b) => a.next - b.next);

export async function listReminders(
  parts: ReminderParts,
  { actionId, settings }: ReadContext<never>,
): Promise<Answer> {
  let saved: Saved;
  try {
    saved = parts.store.read();
  } catch {
    return { response: refusal(actionId, 'reminders_damaged'), why: 'reminders_damaged' };
  }
  const zone = settings.timezone;
  const now = parts.clock.now().getTime();
  const reminders = soonestFirst(saved, now, zone).map(({ one, next }) => ({
    ...about(one.id, one, next, zone),
    ...(one.lastMissed === undefined ? {} : { lastNotSent: whenInWords(one.lastMissed, zone) }),
  }));
  const finished = saved.reminders
    .flatMap(({ ended, ...one }) => (ended ? [{ ...one, ...ended }] : []))
    .sort((a, b) => b.at - a.at)
    .map(({ id, how, at, schedule, text }) => ({
      reminderId: id,
      how,
      when: whenInWords(at, zone),
      repeat: repeatInWords(schedule),
      untrusted: { text },
    }));
  const result = { timeZone: zone, reminders, finished };
  const note = reminders.length === 0 ? { note: 'No reminder is set.' } : {};
  return { response: { status: 'ok', actionId, result, ...note } };
}
