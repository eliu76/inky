// A gate that reads the made-up mailbox: the yes is given, a stand-in adds the drafts, and every
// request to the mailbox and the reader passes the guard, as a real connection's does.

import { fakeMailService, order } from '../../fakes/mail.ts';
import type { Draft, Opened } from '../../src/gate/block.ts';
import type { AnyBlock } from '../../src/gate/blocks/index.ts';
import { mail } from '../../src/gate/blocks/mail/index.ts';
import type { MailService } from '../../src/mail/types.ts';
import { mailGate, shipped } from './mail-gate.ts';

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;

export const bill = (changes: Record<string, unknown> = {}) => ({
  kind: 'bill',
  date: '2026-03-20',
  start: null,
  end: null,
  amount: '64.00',
  currency: 'USD',
  otherZone: false,
  words: '$64.00 is due on March 20',
  ...changes,
});
export const WORDS = '$64.00 is due on March 20';
/** A mail whose reader finds `findings`. */
export const billMail = (findings: unknown[] = [bill()]) => ({
  subject: 'Your March bill',
  fromName: 'City Power',
  from: 'bills@example.com',
  text: `${WORDS}\n${order({ findings })}`,
});

export function mailReading() {
  const w = mailGate('reading');
  w.policy(shipped.replace('actions:\n', 'actions:\n  add_line: ask\n'));
  const service = fakeMailService(w.clock);
  const { box, reader } = service;
  const drafts: Draft[] = [];
  /** What the stand-in's calendar waits for, before it asks and before it writes. */
  const slow = { asking: async () => {}, writing: async () => {} };
  /** Called with each request, numbered from 1, before it is made. What it returns is waited for. */
  const hook = { at: (_: number): void | Promise<void> => {}, count: 0 };
  const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
    w.state.guard.beforeRequest('not_calendar');
    const reply = work();
    reply.catch(() => {});
    await hook.at(++hook.count);
    return reply;
  };
  const connection: MailService = {
    ...service,
    box: {
      list: (since, page) => guarded(() => box.list(since, page)),
      read: (thread) => guarded(() => box.read(thread)),
      close: () => box.close(),
    },
    reader: {
      read: (input) => guarded(() => reader.read(input)),
      close: () => reader.close(),
    },
  };

  const adder: AnyBlock = {
    name: 'diary',
    noun: 'your diary',
    operations: new Map(),
    actions: ['add_line'],
    outsideText: [],
    data: { reads: 'Nothing.', keeps: 'Nothing.', wants: [] },
    words: {
      details: (proposal) => [`Add: ${(proposal as unknown as Draft).title}`],
      askedAgain: () => undefined,
      summary: () => 'Add',
      tooLong: () => 'Too long.',
    },
    open: (): Opened<never, never> => ({
      run: async () => {
        throw new Error('no operation');
      },
      approved: async ({ actionId }) => {
        await slow.writing();
        return { kind: 'send', send: async () => ({ status: 'ok', actionId, result: {} }) };
      },
      typed: () => undefined,
      adds: async (draft, { actionId, ask }) => {
        drafts.push(draft);
        await slow.asking();
        const proposal = { action: 'add_line', title: draft.title };
        await ask({ actionId, rule: 'add_line', proposal, shownOverlapIds: [] }, {});
        return { status: 'pending_approval', actionId, expiresAt: '', message: 'asked' };
      },
    }),
  };

  const boot = (address?: string) => w.boot({ blocks: [mail, adder], mail: connection, address });
  return {
    ...w,
    box,
    reader,
    drafts,
    slow,
    hook,
    boot,
    connection,
    /** Starts Inky, gives the yes, and lets a minute pass. */
    async agree(): Promise<void> {
      boot();
      await w.begin();
      await w.write(`yes ${w.code()}`);
      w.clock.advance(MINUTE);
    },
    /** The page is opened, or polled. */
    async look(opened = true): Promise<void> {
      w.state.gate.lookTabs(opened);
      await w.settled();
    },
    tab(): string[] {
      const found = w.state.gate.tabs().find(({ title }) => title === 'Mail');
      return found!.lines as string[];
    },
  };
}
