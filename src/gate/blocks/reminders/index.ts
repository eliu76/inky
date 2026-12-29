// The user's own reminders, as a block of the gate. It has no connection: Inky's own bot sends
// them, and the gate does the sending.

import { dirname, join } from 'node:path';
import type { Block } from '../../block.ts';
import { approveChange } from './carry-out.ts';
import { runChange } from './change.ts';
import { reminderOutbox } from './deliver.ts';
import { listReminders } from './list.ts';
import { operations, type ChangeRequest, type ReminderParts } from './operations.ts';
import { page, tabLines } from './page.ts';
import { ReminderStore } from './store.ts';
import { changedAt, runUndo } from './undo.ts';
import { words } from './words.ts';

export const reminders: Block<never, never, never> = {
  name: 'reminders',
  noun: 'your reminders',
  switchedOn: (settings) => settings.reminders === true,
  operations,
  actions: [
    'list_reminders',
    'set_reminder',
    'change_reminder',
    'delete_reminder',
    'undo_reminder',
    'send_reminder',
  ],
  outsideText: ['text'],
  data: {
    reads: 'Only the reminders it saved itself.',
    keeps:
      'The reminders that are set, ended ones for 7 days, and what is needed to undo each change of the last 24 hours.',
    wants: [],
  },
  words,
  page,
  open(parts) {
    const { clock, undoPath } = parts;
    const path = undoPath === undefined ? undefined : join(dirname(undoPath), 'reminders.json');
    const own: ReminderParts = { ...parts, store: new ReminderStore(path, clock) };
    return {
      read: (_, context) => listReminders(own, context),
      // The gate hands over only this block's operations, with arguments their schemas took.
      run: (request, context) => runChange(own, request as ChangeRequest, context),
      undo: (actionId, context) => runUndo(own, actionId, context),
      changed: (actionId) => changedAt(own, actionId),
      approved: (approved) => approveChange(own, approved),
      tab: (stopped) => tabLines(own, stopped),
      outbox: reminderOutbox(own),
    };
  },
};
