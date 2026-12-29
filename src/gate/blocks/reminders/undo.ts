// Undo of a change of a reminder: the latest one of the last 24 hours, or the one named. It is never
// an older one in place of a latest one that cannot be undone.

import type { GateResponse } from '../../../types.ts';
import type { BlockContext } from '../../block.ts';
import { carryOut, key, standing } from './carry-out.ts';
import type { ReminderParts } from './operations.ts';
import { refuse } from './problems.ts';
import type { Change, Saved } from './types.ts';

/** The one an undo means. Without a name, one dated ahead of the clock counts as the latest. */
function meant(changes: Change[], actionId: string | undefined, now: number): Change | undefined {
  if (actionId !== undefined) return changes.find((one) => one.actionId === actionId);
  return changes.find(({ at }) => at > now) ?? changes.findLast(({ undone }) => !undone);
}

/** When that change was made, for the gate to tell which block's is the latest. */
export function changedAt(
  { store, clock }: ReminderParts,
  actionId: string | undefined,
): number | 'unknown' | undefined {
  try {
    return meant(store.read().changes, actionId, clock.now().getTime())?.at;
  } catch {
    return 'unknown';
  }
}

export async function runUndo(
  parts: ReminderParts,
  named: string | undefined,
  context: BlockContext<never, never>,
): Promise<GateResponse> {
  if (!parts.hasChat()) return refuse(context, 'undo', 'no_chat');
  let saved: Saved;
  try {
    saved = parts.store.read();
  } catch {
    return refuse(context, 'undo', 'reminders_damaged');
  }
  const now = context.clock.now().getTime();
  const change = meant(saved.changes, named, now);
  if (!change) return refuse(context, 'undo', 'nothing_to_undo');

  const action = 'undo_reminder';
  const { reminderId, before, after, actionId: undoes } = change;
  if (change.at > now) return refuse(context, action, 'internal_error');
  if (change.undone) return refuse(context, action, 'already_undone');
  const ended = saved.reminders.find((one) => one.id === reminderId)?.ended;
  // Sent or missed, not deleted: its time has passed.
  if (ended && ended.how !== 'deleted') return refuse(context, action, 'reminder_past');
  const found = standing(saved, reminderId);
  if (key(found) !== key(after)) return refuse(context, action, 'reminder_changed');

  return carryOut(parts, context, {
    action,
    reminderId,
    ...(found ? { before: { text: found.text, schedule: found.schedule } } : {}),
    ...(before ? { after: before } : {}),
    undoes,
  });
}
