// What `reminders.json` holds. Times in numbers are instants; a schedule holds clock times of the
// time zone in the settings.

import type { Weekday } from '../../../time.ts';

export type Schedule =
  | { every: 'once'; date: string; time: string; shiftMs?: number }
  | { every: 'day'; time: string }
  | { every: 'week'; days: Weekday[]; time: string }
  | { every: 'month'; day: number; time: string };

export type Content = { text: string; schedule: Schedule };

export type Reminder = Content & {
  id: string;
  since: number;
  /** The dates of the occurrences that were used, the last one last. */
  used?: string[];
  open?: { at: number; actionId: string; sending: boolean; unsure: boolean };
  lastMissed?: number;
  ended?: { at: number; how: 'sent' | 'unsure' | 'missed' | 'deleted' };
};

export type Change = {
  actionId: string;
  at: number;
  reminderId: string;
  before?: Content;
  after?: Content;
  undone?: true;
};

export type Saved = {
  version: 1;
  reminders: Reminder[];
  changes: Change[];
  untold: number;
  notes: { id: string; text: string }[];
};
