// Which reminders are due, and what became of each. Not built yet: nothing is ever due.

import type { Outbox } from '../../block.ts';
import type { ReminderParts } from './operations.ts';

export function reminderOutbox(_parts: ReminderParts): Outbox {
  return {
    action: 'send_reminder',
    due: () => [],
    drop: () => {},
    note: () => undefined,
  };
}
