// One suggestion has at most one question, and once added none. Each test tries to get a second.

import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { billMail, mailReading, MINUTE } from './support/mail-reading.ts';

let w: ReturnType<typeof mailReading>;
beforeEach(async () => {
  w = mailReading();
  await w.agree();
  w.box.add(billMail());
  await w.look();
});
afterEach(() => w.remove());

const questions = () => w.state.gate.openApprovals();
function held() {
  let release!: () => void;
  const done = new Promise<void>((resolve) => (release = resolve));
  return { wait: () => done, release };
}

describe('at most one question for a suggestion', () => {
  test('"add 1" twice while the calendar is slow asks once', async () => {
    const calendar = held();
    w.slow.asking = calendar.wait;
    await w.state.chat.asUser('add 1');
    await w.state.chat.asUser('add 1');
    calendar.release();
    await w.settled();
    expect(w.drafts).toHaveLength(1);
    expect(questions()).toHaveLength(1);
    expect(w.state.chat.sent.filter((text) => text.includes('already open'))).toHaveLength(1);
  });

  test('once the question is there, a further "add 1" asks none', async () => {
    await w.write('add 1');
    expect(await w.write('add 1')).toEqual(['That question is already open.']);
    expect(questions()).toHaveLength(1);
  });

  test('an expired one may be asked again, once', async () => {
    await w.write('add 1');
    w.clock.advance(16 * MINUTE);
    await w.write('add 1');
    expect(await w.write('add 1')).toEqual(['That question is already open.']);
    expect(w.drafts).toHaveLength(2);
  });

  test('a calendar that fails leaves it to be asked again', async () => {
    w.slow.asking = async () => {
      throw new Error('no calendar');
    };
    await w.write('add 1');
    w.slow.asking = async () => {};
    await w.write('add 1');
    expect(questions()).toHaveLength(1);
  });

  test.each(['yes', 'no'])(
    'after "%s" none is asked, even if the record still holds it',
    async (verdict) => {
      const before = readFileSync(w.record);
      await w.write('add 1');
      await w.write(`${verdict} ${w.code()}`);
      writeFileSync(w.record, before);
      expect(await w.write('add 1')).toEqual([expect.stringContaining('already answered')]);
      expect(w.drafts).toHaveLength(1);
    },
  );
});

describe('while a "yes" is still being carried out', () => {
  test('a further "add 1" asks no second question', async () => {
    await w.write('add 1');
    const calendar = held();
    w.slow.writing = calendar.wait;
    await w.state.chat.asUser(`yes ${w.code()}`);
    await w.state.chat.asUser('add 1');
    calendar.release();
    await w.settled();
    expect(w.drafts).toHaveLength(1);
    expect(questions()).toEqual([]);
  });

  test('one that failed may be asked again', async () => {
    await w.write('add 1');
    w.slow.writing = async () => {
      throw new Error('no calendar');
    };
    await w.write(`yes ${w.code()}`);
    await w.write('add 1');
    expect(w.drafts).toHaveLength(2);
    expect(questions()).toHaveLength(1);
  });
});
