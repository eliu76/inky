// What the assistant can ask of the reminders.

import { z } from 'zod';
import { id, OUTSIDE, type OpenParts, type OperationSpec } from '../../block.ts';
import type { ReminderStore } from './store.ts';
import type { Content } from './types.ts';

/** What the parts of this block are given. */
export type ReminderParts = OpenParts & { store: ReminderStore };

// Only the shapes are checked here. Lengths and times are checked where the refusal can be logged
// with the rule that made it.
const when = {
  date: z.string().optional(),
  time: z.string().optional(),
  inMinutes: z.number().int().min(1).max(1440).optional(),
  days: z
    .array(z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']))
    .min(1)
    .max(7)
    .optional(),
  dayOfMonth: z.number().int().min(1).max(31).optional(),
};
const repeat = z.enum(['once', 'daily', 'weekly', 'monthly']);

const set = z.strictObject({ text: z.string(), repeat, ...when });
const change = z.strictObject({
  reminderId: id,
  text: z.string().optional(),
  repeat: repeat.optional(),
  ...when,
});
const remove = z.strictObject({ reminderId: id });

/** The requests that change something, with arguments their schemas took. */
export type ChangeRequest =
  | { name: 'set_reminder'; args: z.infer<typeof set> }
  | { name: 'change_reminder'; args: z.infer<typeof change> }
  | { name: 'delete_reminder'; args: z.infer<typeof remove> };

/** A change as it is asked and saved. What does not apply is left out, never `undefined`. */
export type ReminderProposal = {
  action: 'set_reminder' | 'change_reminder' | 'delete_reminder' | 'undo_reminder';
  reminderId: string;
  /** The reminder as it stands. Missing if none does. */
  before?: Content;
  /** As it is to stand. Missing if it is to be deleted. */
  after?: Content;
  /** The change that is taken back. */
  undoes?: string;
};

const WHEN =
  "`repeat` once takes `date` (YYYY-MM-DD) and `time` (HH:MM), or `inMinutes`; daily takes `time`; weekly `days` and `time`; monthly `dayOfMonth` and `time`. Times are in the user's time zone.";

export const operations: ReadonlyMap<string, OperationSpec<never>> = new Map([
  [
    'list_reminders',
    {
      fields: z.strictObject({}),
      description: `Lists the reminders that Inky's own bot sends the user, and those sent, missed or deleted in the last 7 days. ${OUTSIDE}`,
      read: true,
    },
  ],
  [
    'set_reminder',
    {
      fields: set,
      description: `Sets a reminder that Inky's own bot sends the user, with a \`text\` of at most 200 characters. ${WHEN} The user may be asked first.`,
    },
  ],
  [
    'change_reminder',
    {
      fields: change,
      description: `Changes the text, repeat or time of one reminder; what is left out stays. ${WHEN} The user may be asked first. ${OUTSIDE}`,
    },
  ],
  [
    'delete_reminder',
    {
      fields: remove,
      description: `Deletes one reminder. The user may be asked first. ${OUTSIDE}`,
    },
  ],
]);
