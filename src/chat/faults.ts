// What the owner is told on the console when the chat connection reports a fault.

import type { Clock } from '../types.ts';

/** How often the console is told of the same fault of the chat connection, at most. */
export const CHAT_FAULT_MS = 60_000;
/** For the console, by what the chat connection reports. */
export const CHAT_FAULTS = {
  unreachable: "Telegram cannot be reached. Check this computer's internet connection.",
  not_authorised: 'Telegram refused the bot. Check TELEGRAM_BOT_TOKEN, then restart Inky.',
  another_poller:
    'Another program is reading the messages of this bot. End it: each Inky needs a bot of its own.',
  too_many_requests: 'Telegram asks Inky to slow down. Wait a few minutes.',
  server_error: 'Telegram has a fault of its own. Wait: Inky keeps trying.',
  bad_reply: 'A reply of Telegram could not be read. If this goes on, restart Inky.',
  bad_update:
    'Something from Telegram could not be read. If Inky did not answer you, send it again.',
  messages_missed: 'Messages were lost. A "stop" may have been missed: send it again.',
  handler_failed: 'A message was not handled. Send it again.',
  offset_unreadable:
    'state/telegram.json cannot be read, so old messages may come again. If this is said at every start, delete that file.',
  offset_not_saved:
    'state/telegram.json cannot be written, so old messages may come again. Check the disk.',
};

// A map, because a computed property name needs a review (tests/boundary.test.ts).
const FAULT_WORDS = new Map(Object.entries(CHAT_FAULTS));

/** Tells faults in the words above, the same one seldom, but lost messages every time. */
export function faultReporter(clock: Clock, say: (line: string) => void) {
  const toldAt = new Map<keyof typeof CHAT_FAULTS, number>();
  return (fault: keyof typeof CHAT_FAULTS): void => {
    const now = clock.monotonicMs();
    const last = toldAt.get(fault);
    const soon = last !== undefined && now - last < CHAT_FAULT_MS;
    if (soon && fault !== 'messages_missed') return;
    toldAt.set(fault, now);
    say(FAULT_WORDS.get(fault)!);
  };
}
