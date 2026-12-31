// A gate with its own chat, for the tests of reading email: the settings name a mailbox, and the
// mail service is made up. Its seal can be undone by anyone: the real one is not tested here.

import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeCalendar } from '../../fakes/calendar.ts';
import { FakeChat } from '../../fakes/chat.ts';
import { FakeClock } from '../../fakes/clock.ts';
import { BLOCKS, type AnyBlock } from '../../src/gate/blocks/index.ts';
import { CalendarGuard } from '../../src/gate/calendar-guard.ts';
import { ChatRoute } from '../../src/gate/chat.ts';
import { Gate } from '../../src/gate/gate.ts';
import type { LogEntry } from '../../src/gate/log.ts';
import { loadSettings } from '../../src/gate/settings.ts';
import { StopState } from '../../src/gate/stop.ts';
import type { MailService } from '../../src/mail/types.ts';
import { example, gateFolder, shipped } from './gate-folder.ts';

export { example, shipped };
export const ADDRESS = 'inky@example.com';
export const withMail = (settings = example, address = ADDRESS) =>
  `${settings}\nmail: { address: ${address} }\n`;

const MARK = 'sealed:';
export function fakeService() {
  /** What the gate did with the connection. */
  const used: string[] = [];
  const unused = async () => {
    used.push('request');
    throw new Error('no request was expected');
  };
  const service: MailService = {
    address: ADDRESS,
    box: { list: unused, read: unused, close: () => void used.push('box closed') },
    reader: { read: unused, close: () => void used.push('reader closed') },
    seal: (plain) => Buffer.from(MARK + Buffer.from(plain).reverse().toString('base64')),
    open: (sealed) => {
      const text = sealed.toString();
      if (!text.startsWith(MARK)) throw new Error('not sealed');
      return Buffer.from(text.slice(MARK.length), 'base64').reverse();
    },
  };
  return { service, used };
}

export function mailGate(name = 'mail') {
  const paths = gateFolder(name, withMail());
  const { folder, policyPath, settingsPath, stopPath } = paths;
  const clock = new FakeClock();
  const entries: LogEntry[] = [];
  const said: string[] = [];
  const { service, used } = fakeService();
  const state = {
    /** `true` for every entry, or the action whose entries cannot be written. */
    failLog: false as boolean | string,
    gate: undefined as unknown as Gate,
    chat: undefined as unknown as FakeChat,
    route: undefined as unknown as ChatRoute,
    calendar: undefined as unknown as FakeCalendar,
    guard: undefined as unknown as CalendarGuard,
  };

  /** A gate over the folder, as after a restart of Inky. */
  function boot(
    how: { blocks?: readonly AnyBlock[]; mail?: MailService | null; address?: string } = {},
  ) {
    // As at a start of Inky, the connection is made for the mailbox the settings name then.
    const connection = how.mail === null ? undefined : (how.mail ?? service);
    const loaded = loadSettings(settingsPath);
    const named = loaded.ok ? loaded.settings.mail?.address : undefined;
    if (connection) Object.assign(connection, { address: how.address ?? named ?? ADDRESS });
    const guard = new CalendarGuard(new StopState(stopPath, clock));
    state.guard = guard;
    const log = {
      write: (entry: LogEntry) => {
        if (state.failLog === true || state.failLog === entry.action) throw new Error('disk full');
        entries.push(entry);
      },
    };
    state.calendar = new FakeCalendar({ beforeRequest: guard.beforeRequest });
    state.chat = new FakeChat({ clock });
    state.gate = new Gate({
      clock,
      log,
      guard,
      calendar: state.calendar,
      config: { policyPath, settingsPath },
      undoPath: join(folder, 'undo.json'),
      blocks: how.blocks ?? BLOCKS,
      mail: connection,
      say: (line) => said.push(line),
    });
    state.route = new ChatRoute({
      gate: state.gate,
      port: state.chat,
      clock,
      log,
      settingsPath,
    });
    return state.gate;
  }

  async function settled(): Promise<void> {
    await state.route.idle();
    await state.gate.idle();
    await state.route.idle();
  }

  return {
    ...paths,
    clock,
    entries,
    said,
    used,
    service,
    state,
    boot,
    settled,
    record: join(folder, 'mail.json'),
    /** The message of the user, and all that follows from it. Gives the answers. */
    async write(text: string): Promise<string[]> {
      const from = state.chat.sent.length;
      await state.chat.asUser(text);
      await settled();
      return state.chat.sent.slice(from);
    },
    async begin(): Promise<void> {
      state.gate.begin();
      await settled();
    },
    settings: (text: string) => writeFileSync(settingsPath, text),
    policy: (text: string) => writeFileSync(policyPath, text),
    code: () => state.gate.openApprovals().at(-1)!.code,
    remove: () => rmSync(folder, { recursive: true, force: true }),
  };
}
