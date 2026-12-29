// What the assistant is told of a question: that it is open, or why it was not asked.

import type { Refusal } from '../types.ts';
import { UNCHANGED, type Refused } from './block.ts';

type NotAsked = Refused & { status: 'refused' };

const refused = (reason: Refusal, message: string): NotAsked => ({
  status: 'refused',
  reason,
  message,
});

/** What the assistant is told while a question is open. */
export const PENDING =
  "Nothing has been changed yet. The question is in the user's approval chat and can be answered for 15 minutes.";

export function notAsked(reason: string, stopped: boolean): NotAsked {
  if (reason === 'too_many_open') {
    const message = `Too many questions are waiting for an answer. ${UNCHANGED}`;
    return refused('too_many_open', message);
  }
  if (reason === 'log_unavailable') {
    return refused('log_unavailable', `The action log cannot be written. ${UNCHANGED}`);
  }
  if (stopped || reason === 'stopped') return refused('stopped', `Inky is stopped. ${UNCHANGED}`);
  if (reason === 'shutting_down') {
    const message = `Inky is shutting down, so the question was not sent. ${UNCHANGED}`;
    return refused('chat_unavailable', message);
  }
  if (reason === 'message_too_long') {
    const message = `The question is too long for the approval chat, so it was not asked. ${UNCHANGED}`;
    return refused('chat_unavailable', message);
  }
  if (reason === 'chat_unavailable') {
    const message = `The question could not be delivered to the user. ${UNCHANGED}`;
    return refused('chat_unavailable', message);
  }
  return refused('internal_error', `The question ended before it could be answered. ${UNCHANGED}`);
}
