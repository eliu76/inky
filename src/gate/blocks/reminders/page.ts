// What the web page shows of the reminders (R57): a line each in the tab, and the words for the
// block's log entries, which hold nothing of a reminder.

import type { PagePart } from '../../block.ts';
import { shown } from '../../message.ts';
import { loadSettings } from '../../settings.ts';
import type { ReminderParts } from './operations.ts';
import { comingAt, repeatInWords, whenInWords } from './times.ts';

export const page: PagePart<never> = {
  names: new Map([
    ['list_reminders', { words: 'Look at your reminders', read: true }],
    ['set_reminder', { words: 'Set a reminder' }],
    ['change_reminder', { words: 'Change a reminder' }],
    ['delete_reminder', { words: 'Delete a reminder' }],
    ['undo_reminder', { words: 'Undo a reminder change' }],
    ['send_reminder', { words: 'Send a reminder' }],
  ]),
  reasons: new Map([
    ['reminder_text', 'The text was empty or too long.'],
    ['reminder_address', 'The text had something that could be tapped, such as a web address.'],
    ['reminder_time', 'The time or repeat was not valid.'],
    ['reminder_past', 'The time had passed.'],
    ['reminder_far', 'The date was over a year ahead.'],
    ['reminder_unknown', 'There is no such reminder.'],
    ['reminder_duplicate', 'That reminder was there already.'],
    ['reminder_full', 'As many reminders as can stand were set already.'],
    ['reminder_same', 'There was nothing to change.'],
    ['reminder_changed', 'The reminder had been changed meanwhile.'],
    ['reminders_damaged', 'The saved reminders could not be read.'],
  ]),
  tab: { title: 'Reminders' },
};

/** Throws, so that the page says "could not be read", if the reminders or the zone cannot be. */
export function tabLines({ store, config, clock }: ReminderParts, stopped: boolean): string[] {
  const saved = store.last();
  const loaded = loadSettings(config!.settingsPath);
  if (saved === 'damaged' || !loaded.ok) throw new Error('cannot be read');
  const zone = loaded.settings.timezone;
  const now = clock.now().getTime();
  const lines = saved.reminders
    .filter(({ ended }) => !ended)
    .map((one) => ({ one, at: comingAt(one.schedule, now, zone, one.used) }))
    .sort((a, b) => a.at - b.at)
    .map(({ one, at }) => {
      // Only a single one can have a time that has passed, while it waits to be sent.
      const when = `${at > now ? 'next' : 'due'} ${whenInWords(at, zone)}`;
      return `${repeatInWords(one.schedule)}, ${when}: ${shown(one.text)}`;
    });
  return [
    ...(stopped ? ['Inky is stopped, so no reminder is sent.'] : []),
    ...(lines.length > 0 ? lines : ['No reminder is set.']),
  ];
}
