// The real gate with its mail block alone, for the check with made-up mails: the connection it is
// given is the only one it has. Its chat is this program, which gets the gate's messages and writes
// the "yes" that the user typed at the terminal.

import { mail } from '../src/gate/blocks/mail/index.ts';
import type { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { ChatRoute } from '../src/gate/chat.ts';
import { Gate } from '../src/gate/gate.ts';
import { ActionLog } from '../src/gate/log.ts';
import type { layout } from '../src/main.ts';
import type { MailService } from '../src/mail/types.ts';
import type { ChatMessage, Clock } from '../src/types.ts';

export const ADDRESS = 'made-up-mailbox@example.com';
const USER = '1';
export const SETTINGS = `timezone: UTC
user: { senderId: '${USER}', chatId: '${USER}' }
calendar: { provider: none, id: none }
workHours: { days: [mon], start: '09:00', end: '17:00' }
guests: []
mail: { address: ${ADDRESS} }
`;

export function openGate({
  clock,
  guard,
  paths,
  service,
  say,
}: {
  clock: Clock;
  guard: CalendarGuard;
  paths: ReturnType<typeof layout>;
  service: MailService;
  say: (line: string) => void;
}) {
  const log = new ActionLog(paths.log, clock);
  const gate = new Gate({
    clock,
    log,
    guard,
    config: { policyPath: paths.policy, settingsPath: paths.settings },
    undoPath: paths.undo,
    blocks: [mail],
    mail: service,
    say,
  });
  let receive!: (message: ChatMessage) => Promise<void>;
  const told: string[] = [];
  const route = new ChatRoute({
    gate,
    clock,
    log,
    settingsPath: paths.settings,
    port: {
      send: async (text) => void told.push(text),
      onMessage: (handler) => (receive = handler),
    },
  });
  const settled = async () => {
    await route.idle();
    await gate.idle();
    await route.idle();
  };

  return {
    /** Has the notice asked and answers it. Gives what the gate said, without the notice. */
    async agree(): Promise<string[]> {
      gate.begin();
      await settled();
      const code = gate.openApprovals().at(-1)?.code;
      await receive({
        senderId: USER,
        chatId: USER,
        isPrivate: true,
        forwarded: false,
        edited: false,
        text: `yes ${code}`,
        sentAt: clock.now().getTime(),
      });
      await settled();
      return told.slice(code === undefined ? 0 : 1);
    },
    /** One round of reading, as when the page is opened. */
    async look(): Promise<void> {
      gate.lookTabs(true);
      await settled();
    },
    close: () => gate.close(),
  };
}
