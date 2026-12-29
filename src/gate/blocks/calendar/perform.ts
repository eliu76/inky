// The one write of a proposal, and the record around it that undo needs. The writer is handed over
// by the gate and allows one write.

import { CalendarError, type CalendarConnection, type CalEvent } from '../../../calendar/types.ts';
import type { GateResponse } from '../../../types.ts';
import { id, UNCHANGED } from '../../block.ts';
import { StoppedError } from '../../calendar-guard.ts';
import { ownTurn } from './bounds.ts';
import type { FrozenProposal } from './operations.ts';
import { CALENDAR_FAILED, failed } from './problems.ts';
import type { UndoStore } from './undo-store.ts';

export type OneWrite = Readonly<
  Pick<CalendarConnection, 'insertEvent' | 'patchEventTime' | 'deleteEvent'>
>;

const NOT_UNDOABLE = 'Inky could not save what is needed to undo this, so it cannot be undone.';

const NOT_SAVED = `Inky could not save what it needs for undo. ${UNCHANGED} Check the disk.`;

const UNDO_FULL = `What Inky keeps to undo the changes of the last 24 hours has no room for this one. ${UNCHANGED} You can make this change in your calendar yourself.`;

/**
 * The one write of a proposal. `etag` is that of the event as just read, so that a change since
 * then makes it fail. A `StoppedError` or anything unexpected is left to the gate.
 */
export async function perform(
  proposal: FrozenProposal,
  etag: string | undefined,
  writer: OneWrite,
  actionId: string,
  onWritten?: (event: CalEvent) => void,
): Promise<GateResponse> {
  const { eventId, sendUpdates } = proposal;
  const creates = proposal.action === 'create_event' || proposal.action === 'undo_cancel';
  try {
    let written: CalEvent | undefined;
    if (creates) {
      const { timeZone, guests, visibility } = proposal;
      written = await writer.insertEvent(
        {
          id: eventId,
          summary: proposal.title,
          description: proposal.description,
          location: proposal.location,
          transparency: proposal.transparency,
          ...(visibility ? { visibility } : {}),
          start: { dateTime: proposal.start, timeZone },
          end: { dateTime: proposal.end, timeZone },
          ...(guests.length === 0 ? {} : { attendees: guests.map(({ email }) => ({ email })) }),
        },
        { sendUpdates },
      );
    } else if (proposal.action === 'move_event' || proposal.action === 'undo_move') {
      const { start, end, timeZone } = proposal;
      const options = { ifMatch: etag!, sendUpdates };
      written = await writer.patchEventTime(eventId, { start, end, timeZone }, options);
    } else {
      await writer.deleteEvent(eventId, { ifMatch: etag!, sendUpdates });
    }
    // A reply that holds no event, or another one, confirms nothing.
    const deletes = proposal.action === 'cancel_event' || proposal.action === 'undo_create';
    // A new event has the ID the calendar gave it, which must be one that can be asked for.
    const confirms = creates ? id.safeParse(written?.id).success : written?.id === eventId;
    if (!deletes && !confirms) throw new CalendarError('unknown_result');
    if (written) onWritten?.(written);
    const times = 'start' in proposal ? { start: proposal.start, end: proposal.end } : {};
    return { status: 'ok', actionId, result: { eventId: written?.id ?? eventId, ...times } };
  } catch (error) {
    if (!(error instanceof CalendarError)) throw error;
    return { status: 'failed', actionId, reason: error.kind, message: CALENDAR_FAILED[error.kind] };
  }
}

export const withNote = (response: GateResponse, note: string): GateResponse => {
  if (note === '') return response;
  if (response.status === 'ok') {
    return { ...response, note: response.note ? `${response.note} ${note}` : note };
  }
  return { ...response, message: `${response.message} ${note}` };
};

/**
 * Call right before a write. The result tells of its answer, or of its error, whether the write
 * certainly changed nothing: if the guard has let no request out since. A connection asks the
 * guard immediately before each request. Of the errors, only a `StoppedError` can say so, and one
 * marked `nothingDone` does, whatever went out before it.
 */
export function unsentSince(requests: () => number) {
  const before = requests();
  const noneOut = () => requests() === before;
  return {
    answered: (response: GateResponse): boolean =>
      noneOut() && response.status === 'failed' && response.reason !== 'unknown_result',
    threw: (error: unknown): boolean =>
      error instanceof StoppedError && (error.nothingDone === true || noneOut()),
  };
}

/**
 * `perform` with the record for undo around it. `before` is the event as just read, for a move or a
 * cancel. If the record cannot be saved, nothing is sent (R8.1).
 */
export async function performRecorded(
  change: {
    actionId: string;
    proposal: FrozenProposal;
    before: CalEvent | undefined;
    timeZone: string;
    recorder: UndoStore | undefined;
    requests: () => number;
    /** Called if it is certain that the write was not sent. */
    notSent?: () => void;
  },
  writer: OneWrite,
): Promise<GateResponse> {
  const { actionId, proposal, before, timeZone, recorder, requests, notSent } = change;
  const record = recorder?.begin(actionId, proposal, before, timeZone);
  // "failed": after `send`, the gate takes no answer that says "refused".
  if (record === 'full' || (recorder && !record)) {
    notSent?.();
    return { actionId, ...failed('internal_error', record === 'full' ? UNDO_FULL : NOT_SAVED) };
  }
  let written: CalEvent | undefined;
  let response: GateResponse;
  const unsent = unsentSince(requests);
  try {
    response = await perform(proposal, before?.etag, writer, actionId, (event) => {
      written = event;
    });
    // For example access that could not be renewed: the write itself was never let out.
    if (unsent.answered(response)) notSent?.();
  } catch (error) {
    // The guard refused the write itself, so nothing was changed. Anything else is in doubt.
    const nothing = unsent.threw(error);
    record?.({ sent: nothing ? 'nothing' : 'unknown' });
    if (nothing) notSent?.();
    throw error;
  }
  if (!record) return response;
  // Saving takes long if there are many records. Until then the record says "unknown".
  await ownTurn();
  if (response.status === 'ok') {
    return record({ sent: 'done', written }) ? response : withNote(response, NOT_UNDOABLE);
  }
  const unknown = response.status === 'failed' && response.reason === 'unknown_result';
  record({ sent: unknown ? 'unknown' : 'nothing' });
  return response;
}
