// The notice the user must agree to before any mail is read, and the record of the yes. The yes is
// to the hash of the notice's text, so another mailbox, company or keeping time needs a new one.

import { createHash } from 'node:crypto';
import type { GateResponse, Refusal } from '../../../types.ts';
import { UNCHANGED, type OpenParts } from '../../block.ts';
import { decide } from '../../decide.ts';
import type { Approved, AskRequest, ConfigPaths, Prepared } from '../../gate.ts';
import type { Words } from '../../message.ts';
import { loadPolicy, type Policy } from '../../policy.ts';
import { loadSettings, type Settings } from '../../settings.ts';
import type { MailStore } from './store.ts';

export const READ = 'read_email';
export const SEND = 'send_email_to_reader';
export const CHANGED =
  'The mailbox in the settings has changed. Restart Inky, then it asks you again.';
export const NOT_CONNECTED = 'Mail is not connected, so none is read.';
export const NO_POLICY = 'The policy does not allow reading email, so none is read.';

/** True if the settings name another mailbox than the one the connection was made for. */
export const changed = ({ mail }: Settings, made: string): boolean =>
  mail !== undefined && mail.address !== made;

const notice = (address: string) =>
  [
    `Inky wants to read the mailbox ${address} to find dates and bills.`,
    'It sends the subject, text and arrival date of each mail, and your time zone, to Anthropic, an AI company in the US.',
    'Anthropic keeps them up to 30 days, and up to 2 years if its safety check flags them.',
    'Its terms say that it does not train its models on them.',
    'Inky leaves out mail that looks like a sign-in code or password reset, but can miss some.',
    'A mail can be written to fool the AI. Then a suggestion is wrong or missing. Nothing is added without your yes.',
    'To end this, switch mail off in the settings and restart Inky. It then deletes its suggestions.',
  ].join('\n');

const hashOf = (address: string) => createHash('sha256').update(notice(address)).digest('hex');

/** False for a record that cannot be read. */
export function consented(record: MailStore, address: string): boolean {
  try {
    return record.load().yes?.notice === hashOf(address);
  } catch {
    return false;
  }
}

/** Whether the policy lets mail be read and sent to the reader, both without asking. */
export const permitted = (policy: Policy): boolean =>
  [READ, SEND].every((action) => decide(policy, action, 'none').verdict === 'allow');

/** The same of the policy file as it is now. */
export function permittedNow({ policyPath }: ConfigPaths): boolean {
  const loaded = loadPolicy(policyPath);
  return loaded.ok && permitted(loaded.policy);
}

export const question = (actionId: string, address: string): AskRequest => ({
  actionId,
  rule: READ,
  proposal: { action: READ, address, notice: hashOf(address) },
  shownOverlapIds: [],
});

export const words: Words = {
  alone: (action) => action === READ,
  details: (proposal) => notice((proposal as unknown as { address: string }).address).split('\n'),
  askedAgain: () => undefined,
  summary: (proposal) =>
    `Permission to read the mailbox ${(proposal as unknown as { address: string }).address}`,
  tooLong: () => 'The notice about your mail was too long to send, so no mail is read.',
};

/**
 * After "yes": the save is what the yes has sent, so that it is told as done. Nothing is saved
 * unless the settings and the policy still are as they were asked about.
 */
export function saveYes(
  { clock, config, mail }: Pick<OpenParts, 'clock' | 'config' | 'mail'>,
  record: MailStore,
  { actionId, proposal }: Approved,
): Prepared {
  const stop = (response: GateResponse): Prepared => ({ kind: 'stop', response });
  const refused = (reason: Refusal, message: string) =>
    stop({ status: 'refused', actionId, reason, message: `${message} ${UNCHANGED}` });
  if (!permittedNow(config!)) {
    return refused('policy', 'The policy does not allow reading email.');
  }
  const settings = loadSettings(config!.settingsPath);
  const address = settings.ok ? settings.settings.mail?.address : undefined;
  if (settings.ok && changed(settings.settings, mail!.address)) {
    const message = `${CHANGED} Your yes was not saved.`;
    return stop({ status: 'needs_input', actionId, message });
  }
  if (address === undefined || hashOf(address) !== proposal['notice']) {
    const message = 'The mailbox or the notice is no longer the same. Send "mail" to see it again.';
    return stop({ status: 'needs_input', actionId, message: `${message} Your yes was not saved.` });
  }
  const save = (): GateResponse => {
    try {
      const { next, sentAt } = record.load();
      const yes = { notice: hashOf(address), at: clock.now().getTime() };
      // Nothing of an earlier yes, which may have been to another mailbox, is carried over.
      record.save({ next, sentAt, yes, mails: {}, threads: {}, suggestions: [] });
    } catch {
      const message = 'Inky could not read or write its mail records. Your yes was not saved.';
      return { status: 'failed', actionId, reason: 'internal_error', message };
    }
    const note = 'Saved. Inky reads mail that arrives from now on, while you have its page open.';
    return { status: 'ok', actionId, result: {}, note };
  };
  return { kind: 'send', send: async () => save() };
}
