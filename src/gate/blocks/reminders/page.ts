// What the web page shows of the reminders. Not built yet: the tab says that it could not be read.

import type { PagePart } from '../../block.ts';
import type { ReminderParts } from './operations.ts';

export const page: PagePart<never> = {
  names: new Map(),
  reasons: new Map(),
  tab: { title: 'Reminders' },
};

export function tabLines(_parts: ReminderParts, _stopped: boolean): string[] {
  throw new Error('not built');
}
