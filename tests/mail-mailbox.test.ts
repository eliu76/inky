// The mail connection is made for one mailbox (R72.2). Each test names another one in the settings
// while Inky runs, and tries to get a mail of the old one read, sent, shown or added.

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { MailStore } from '../src/gate/blocks/mail/store.ts';
import { ADDRESS, example, withMail } from './support/mail-gate.ts';
import { billMail, mailReading, MINUTE } from './support/mail-reading.ts';

const CHANGED = 'The mailbox in the settings has changed. Restart Inky, then it asks you again.';
const OTHER = 'other@example.com';

let w: ReturnType<typeof mailReading>;
beforeEach(() => {
  w = mailReading();
});
afterEach(() => w.remove());

const change = (address = OTHER) => w.settings(withMail(example, address));
const record = () => readFileSync(w.record, 'utf8');
const state = () => new MailStore(w.record, w.connection).load();

describe('asking and the yes', () => {
  test('"mail" asks nothing', async () => {
    await w.agree();
    change();
    expect(await w.write('mail')).toEqual([CHANGED]);
    expect(w.state.gate.openApprovals()).toEqual([]);
  });

  test('the same mailbox written otherwise is another one', async () => {
    await w.agree();
    change(ADDRESS.toUpperCase());
    expect(await w.write('mail')).toEqual([CHANGED]);
  });

  test('a start after "stop" asks nothing', async () => {
    w.boot();
    w.state.gate.stop('user');
    w.boot();
    await w.begin();
    change();
    for (const _ of [1, 2]) {
      w.clock.advance(1000);
      await w.write('start');
    }
    expect(w.state.gate.openApprovals()).toEqual([]);
    expect(w.said).toContain(CHANGED);
  });

  test('a change between the question and the yes saves nothing', async () => {
    w.boot();
    await w.begin();
    change();
    const [answer] = await w.write(`yes ${w.code()}`);
    expect(answer).toContain(CHANGED);
    expect(answer).toContain('not saved');
    expect(() => record()).toThrow();
  });

  test('after a change back it works again, without a new yes', async () => {
    await w.agree();
    change();
    change(ADDRESS);
    w.box.add(billMail());
    await w.look();
    expect(w.reader.inputs).toHaveLength(1);
  });
});

describe('reading and sending', () => {
  beforeEach(async () => {
    await w.agree();
    w.box.add(billMail());
    w.box.add(billMail());
  });

  test('a round reads nothing and saves nothing', async () => {
    change();
    const before = record();
    await w.look();
    expect([w.hook.count, w.reader.inputs.length]).toEqual([0, 0]);
    expect(record()).toBe(before);
  });

  // The list, two conversations, two mails to the reader.
  test.each([1, 2, 3, 4, 5])('a change during request %i ends the round there', async (n) => {
    let before = '';
    w.hook.at = (count) => {
      if (count !== n) return;
      change();
      before = record();
    };
    await w.look();
    expect(w.hook.count).toBe(n);
    expect(state().suggestions).toHaveLength(n === 5 ? 1 : 0);
    // Of a mail that had left, only that it had is saved.
    if (n <= 3) expect(record()).toBe(before);
    else expect(Object.values(state().mails)).toContain('lost');
    expect(state().threads).toEqual({});
  });
});

describe('the suggestions of the old mailbox', () => {
  beforeEach(async () => {
    await w.agree();
    w.box.add(billMail());
    await w.look();
    change();
  });

  test('cannot be added', async () => {
    expect(await w.write('add 1')).toEqual([CHANGED]);
    expect(await w.write('add 7')).toEqual([CHANGED]);
    expect(w.drafts).toEqual([]);
  });

  test('are not shown', () => {
    expect(w.tab()).toEqual([expect.stringContaining('Found by an AI model'), CHANGED]);
  });

  test('a message that is neither is not taken', async () => {
    expect(await w.write('hello')).toEqual([expect.stringContaining('did not answer')]);
  });

  test('switched off, it says as before that mail is not connected', () => {
    w.settings(example);
    expect(w.state.gate.tabs().find(({ title }) => title === 'Mail')?.lines ?? []).not.toContain(
      CHANGED,
    );
  });
});

// The record then holds a yes for the mailbox that the settings name, but Inky still reads the other.
describe('a connection made for another mailbox than a yes was given to', () => {
  beforeEach(async () => {
    change();
    await w.agree();
    w.box.add(billMail());
    await w.look();
    w.box.add(billMail());
    w.clock.advance(16 * MINUTE);
    w.boot(ADDRESS);
  });

  test('reads and sends nothing, and shows only why', async () => {
    const before = [w.hook.count, record()];
    await w.look();
    expect([w.hook.count, record()]).toEqual(before);
    expect(w.tab()).toEqual([expect.any(String), CHANGED]);
  });

  test('adds nothing, and "mail" does not claim to read it', async () => {
    expect(await w.write('add 1')).toEqual([CHANGED]);
    expect(await w.write('mail')).toEqual([CHANGED]);
    expect(w.drafts).toEqual([]);
  });

  test('the start says why', async () => {
    await w.begin();
    expect(w.said).toContain(CHANGED);
  });
});
