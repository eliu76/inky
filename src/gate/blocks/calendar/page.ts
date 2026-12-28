// What the web page shows of the calendar (R36.3, R36.5): today's events, by the rules of the
// morning summary, and the words for the block's log entries.

import { CalendarError } from '../../../calendar/types.ts';
import { startOfDay } from '../../../time.ts';
import { NotRead, type PagePart } from '../../block.ts';
import { TooManyEvents, TooMuchToRead } from './bounds.ts';
import type { ReadOnlyCalendar } from './read.ts';
import { dayEntries, described } from './summary.ts';

const MAX_EVENTS = 100;
const GROUPS = ['all_day', 'timed', 'unclear'] as const;

const read = (words: string) => ({ words, read: true as const });
const change = (words: string) => ({ words });

export const page: PagePart<ReadOnlyCalendar> = {
  names: new Map([
    ['list_guests', read('Look at the guest list')],
    ['list_events', read('Read your calendar')],
    ['read_calendar', read('Read your calendar')],
    ['find_free_time', read('Find free time')],
    ['create_event', change('Create an event')],
    ['move_event', change('Move an event')],
    ['cancel_event', change('Cancel an event')],
    ['undo_create', change('Undo a new event')],
    ['undo_move', change('Undo a move')],
    ['undo_cancel', change('Undo a cancellation')],
    ['send_summary', change('Morning summary')],
  ]),
  reasons: new Map([
    ['recurring', 'Inky does not change recurring events.'],
    ['all_day', 'Inky does not change all-day events.'],
    ['wrong_calendar', 'The settings name another calendar than the connected one.'],
    ['unsupported_event', 'Inky cannot change this kind of event.'],
    ['nothing_to_undo', 'There was nothing to undo.'],
    ['already_undone', 'It was already undone.'],
    ['event_changed', 'The event had been changed meanwhile.'],
    ['cannot_restore', 'It could not be restored.'],
    ['guest_unknown', 'A guest is not on your guest list.'],
    ['guest_ambiguous', 'A guest name fits more than one guest.'],
  ]),
  today: {
    reads: 'read_calendar',
    async list(source, day) {
      try {
        const entries = await dayEntries(source, day);
        const listed = entries.slice(0, MAX_EVENTS);
        // A time that cannot be read counts as infinite, which the page is not sent.
        const finite = (ms: number) =>
          Number.isFinite(ms) ? ms : startOfDay(day.date, day.timeZone).getTime();
        const events = listed.map((one) => ({
          group: GROUPS.at(one.group)!,
          fromMs: finite(one.at.from),
          toMs: finite(one.at.to),
          ...described(one, day),
        }));
        return { events, more: entries.length - listed.length };
      } catch (error) {
        if (error instanceof TooManyEvents || error instanceof TooMuchToRead) {
          throw new NotRead('too_large');
        }
        if (!(error instanceof CalendarError)) throw error;
        // A read with no reply changed nothing: to the user the calendar was not reached.
        throw new NotRead(error.kind === 'unknown_result' ? 'unreachable' : error.kind);
      }
    },
  },
};
