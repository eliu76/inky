// Listing, setting, changing and deleting reminders. Not built yet: each is refused.

import type { GateResponse } from '../../../types.ts';
import type { Answer, BlockContext, ReadContext } from '../../block.ts';
import type { Approved, Prepared } from '../../gate.ts';
import type { ChangeRequest, ReminderParts } from './operations.ts';

const refused = (actionId: string): GateResponse => ({
  status: 'refused',
  actionId,
  reason: 'internal_error',
  message: 'This is not built yet. Nothing was read or changed.',
});

export async function listReminders(
  _parts: ReminderParts,
  { actionId }: ReadContext<never>,
): Promise<Answer> {
  return { response: refused(actionId), why: 'not_built' };
}

export async function runChange(
  _parts: ReminderParts,
  { name }: ChangeRequest,
  context: BlockContext<never, never>,
): Promise<GateResponse> {
  context.log({ action: name, decision: 'refuse', rule: 'not_built' });
  return refused(context.actionId);
}

/** After "yes", for a change and for an undo. */
export async function approveChange(
  _parts: ReminderParts,
  { actionId }: Approved,
): Promise<Prepared> {
  return { kind: 'stop', response: refused(actionId) };
}
