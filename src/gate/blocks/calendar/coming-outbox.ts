// Reminders of coming events, as messages of the calendar block. For now it can only look: none is
// wanted yet, and nothing is due.

import { NotRead, type OpenParts, type Outbox } from '../../block.ts';
import { loadSettings } from '../../settings.ts';
import { notRead, readAll, type Source } from './read.ts';

const MINUTE_MS = 60_000;
/** Read beyond the time of the reminder, so that the next looks need not be on the second. */
const AHEAD_MINUTES = 10;

export function comingOutbox({ config }: OpenParts): Outbox {
  return {
    action: 'send_event_reminder',
    look: {
      reads: 'read_calendar',
      wanted: () => false,
      async run(source: Source | undefined, now: Date) {
        const loaded = config && loadSettings(config.settingsPath);
        const minutes = loaded?.ok ? loaded.settings.eventReminderMinutes : undefined;
        if (minutes === undefined) return;
        if (!source) throw new NotRead('not_connected');
        const until = new Date(now.getTime() + (minutes + AHEAD_MINUTES) * MINUTE_MS);
        await readAll(source, now.toISOString(), until.toISOString()).catch(notRead);
      },
    },
    due: () => [],
    drop: () => {},
    note: () => undefined,
  };
}
