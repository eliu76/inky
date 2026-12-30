// Finding dates and bills in the mailbox the user chose, as a block of the gate. It has no
// operation: the assistant gets nothing of it. Only the user's own chat and page reach it.

import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { Block, OpenParts, Opened } from '../../block.ts';
import { loadPolicy } from '../../policy.ts';
import { Unusable } from '../../saved.ts';
import { loadSettings, type Settings } from '../../settings.ts';
import { add } from './add.ts';
import {
  changed,
  CHANGED,
  consented,
  permitted,
  question,
  READ,
  recordOf,
  saveYes,
  SEND,
  words,
} from './consent.ts';
import { Rounds } from './round.ts';
import { forget, type MailStore } from './store.ts';
import { drop } from './suggestions.ts';
import { INTRO, REPAIR, tabLines, UNREADABLE } from './tab.ts';

const FILE = 'mail.json';
const NO_POLICY = 'The policy does not allow reading email, so none is read.';
const WAITING = 'Inky waits for your yes before it reads any mail. Send "mail" to its own bot.';

export const mail: Block<never, never, never> = {
  name: 'mail',
  noun: 'your mail',
  switchedOn: (settings) => settings.mail !== undefined,
  switchedOff: (folder, now) => forget(join(folder, FILE), now),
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
      [READ, { words: 'Read your mail', read: true }],
      [SEND, { words: 'Send a mail to the AI service' }],
    ]),
    reasons: new Map([
      ['wrong_mailbox', 'The sign-in opened another mailbox.'],
      ['refused', 'The service turned it down.'],
      ['bad_reply', 'The reply could not be used.'],
      ['unusable_answer', 'The answer was thrown away.'],
    ]),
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
  // Fixed now: the connection opens this mailbox until Inky restarts.
  const made = service?.address;
  const moved = (settings: Settings) => made !== undefined && changed(settings, made);
  const rounds = record && new Rounds(parts, record, service!);
  const readable = () => {
    try {
      return record?.load() !== undefined;
    } catch {
      return false;
    }
  };

  /** What `mail` in the chat gets. */
  function asked(settings: Settings) {
    const { mail: named } = settings;
    if (!record || !named) return { reply: 'Mail is not connected, so none is read.' };
    if (moved(settings)) return { reply: CHANGED };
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
    approved: async (approved) => saveYes(parts, record!, approved),
    typed(text, settings) {
      if (/^mail$/i.test(text.trim())) return asked(settings);
      const found = add(text, settings, record, parts.clock.now());
      return found && moved(settings) ? { reply: CHANGED } : found;
    },
    settled(number) {
      // Added or turned down: either way it goes.
      if (!record) return;
      const state = record.load();
      if (state.damaged) return;
      drop(state, number);
      record.save(state);
    },
    look: async (opened, context) => rounds?.look(opened, context),
    begin({ actionId, settings, policy, ask }) {
      const named = settings.mail;
      if (!record || !named) return;
      if (moved(settings)) return parts.say(CHANGED);
      if (!readable() || consented(record, named.address)) return;
      if (!permitted(policy)) return parts.say(NO_POLICY);
      void ask(question(actionId, named.address), {});
    },
    tab: (stopped) => tab(parts, record, rounds?.sending, stopped, moved),
  };
}

function tab(
  { config, clock }: OpenParts,
  record: MailStore | undefined,
  sending: string | undefined,
  stopped: boolean,
  moved: (settings: Settings) => boolean,
): string[] {
  const loaded = config && loadSettings(config.settingsPath);
  const settings = loaded?.ok ? loaded.settings : undefined;
  const named = settings?.mail;
  if (!record || !named) return [INTRO, 'Mail is not connected, so none is read.'];
  if (moved(settings)) return [INTRO, CHANGED];
  let state;
  try {
    state = record.load();
  } catch (error) {
    return error instanceof Unusable ? [...UNREADABLE, REPAIR] : UNREADABLE;
  }
  if (state.damaged) return [...UNREADABLE, 'Send "mail" to Inky\'s own bot to agree again.'];
  if (!consented(record, named.address)) return [INTRO, WAITING];
  const policy = loadPolicy(config!.policyPath);
  if (!policy.ok || !permitted(policy.policy)) return [INTRO, NO_POLICY];
  const { timezone: timeZone } = settings;
  return tabLines(state, { stopped, sending, now: clock.now(), timeZone });
}
