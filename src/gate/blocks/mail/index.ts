// Finding dates and bills in the mailbox the user chose, as a block of the gate. It has no
// operation: the assistant gets nothing of it. Only the user's own chat and page reach it.

import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { Block, OpenParts, Opened } from '../../block.ts';
import { loadPolicy } from '../../policy.ts';
import { loadSettings, type Settings } from '../../settings.ts';
import { consented, permitted, question, READ, recordOf, saveYes, SEND, words } from './consent.ts';
import { forget } from './store.ts';

const FILE = 'mail.json';
const NO_POLICY = 'The policy does not allow reading email, so none is read.';
const WAITING = 'Inky waits for your yes before it reads any mail. Send "mail" to its own bot.';

export const mail: Block<never, never, never> = {
  name: 'mail',
  noun: 'your mail',
  switchedOn: (settings) => settings.mail !== undefined,
  switchedOff: (folder) => forget(join(folder, FILE)),
  usesMail: true,
  operations: new Map(),
  actions: [READ, SEND],
  alsoUnused: ['add_event_from_email'],
  outsideText: [],
  data: {
    reads: 'The mail of the inbox of the one mailbox made for it, only after your yes.',
    keeps: 'Your yes, what it suggests, and which mails it has sent, sealed.',
    wants: [],
  },
  words,
  page: {
    names: new Map([
      [READ, { words: 'Read your mail' }],
      [SEND, { words: 'Send a mail to the AI service' }],
    ]),
    reasons: new Map(),
    tab: { title: 'Mail', hiddenWhenOff: true },
  },
  open,
};

function open(parts: OpenParts): Opened<never, never> {
  const { undoPath, mail: service, config } = parts;
  const record =
    service && undoPath !== undefined
      ? recordOf(join(dirname(undoPath), FILE), service)
      : undefined;
  const readable = () => {
    try {
      return record?.load() !== undefined;
    } catch {
      return false;
    }
  };

  /** What `mail` in the chat gets. */
  function asked({ mail: named }: Settings) {
    if (!record || !named) return { reply: 'Mail is not connected, so none is read.' };
    if (!readable()) return { reply: 'Inky cannot read its mail records, so it reads no mail.' };
    const policy = loadPolicy(config!.policyPath);
    if (!policy.ok || !permitted(policy.policy)) return { reply: NO_POLICY };
    if (consented(record, named.address)) {
      return { reply: `Inky reads the mailbox ${named.address} while you have its page open.` };
    }
    return { ask: question(randomUUID(), named.address) };
  }

  return {
    run: async () => {
      throw new Error('mail has no operation');
    },
    approved: async (approved) => ({
      kind: 'stop',
      response: saveYes(parts, record!, approved),
    }),
    typed: (text, settings) => (/^mail$/i.test(text.trim()) ? asked(settings) : undefined),
    begin({ actionId, settings, policy, ask }) {
      const named = settings.mail;
      if (!record || !named || !readable() || consented(record, named.address)) return;
      if (!permitted(policy)) return parts.say(NO_POLICY);
      void ask(question(actionId, named.address), {});
    },
    tab: () => {
      const loaded = config && loadSettings(config.settingsPath);
      const named = loaded?.ok ? loaded.settings.mail : undefined;
      return record && named && consented(record, named.address) ? [] : [WAITING];
    },
  };
}
