// Why a reminder is not set, changed, deleted or undone, in gate words and with the log's rule.

import type { GateResponse, Refusal } from '../../../types.ts';
import { UNCHANGED, type BlockContext } from '../../block.ts';

export const MAX_TEXT = 200;
export const MAX_STANDING = 20;

export type Rule =
  | 'no_chat'
  | 'reminders_damaged'
  | 'reminder_unknown'
  | 'reminder_text'
  | 'reminder_address'
  | 'reminder_time'
  | 'reminder_same'
  | 'reminder_past'
  | 'reminder_far'
  | 'reminder_full'
  | 'reminder_duplicate'
  | 'reminder_changed'
  | 'nothing_to_undo'
  | 'already_undone'
  | 'internal_error';

const REFUSALS = new Map<Rule, readonly [Refusal, string]>([
  ['no_chat', ['chat_unavailable', 'No chat is connected, so no reminder could reach the user.']],
  ['reminders_damaged', ['internal_error', 'The saved reminders are damaged or cannot be read.']],
  ['reminder_unknown', ['invalid_request', 'There is no reminder with this ID.']],
  ['reminder_text', ['invalid_request', `The text must have 1 to ${MAX_TEXT} characters.`]],
  [
    'reminder_address',
    [
      'invalid_request',
      'The text holds something that a chat can make tappable, such as a web or mail address, an @name, a #tag, a /command, a file name or a long number. Write it without. A full date with its year, such as 24/12/2026, may stay.',
    ],
  ],
  [
    'reminder_time',
    [
      'invalid_request',
      'This is not a time for this repeat. `once` takes `date` (YYYY-MM-DD) and `time` (HH:MM), or only `inMinutes`; daily takes `time`; weekly `days` and `time`; monthly `dayOfMonth` and `time`.',
    ],
  ],
  ['reminder_same', ['invalid_request', 'The reminder is like this already.']],
  ['reminder_past', ['invalid_request', 'That time has passed.']],
  ['reminder_far', ['invalid_request', 'That date is more than a year ahead.']],
  [
    'reminder_full',
    [
      'invalid_request',
      `${MAX_STANDING} reminders are set, which is the most. One has to be deleted first.`,
    ],
  ],
  ['reminder_duplicate', ['invalid_request', 'The same reminder is set already.']],
  ['reminder_changed', ['event_changed', 'The reminder was changed, sent or deleted meanwhile.']],
  ['nothing_to_undo', ['nothing_to_undo', 'There is nothing to undo.']],
  ['already_undone', ['already_undone', 'That change was already undone.']],
  [
    'internal_error',
    [
      'internal_error',
      "That change is dated later than the computer's clock now reads, so Inky does not undo it. Check the clock.",
    ],
  ],
]);

export const refusal = (actionId: string, rule: Rule) => {
  const [reason, message] = REFUSALS.get(rule)!;
  return { status: 'refused' as const, actionId, reason, message: `${message} ${UNCHANGED}` };
};

export function refuse(
  context: BlockContext<never, never>,
  action: string,
  rule: Rule,
): GateResponse {
  context.log({ action, decision: 'refuse', rule });
  return refusal(context.actionId, rule);
}
