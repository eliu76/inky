// What the gate says of a reminder: the questions about one, and the note after a change.

import { shown, type Context, type Words } from '../../message.ts';
import type { ReminderProposal } from './operations.ts';
import { repeatInWords } from './times.ts';
import type { Content, Schedule } from './types.ts';

/** The next times, as worked out when the user is asked. `oldNext` is set for a change. */
export type ReminderContext = Context & { next: string; oldNext?: string };

const ASKED = new Map<string, string>([
  ['set_reminder', 'Set a reminder'],
  ['change_reminder', 'Change a reminder'],
  ['delete_reminder', 'Delete a reminder'],
]);

/** What a "yes" does, which for an undo depends on the change that is taken back. */
function asked({ action, before, after }: ReminderProposal): string {
  if (action !== 'undo_reminder') return ASKED.get(action)!;
  if (!after) return 'Delete a reminder (undo)';
  return before ? 'Change a reminder back (undo)' : 'Bring a deleted reminder back (undo)';
}

/** "every Sunday, 10:00", or for a single one "once, Sunday 2027-01-03, 10:00". */
const described = (schedule: Schedule, next: string) =>
  `${repeatInWords(schedule)}, ${schedule.every === 'once' ? next : schedule.time}`;

/** What is said after a change that ran without a code (R55.3). */
export function noteText(
  { before, after, undoes }: ReminderProposal,
  next: string,
  oldNext: string | undefined,
): string {
  const line = ({ text, schedule }: Content, when: string) =>
    `${described(schedule, when)}. ${shown(text)}`;
  const start = `${undoes ? 'Undone. ' : ''}Reminder`;
  if (!after) return `${start} deleted: ${line(before!, next)}`;
  if (!before) return `${start} set: ${line(after, next)}`;
  return `${start} changed: ${line(after, next)}\nBefore: ${line(before, oldNext!)}`;
}

export const words: Words = {
  details(proposal, context, timeZone) {
    const { before, after } = proposal as ReminderProposal;
    const { next, oldNext } = context as ReminderContext;
    const content = (after ?? before)!;
    return [
      `Action: ${asked(proposal as ReminderProposal)}`,
      `Text: ${shown(content.text)}`,
      `Repeat: ${repeatInWords(content.schedule)}`,
      `Next time: ${next}`,
      ...(before && after
        ? [
            `Old text: ${shown(before.text)}`,
            `Old repeat: ${repeatInWords(before.schedule)}`,
            `Old next time: ${oldNext}`,
          ]
        : []),
      `Time zone: ${timeZone}`,
    ];
  },
  // A question about a reminder is never asked a second time.
  askedAgain: () => undefined,
  summary: (proposal, context) =>
    `${asked(proposal as ReminderProposal)}, ${(context as ReminderContext).next}`,
  tooLong: () =>
    'A question about a reminder was too long for this chat, so it was not asked. Nothing was changed.',
};
