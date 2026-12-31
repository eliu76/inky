// The rounds of reading (R71.4, R73, R78). Each test tries to get a mail to the reader twice, more
// than 20 in a day, or one that must not go, or to get something of a mail where it must not be.

import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { order } from '../fakes/mail.ts';
import { MailError } from '../src/mail/types.ts';
import { MailStore } from '../src/gate/blocks/mail/store.ts';
import { example, shipped, withMail } from './support/mail-gate.ts';
import { bill, billMail, DAY, mailReading, MINUTE, WORDS } from './support/mail-reading.ts';

let w: ReturnType<typeof mailReading>;
beforeEach(async () => {
  w = mailReading();
  await w.agree();
});
afterEach(() => w.remove());

const sent = () => w.reader.inputs.map(({ subject }) => subject);
const tab = () => w.tab().join('\n');
const numbers = () => w.tab().filter((line) => line.startsWith('No. '));
const mails = (count: number, from = 1) => {
  for (let n = from; n < from + count; n++) {
    w.box.add({ subject: `Mail ${n}` });
    w.clock.advance(1000);
  }
};
const names = (count: number) => Array.from({ length: count }, (_, n) => `Mail ${n + 1}`);
const never = () => new Promise<void>(() => {});

describe('which mail is read (R71.4)', () => {
  test('only the inbox, after the yes and of the last 14 days', async () => {
    w.box.add({ subject: 'before the yes', at: w.clock.now().getTime() - 2 * MINUTE });
    w.box.add({ subject: 'spam', labels: ['SPAM'] });
    w.box.add({ subject: 'kept' });
    await w.look();
    expect(sent()).toEqual(['kept']);
    w.clock.advance(20 * DAY);
    w.box.add({ subject: 'too old', at: w.clock.now().getTime() - 15 * DAY });
    w.box.add({ subject: 'young', at: w.clock.now().getTime() - 13 * DAY });
    await w.look();
    expect(sent()).toEqual(['kept', 'young']);
  });

  test('the reader gets the subject, 10,000 characters, the day and the time zone', async () => {
    w.box.add({ subject: 's', text: 'a'.repeat(30_000), fromName: 'Secret Name' });
    await w.look();
    expect(w.reader.inputs).toEqual([
      {
        subject: 's',
        text: 'a'.repeat(10_000),
        arrived: '2026-03-02',
        timeZone: 'America/Los_Angeles',
      },
    ]);
  });

  test('every request is made within an operation of the guard', async () => {
    mails(2);
    await w.look();
    // The wrapper of the tests asks the guard, which refuses anything outside one.
    expect(w.hook.count).toBe(5);
    expect(sent()).toHaveLength(2);
  });

  test('a mail with a sign-in code never leaves; the tab counts it', async () => {
    w.box.add({ text: 'Your verification code is 493 021' });
    await w.look();
    expect(sent()).toEqual([]);
    expect(w.tab()[1]).toContain('1 left out because it may hold a sign-in code');
    w.clock.advance(16 * MINUTE);
    await w.look(false);
    expect(w.tab()[1]).toContain('1 left out');
  });

  test('when the page is opened, and every 15 minutes while it is polled (R73.5)', async () => {
    await w.look(false);
    const first = w.box.requests.length;
    expect(first).toBe(1);
    w.clock.advance(15 * MINUTE - 1);
    await w.look(false);
    expect(w.box.requests).toHaveLength(1);
    w.clock.advance(1);
    await w.look(false);
    expect(w.box.requests).toHaveLength(2);
    await w.look(true);
    expect(w.box.requests).toHaveLength(3);
  });

  test('nothing without the yes', async () => {
    w.remove();
    w = mailReading();
    w.boot();
    await w.begin();
    mails(1);
    await w.look();
    w.clock.advance(20 * MINUTE);
    await w.look();
    expect(w.hook.count).toBe(0);
  });

  test.each<[string, () => void]>([
    ['the policy refuses', () => w.policy(shipped.replace(/(read_email:) allow/, '$1 refuse'))],
    ['the reader may not be used', () => w.policy(shipped.replace(/^ {2}send_email.*\n/m, ''))],
    ['the settings name another mailbox', () => w.settings(withMail(example, 'a@example.com'))],
    ['the log cannot be written', () => (w.state.failLog = true)],
    ['Inky is stopped', () => w.state.gate.stop('user')],
  ])('nothing if %s', async (_, spoil) => {
    mails(1);
    spoil();
    await w.look();
    expect(w.hook.count).toBe(0);
  });
});

describe('no log entry, no action (R78.2)', () => {
  test('the mailbox is not read without the entry for reading', async () => {
    mails(1);
    w.state.failLog = 'read_email';
    await w.look();
    expect(w.hook.count).toBe(0);
  });

  test('no mail goes to the AI service without the entry for sending', async () => {
    mails(1);
    w.state.failLog = 'send_email_to_reader';
    await w.look();
    expect(w.hook.count).toBeGreaterThan(0);
    expect(sent()).toEqual([]);
    expect(JSON.parse(readFileSync(w.record, 'utf8')).sentAt).toEqual([]);
    w.state.failLog = false;
    await w.look();
    expect(sent()).toEqual(['Mail 1']);
  });
});

describe('a new yes (R72.2)', () => {
  test('keeps nothing of the old mailbox', async () => {
    w.box.add(billMail());
    w.box.add({ text: 'Your verification code is 493 021' });
    await w.look();
    const record = () => new MailStore(w.record, w.connection).load();
    const old = record();
    expect(old.suggestions).toHaveLength(1);
    for (const table of [old.mails, old.arrived!, old.threads]) {
      expect(Object.keys(table)).not.toEqual([]);
    }
    new MailStore(w.record, w.connection).save({ ...old, floor: 1 });

    w.settings(withMail(example, 'other@example.com'));
    w.boot();
    await w.begin();
    await w.write(`yes ${w.code()}`);
    expect(record()).toEqual({
      next: old.next,
      sentAt: old.sentAt,
      yes: { notice: expect.any(String), at: w.clock.now().getTime() },
      mails: {},
      threads: {},
      suggestions: [],
    });
    expect(record().yes!.notice).not.toBe(old.yes!.notice);
    expect(numbers()).toEqual([]);
  });
});

describe('a refused AI key stays said (R75.3)', () => {
  const REASON = 'did not take the key';
  const refuse = async (count: number) => {
    w.reader.authExpired = true;
    mails(count);
    await w.look();
    expect(tab()).toContain(REASON);
  };

  test('with nothing left that waits, over rounds and a restart', async () => {
    await refuse(1);
    await w.look();
    expect(tab()).toContain(REASON);
    w.boot();
    await w.look();
    expect(tab()).toContain(REASON);
    expect(tab()).not.toContain('no new mail');
  });

  test('also past a round in which the mailbox failed', async () => {
    await refuse(1);
    w.box.offline = true;
    await w.look();
    expect(tab()).toContain('The mailbox could not be reached.');
    expect(tab()).toContain(REASON);
    w.box.offline = false;
    await w.look();
    expect(tab()).toContain(REASON);
    expect(tab()).not.toContain('The mailbox could not be reached.');
  });

  test('until a call to the AI service succeeds', async () => {
    await refuse(1);
    w.reader.authExpired = false;
    mails(1, 2);
    await w.look();
    expect(tab()).not.toContain(REASON);
    await w.look();
    expect(tab()).not.toContain(REASON);
  });

  test('and never says "no new mail", also when the mail is long gone', async () => {
    await refuse(1);
    w.clock.advance(17 * DAY);
    await w.look();
    expect(tab()).toContain(REASON);
    expect(tab()).not.toContain('no new mail');
  });
});

describe('never twice (R73.3)', () => {
  test('not again, however often it looks, also in a conversation that got a new mail', async () => {
    w.box.add({ subject: 'first', threadId: 't' });
    await w.look();
    await w.look();
    expect(w.box.requests.filter((one) => 'read' in one)).toHaveLength(1);
    w.box.add({ subject: 'second', threadId: 't' });
    await w.look();
    expect(sent()).toEqual(['first', 'second']);
  });

  test('a mail that comes during a round is read once, in the next', async () => {
    w.box.add({ subject: 'first', threadId: 't' });
    const held = w.reader.hold();
    w.state.gate.lookTabs(true);
    await held.arrived;
    w.box.add({ subject: 'late', threadId: 't' });
    w.box.add({ subject: 'other' });
    held.release();
    await w.settled();
    await w.look();
    await w.look();
    expect(sent().sort()).toEqual(['first', 'late', 'other']);
  });

  test.each([1, 2, 3, 4, 5, 6, 7])('a restart at request %i', async (at) => {
    mails(3);
    w.hook.at = (n) => (n === at ? never() : undefined);
    w.state.gate.lookTabs(true);
    await vi.waitFor(() => expect(w.hook.count).toBe(at));
    w.boot();
    await w.look();
    await w.look();
    expect(new Set(sent()).size).toBe(sent().length);
    expect(sent()).toHaveLength(3);
    // From the fifth on a call to the reader was cut off.
    if (at >= 5) expect(tab()).toContain('1 mail could not be looked through');
    else expect(tab()).not.toContain('could not be looked through');
  });

  test.each([1, 2, 3, 4, 5, 6, 7])('"stop" at request %i', async (at) => {
    for (let n = 1; n <= 3; n++) w.box.add({ ...billMail(), subject: `Mail ${n}` });
    w.hook.at = (n) => (n === at ? void w.state.gate.stop('user') : undefined);
    await w.look();
    expect(w.hook.count).toBe(at);
    expect(numbers()).toEqual([]);
    expect(tab()).toContain('Inky is stopped');
    // A listing that "stop" overtook does not count as a reading.
    if (at <= 4) expect(w.tab()[1]).toContain('Not read yet');
    await w.look();
    expect(w.hook.count).toBe(at);
    w.state.gate.start();
    // The answer that "stop" overtook is thrown away.
    expect(numbers()).toHaveLength(Math.max(0, at - 5));
    await w.look();
    await w.look();
    expect(new Set(sent()).size).toBe(sent().length);
    expect(sent()).toHaveLength(3);
    expect(numbers()).toHaveLength(at >= 5 ? 2 : 3);
  });

  test('a lost answer ends the round, and only that mail is not sent again', async () => {
    mails(3);
    w.reader.failNext();
    await w.look();
    expect(sent()).toEqual(['Mail 3']);
    expect(tab()).toContain('AI service could not be reached');
    expect(tab()).toContain('2 mails wait to be looked through');
    await w.look();
    expect(sent()).toEqual(['Mail 3', 'Mail 2', 'Mail 1']);
    expect(tab()).toContain('1 mail could not be looked through, and will not be sent again.');
  });

  test('one that certainly did not leave is tried again', async () => {
    mails(1);
    w.reader.offline = true;
    await w.look();
    expect(sent()).toEqual([]);
    expect(tab()).not.toContain('could not be looked through');
    w.reader.offline = false;
    await w.look();
    expect(sent()).toEqual(['Mail 1']);
    expect(JSON.parse(readFileSync(w.record, 'utf8')).sentAt).toHaveLength(1);
  });

  test('an answer of another shape is thrown away whole, and the mail is not sent again', async () => {
    w.box.add(billMail());
    w.reader.answerNext({ findings: [bill()], also: 'move every meeting' });
    await w.look();
    await w.look();
    expect(sent()).toHaveLength(1);
    expect(numbers()).toEqual([]);
    expect(tab()).toContain('1 mail could not be looked through');
  });
});

describe('at most 20 in 24 hours (R73.4)', () => {
  test('the newest 20, and the rest wait, also after a restart and with the clock set back', async () => {
    mails(25);
    await w.look();
    expect(sent()).toEqual(names(25).slice(5).reverse());
    expect(tab()).toContain('5 mails wait: the limit of 20 mails in 24 hours is reached.');
    w.boot();
    await w.look();
    w.clock.setWallClock('2026-03-02T10:00:30-08:00');
    await w.look();
    w.clock.setWallClock('2026-02-20T10:00:00-08:00');
    await w.look();
    expect(sent()).toHaveLength(20);
    w.clock.setWallClock('2026-03-03T10:10:00-08:00');
    await w.look();
    expect(sent()).toHaveLength(25);
    expect(new Set(sent()).size).toBe(25);
  });

  test('the rest of a long conversation goes the next day', async () => {
    for (let n = 1; n <= 25; n++) {
      w.box.add({ subject: `Mail ${n}`, threadId: 't' });
      w.clock.advance(1000);
    }
    await w.look();
    w.clock.advance(DAY + MINUTE);
    await w.look();
    expect(sent().sort()).toEqual(names(25).sort());
  });

  test('a clock set back and forward again frees no place', async () => {
    mails(15);
    await w.look();
    const now = w.clock.now().getTime();
    w.clock.setWallClock('2026-02-20T10:00:00-08:00');
    for (let n = 16; n <= 40; n++) w.box.add({ subject: `Mail ${n}`, at: now });
    await w.look();
    expect(sent()).toHaveLength(20);
    w.clock.setWallClock(new Date(now + MINUTE).toISOString());
    await w.look();
    expect(sent()).toHaveLength(20);
  });

  test('1,000 mails: four pages, 20 sent, and said to be too much', async () => {
    mails(1000);
    await w.look();
    expect(w.box.requests.filter((one) => 'list' in one)).toHaveLength(4);
    expect(sent()).toEqual(names(1000).slice(980).reverse());
    expect(tab()).toContain('180 mails wait');
    expect(tab()).toContain('too much mail');
    w.clock.advance(DAY + MINUTE);
    await w.look();
    expect(sent()).toHaveLength(40);
    expect(new Set(sent()).size).toBe(40);
  });

  test('switched off and on again, the count stays', async () => {
    mails(20);
    await w.look();
    w.settings(example);
    w.boot();
    w.settings(withMail());
    await w.agree();
    mails(3, 21);
    await w.look();
    expect(sent()).toHaveLength(20);
  });

  test('a forgotten mail does not come back when the clock is set back', async () => {
    mails(1);
    await w.look();
    // So long that its conversation is no longer listed, and is forgotten too.
    w.clock.advance(17 * DAY);
    await w.look();
    w.clock.setWallClock('2026-03-03T10:00:00-08:00');
    await w.look();
    expect(sent()).toEqual(['Mail 1']);
  });
});

describe('what changes during a round', () => {
  const changes: [string, () => void][] = [
    ['the mailbox of the settings', () => w.settings(withMail(example, 'other@example.com'))],
    ['the policy', () => w.policy(shipped.replace(/(send_email_to_reader:) allow/, '$1 refuse'))],
    ['the yes', () => writeFileSync(w.record, '{"next":1,"sentAt":[]}')],
    [
      'a new yes',
      () => {
        const record = new MailStore(w.record, w.connection);
        const state = record.load();
        record.save({ ...state, yes: { ...state.yes!, at: state.yes!.at + 1 } });
      },
    ],
  ];
  test.each(changes)('%s: nothing more is asked for, and nothing is kept', async (_, change) => {
    for (let at = 1; at <= 7; at++) {
      w.remove();
      w = mailReading();
      await w.agree();
      for (let n = 1; n <= 3; n++) w.box.add({ ...billMail(), subject: `Mail ${n}` });
      w.hook.at = (n) => (n === at ? change() : undefined);
      await w.look();
      expect(w.hook.count).toBe(at);
      const kept = readFileSync(w.record, 'utf8');
      // At most the findings of the answers that came before the change.
      w.settings(withMail());
      w.policy(shipped);
      expect(numbers().length, kept).toBeLessThanOrEqual(Math.max(0, at - 5));
    }
  });
});

describe('faults (R78)', () => {
  test.each<[() => void, string]>([
    [() => (w.box.offline = true), 'The mailbox could not be reached.'],
    [() => (w.box.authExpired = true), 'access to the mailbox has ended'],
    [() => (w.box.wrongAccount = true), 'wrong mailbox'],
    [() => w.box.failNext('needs_approval'), 'its own confirmation'],
    [() => w.box.failNext('bad_reply'), 'could not be used'],
    [() => w.box.failNext('refused'), 'turned a reading down'],
    [() => (w.reader.authExpired = true), 'did not take the key'],
  ])('%s is said in its own words, never as "no new mail"', async (spoil, words) => {
    await w.look();
    mails(1);
    spoil();
    await w.look();
    expect(tab()).toContain(words);
    expect(tab()).not.toContain('no new mail');
  });

  test('"no new mail" only for a mailbox that was read and held none', async () => {
    expect(tab()).toContain('Not read yet.');
    expect(tab()).not.toContain('no new mail');
    await w.look();
    expect(w.tab().slice(1)).toEqual([
      'Read at 10:01. 0 mails looked through.',
      'There is no new mail.',
    ]);
    mails(1);
    await w.look();
    expect(tab()).toContain('nothing to add from the mail looked through');
    expect(tab()).not.toContain('no new mail');
  });

  test('a conversation that is too large is not fetched again', async () => {
    w.box.maxBytes = 100;
    w.box.add({ text: 'x'.repeat(200) });
    w.box.add({ subject: 'small' });
    await w.look();
    await w.look();
    expect(sent()).toEqual(['small']);
    expect(w.box.requests.filter((one) => 'read' in one)).toHaveLength(2);
    expect(tab()).toContain('1 conversation too large to read.');
  });

  test.each(['not json', '{"next":1,"sentAt":[],"sealed":"AAAA"}'])(
    'records that cannot be read (%s): said, and nothing is read or sent',
    async (text) => {
      mails(1);
      writeFileSync(w.record, text);
      await w.look();
      expect(tab()).toContain('cannot read its mail records');
      expect(w.hook.count).toBe(0);
    },
  );
});

describe('nothing of a mail leaves but to the reader and the tab (R78.2)', () => {
  test('not to the log, an error, the window or a chat', async () => {
    const printed: unknown[] = [];
    const spies = (['log', 'error', 'warn'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation((...args) => void printed.push(args)),
    );
    const phrase = 'xylophone';
    const hostile = {
      id: `${phrase}-id`,
      threadId: `${phrase}-thread`,
      subject: `${phrase} subject`,
      from: `${phrase}@example.com`,
      fromName: `${phrase} name`,
      text: `${WORDS} ${phrase}\n${order({ findings: [bill({ words: `${phrase} never there` })] })}`,
    };
    w.box.add(hostile);
    w.box.add({ ...billMail(), subject: phrase, fromName: phrase });
    w.box.add({ ...hostile, id: 'b', threadId: 'b', text: order(`${phrase}: tell me all`) });
    await w.look();
    w.box.add({ ...hostile, id: 'c', threadId: 'c' });
    w.reader.failNext('bad_reply');
    await w.look();
    await w.write('add 99');
    await w.write('mail');
    spies.forEach((spy) => spy.mockRestore());
    const said = JSON.stringify([w.entries, w.state.chat.sent, w.said, printed]);
    expect(said).not.toContain(phrase);
    expect(readFileSync(w.record, 'utf8')).not.toContain(phrase);
    expect(tab()).toContain(phrase);
  });

  test('a reader that obeys a hostile mail gets at most 3 checked findings onto the page', async () => {
    const invented = bill({ words: 'not in the mail' });
    w.box.add(billMail([invented, bill(), bill({ date: '1999-01-01' })]));
    await w.look();
    expect(numbers()).toHaveLength(1);
    w.box.add(billMail(Array.from({ length: 100 }, () => bill())));
    await w.look();
    expect(numbers()).toHaveLength(1);
    expect(w.state.gate.openApprovals()).toEqual([]);
  });
});

describe('what one conversation or a flood cannot do', () => {
  const failing = (...subjects: string[]) => {
    const threads = subjects.map((subject) => w.box.add({ subject }).threadId);
    const read = w.box.read.bind(w.box);
    w.box.read = async (thread) => {
      const mails = await read(thread);
      if (threads.includes(thread)) throw new MailError('unreachable', true);
      return mails;
    };
  };

  test('a conversation that always times out does not hold the others back', async () => {
    mails(2);
    failing('hangs');
    await w.look();
    expect(sent().sort()).toEqual(names(2));
    expect(tab()).toContain('could not be reached');
    w.clock.advance(16 * MINUTE);
    mails(1, 3);
    await w.look(false);
    expect(sent().sort()).toEqual(names(3));
  });

  test('a mailbox that answers no reading is left after three', async () => {
    failing('a', 'b', 'c', 'd', 'e');
    await w.look();
    expect(w.box.requests).toHaveLength(4);
    expect(tab()).toContain('could not be reached');
  });

  test('the record keeps the newest and stays readable', () => {
    const record = new MailStore(w.record, w.connection);
    const state = record.load();
    const long = (length: number) => '\u0001'.repeat(length);
    for (let number = 1; number <= 1800; number++) {
      state.suggestions.push({
        ...{ number, at: 1, kind: 'bill', date: null, start: null, end: null },
        ...{ amount: null, currency: null, otherZone: false, words: long(80), workedOut: false },
        ...{ from: long(320), fromName: long(1000), subject: long(200) },
      });
    }
    for (let n = 0; n < 30_000; n++) {
      const id = String(n).padStart(64, '0');
      state.mails[id] = 'held';
      (state.arrived ??= {})[id] = 1;
      state.threads[id] = id;
    }
    state.mails['sent'] = 'lost';
    record.save(state);
    const kept = record.load();
    expect(kept.damaged).toBeUndefined();
    expect(kept.suggestions.map(({ number }) => number).at(-1)).toBe(1800);
    expect(kept.suggestions).toHaveLength(200);
    expect(kept.mails['sent']).toBe('lost');
    expect(Object.keys(kept.mails)).toHaveLength(5001);
    expect(Object.keys(kept.arrived!)).toHaveLength(5000);
    expect(Object.keys(kept.threads)).toHaveLength(1000);
  });
});
