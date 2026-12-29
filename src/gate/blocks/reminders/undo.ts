// Undo of a change of a reminder. Not built yet: it is refused.

import type { GateResponse } from '../../../types.ts';
import type { BlockContext } from '../../block.ts';
import type { ReminderParts } from './operations.ts';

export async function runUndo(
  _parts: ReminderParts,
  _actionId: string | undefined,
  context: BlockContext<never, never>,
): Promise<GateResponse> {
  const { actionId } = context;
  context.log({ action: 'undo', decision: 'refuse', rule: 'not_built' });
  const message = 'This is not built yet. Nothing was changed.';
  return { status: 'refused', actionId, reason: 'internal_error', message };
}

/** When the change was made, as `Opened.changed` says. There is none yet. */
export function changedAt(
  _parts: ReminderParts,
  _actionId: string | undefined,
): number | 'unknown' | undefined {
  return undefined;
}
