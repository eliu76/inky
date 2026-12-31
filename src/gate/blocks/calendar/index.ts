// The calendar, as a block of the gate.

import type { CalendarConnection } from '../../../calendar/types.ts';
import type { Block, OperationSpec } from '../../block.ts';
import { writeExecutor } from './approved.ts';
import { comingOutbox } from './coming-outbox.ts';
import { addFromOutside } from './from-outside.ts';
import { descriptions, explain, schemas, type FrozenProposal } from './operations.ts';
import { page } from './page.ts';
import type { OneWrite } from './perform.ts';
import { WRONG_CALENDAR } from './problems.ts';
import { words } from './question.ts';
import { answerRead, type ReadOnlyCalendar } from './read.ts';
import { dayMessage } from './summary.ts';
import { runUndo, undoCheck } from './undo.ts';
import { UndoStore } from './undo-store.ts';
import { runWrite, type WriteRequest } from './write.ts';

export type Connection = CalendarConnection;
export type Reader = ReadOnlyCalendar;
export type Writer = OneWrite;

const wrongCalendar = { reason: 'wrong_calendar', message: WRONG_CALENDAR } as const;

const entry = (
  name: keyof typeof schemas,
  more: Partial<OperationSpec<Reader>> = {},
): [string, OperationSpec<Reader>] => [
  name,
  { fields: schemas[name], description: descriptions[name], ...more },
];

export const calendar: Block<Connection, Reader, Writer> = {
  name: 'calendar',
  noun: 'your calendar',
  operations: new Map([
    entry('list_guests', {
      local: ({ guests }) => ({ guests: guests.map(({ name, email }) => ({ name, email })) }),
    }),
    entry('list_events', { action: 'read_calendar', read: answerRead }),
    entry('find_free_time', { read: answerRead }),
    entry('create_event', { explain: explain.create_event }),
    entry('move_event', { explain: explain.move_event }),
    entry('cancel_event'),
  ]),
  actions: [
    'read_calendar',
    'find_free_time',
    'create_event',
    'add_event_from_email',
    'move_event',
    'cancel_event',
    'undo_create',
    'undo_move',
    'undo_cancel',
    'send_summary',
    'send_event_reminder',
  ],
  daily: { action: 'send_summary', reads: 'read_calendar', message: dayMessage },
  outsideText: ['title', 'description', 'location', 'guestNames'],
  data: {
    reads: "The events of the calendar named in the settings, and the owner's guest list.",
    keeps: 'What is needed to undo each change of the last 24 hours, the event as it was included.',
    wants: [],
  },
  connection: {
    reader: (get) =>
      Object.freeze({
        getEvent: (id) => get().getEvent(id),
        listEvents: (query) => get().listEvents(query),
      } satisfies Reader),
    writer: (take) =>
      Object.freeze({
        insertEvent: (event, options) => take().insertEvent(event, options),
        patchEventTime: (id, time, options) => take().patchEventTime(id, time, options),
        deleteEvent: (id, options) => take().deleteEvent(id, options),
      } satisfies Writer),
    id: (connection) => connection.calendarId,
  },
  // Every operation, reads too: none may reach another calendar than the one named.
  refuses: (connected, { calendar: { provider, id } }) =>
    provider !== 'none' && connected !== undefined && connected !== id ? wrongCalendar : undefined,
  // The question named the proposal's calendar: nothing is written to another one.
  misdirects: (connected, proposal) =>
    connected === (proposal as FrozenProposal).calendarId ? undefined : wrongCalendar,
  words,
  page,
  open(parts) {
    const { clock, undoPath, guard } = parts;
    const recorder = undoPath === undefined ? undefined : new UndoStore(undoPath, clock);
    /** By the action ID of an asked undo: the action it undoes. In memory, like its approval. */
    const targets = new Map<string, string>();
    return {
      // The gate hands over only this block's operations, with arguments their schemas took.
      run: (request, context) => runWrite({ ...context, recorder }, request as WriteRequest),
      undo:
        recorder &&
        ((actionId, context) => runUndo({ ...context, recorder }, actionId, recorder, targets)),
      changed: recorder && ((actionId) => recorder.changed(actionId)),
      adds: (given, context) => addFromOutside({ ...context, recorder }, given),
      approved: writeExecutor({
        ...parts,
        recorder,
        undo: recorder && undoCheck(recorder, targets, () => guard.requests),
      }),
      coming: comingOutbox(parts),
    };
  },
};
