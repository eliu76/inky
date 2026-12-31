// The switch of reading email, the notice with its yes, and the record of it (R71.1, R72). Each
// test tries to have mail read without the yes, or to have something change with mail off.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { BLOCKS } from '../src/gate/blocks/index.ts';
import { consented } from '../src/gate/blocks/mail/consent.ts';
import { MailStore } from '../src/gate/blocks/mail/store.ts';
import { ActionLog } from '../src/gate/log.ts';
import { pageApi } from '../src/gate/page.ts';
import { parseSettings } from '../src/gate/settings.ts';
import { ADDRESS, example, mailGate, shipped, withMail } from './support/mail-gate.ts';

const NOTICE = [
  `Inky wants to read the mailbox ${ADDRESS} to find dates and bills.`,
  'It sends the subject, text and arrival date of each mail, and your time zone, to Anthropic, an AI company in the US.',
  'Anthropic keeps them up to 30 days, and up to 2 years if its safety check flags them.',
  'Its terms say that it does not train its models on them.',
  'Inky leaves out mail that looks like a sign-in code or password reset, but can miss some.',
  'A mail can be written to fool the AI. Then a suggestion is wrong or missing. Nothing is added without your yes.',
  'To end this, switch mail off in the settings and restart Inky. It then deletes its suggestions.',
].join('\n');
const LINES = /^ {2}(read_email|send_email_to_reader|add_event_from_email):.*\n/gm;
const ctx = { conversation: 'c' };

let w: ReturnType<typeof mailGate>;
beforeEach(() => {
  w = mailGate();
});
afterEach(() => w.remove());

const yes = () => consented(new MailStore(w.record, w.service), ADDRESS);
const asked = () => w.state.gate.openApprovals().map(({ proposal }) => proposal.action);

async function agree(): Promise<string> {
  await w.begin();
  const [answer] = await w.write(`yes ${w.code()}`);
  return answer!;
}

describe('the notice (R72.1)', () => {
  test('is sent alone, with a code, and nothing is read before the yes', async () => {
    w.boot();
    await w.begin();
    const code = w.code();
    expect(w.state.chat.sent).toEqual([
      `${NOTICE}\nReply "yes ${code}" or "no ${code}" within 15 minutes.`,
    ]);
    expect(yes()).toBe(false);
    expect(w.used).toEqual([]);
  });

  test('with the longest address it is still one question in one message', async () => {
    const label = 'a'.repeat(63);
    const longest = `${'a'.repeat(64)}@${label}.${label}.${'a'.repeat(57)}.com`;
    expect(longest).toHaveLength(254);
    w.settings(withMail(example, longest));
    w.boot();
    await w.begin();
    expect(w.state.chat.sent).toEqual([expect.stringContaining(longest)]);
    expect(asked()).toEqual(['read_email']);
  });

  test('its yes is saved sealed, and it is not asked again, also after a restart', async () => {
    w.boot();
    expect(await agree()).toContain('Saved.');
    expect(yes()).toBe(true);
    const saved = readFileSync(w.record, 'utf8');
    expect(saved).not.toContain(ADDRESS);
    expect(saved).not.toContain('notice');
    w.boot();
    await w.begin();
    expect(w.state.chat.sent).toEqual([]);
    expect(await w.write('mail')).toEqual([expect.stringContaining(ADDRESS)]);
    expect(asked()).toEqual([]);
  });

  test('expired: no yes, and "mail" brings it again', async () => {
    w.boot();
    await w.begin();
    const old = w.code();
    w.clock.advance(15 * 60_000);
    await w.write(`yes ${old}`);
    expect(yes()).toBe(false);
    await w.write('mail');
    expect(w.state.chat.sent.at(-1)).toContain(NOTICE);
    await w.write(`yes ${w.code()}`);
    expect(yes()).toBe(true);
  });

  test.each(['no', 'stop', 'restart'])('"%s" leaves no yes', async (how) => {
    w.boot();
    await w.begin();
    const code = w.code();
    if (how === 'no') await w.write(`no ${code}`);
    if (how === 'stop') await w.write('stop');
    if (how === 'restart') w.boot();
    await w.write(`yes ${code}`);
    expect(yes()).toBe(false);
  });

  test('"mail" while the question is open asks no second one', async () => {
    w.boot();
    await w.begin();
    expect(await w.write('mail')).toEqual([expect.stringContaining('already open')]);
    expect(asked()).toEqual(['read_email']);
  });

  test('another mailbox needs a new yes, also between question and answer', async () => {
    w.boot();
    await agree();
    w.settings(withMail(example, 'other@example.com'));
    w.boot();
    await w.begin();
    expect(w.state.chat.sent.at(-1)).toContain('other@example.com');
    const code = w.code();
    w.settings(withMail(example, 'third@example.com'));
    const [answer] = await w.write(`yes ${code}`);
    expect(answer).toContain('not saved');
    expect(consented(new MailStore(w.record, w.service), 'third@example.com')).toBe(false);
    expect(consented(new MailStore(w.record, w.service), 'other@example.com')).toBe(false);
  });

  test('another text of the notice needs a new yes', async () => {
    w.boot();
    await agree();
    const record = new MailStore(w.record, w.service);
    record.save({ ...record.load(), yes: { notice: '0'.repeat(64), at: 0 } });
    expect(yes()).toBe(false);
  });

  test('a damaged seal counts as no, and a new yes keeps the counts', async () => {
    w.boot();
    await agree();
    const file = JSON.parse(readFileSync(w.record, 'utf8'));
    writeFileSync(w.record, JSON.stringify({ ...file, next: 7, sentAt: [5], sealed: 'AAAA' }));
    expect(yes()).toBe(false);
    w.boot();
    await agree();
    expect(yes()).toBe(true);
    expect(new MailStore(w.record, w.service).load()).toMatchObject({ next: 7, sentAt: [5] });
  });

  test.each(['not json', '{}', '{"next":1,"sentAt":"none"}'])(
    'a record that cannot be read (%s) is left as it is, and nothing is asked',
    async (text) => {
      writeFileSync(w.record, text);
      w.boot();
      await w.begin();
      expect(w.state.chat.sent).toEqual([]);
      expect(await w.write('mail')).toEqual([expect.stringContaining('cannot read')]);
      expect(yes()).toBe(false);
      expect(readFileSync(w.record, 'utf8')).toBe(text);
    },
  );

  test('without a connection to mail, nothing is asked', async () => {
    w.boot({ mail: null });
    await w.begin();
    expect(w.state.chat.sent).toEqual([]);
    expect(await w.write('mail')).toEqual([expect.stringContaining('not connected')]);
  });

  test('a log that cannot be written sends nothing (R78.2)', async () => {
    w.boot();
    w.state.failLog = true;
    await w.begin();
    await w.write('mail');
    expect(w.state.chat.sent.join()).not.toContain('Anthropic');
  });

  test('while stopped nothing is asked', async () => {
    w.boot();
    w.state.gate.stop('user');
    await w.begin();
    expect(await w.write('mail')).toEqual([expect.stringContaining('stopped')]);
    expect(asked()).toEqual([]);
  });

  test.each(['forwarded', 'edited', 'group', 'asOtherAccount'] as const)(
    'a %s "mail" asks nothing',
    async (how) => {
      w.boot();
      await w.state.chat[how]('mail');
      await w.settled();
      expect(asked()).toEqual([]);
    },
  );

  test('the assistant has no operation for mail, on or off (R77.1)', async () => {
    const on = w.boot().listOperations();
    w.settings(example);
    expect(w.boot().listOperations()).toEqual(on);
  });
});

describe('without the policy lines, the tab (R72)', () => {
  const tab = () => w.state.gate.tabs().find(({ title }) => title === 'Mail')!.lines;
  const refused = () => w.policy(shipped.replace(LINES, ''));

  test('does not say to send "mail", which would refuse', () => {
    refused();
    w.boot();
    const lines = tab()!.join('\n');
    expect(lines).toContain('The policy does not allow reading email');
    expect(lines).not.toContain('Send "mail"');
  });

  test('nor for damaged records', () => {
    refused();
    writeFileSync(w.record, '{"next":1,"sentAt":[],"sealed":"AAAA"}');
    w.boot();
    const lines = tab()!.join('\n');
    expect(lines).toContain('cannot read its mail records');
    expect(lines).toContain('The policy does not allow reading email');
    expect(lines).not.toContain('Send "mail"');
  });
});

describe('what the chat, the log and the page say of the answer', () => {
  const read = `Permission to read the mailbox ${ADDRESS}`;

  /** The page's rows about this action, from the entries written to a log as the gate's are. */
  function rows() {
    const logPath = `${w.folder}/actions.jsonl`;
    const log = new ActionLog(logPath, w.clock);
    w.entries.forEach((entry) => log.write(entry));
    const page = pageApi({
      clock: w.clock,
      gate: w.state.gate,
      config: w,
      logPath,
      logFailing: () => false,
      toolLimit: () => undefined,
    });
    const { actions } = page.view(true);
    if (!actions.ok) throw new Error(actions.say);
    return actions.value.rows.map(({ label, what, note }) => [label, what, note]);
  }
  const last = () => w.entries.filter(({ action }) => action === 'read_email').at(-1);

  test('a saved yes is done everywhere, and the assistant gets nothing of it', async () => {
    w.boot();
    expect(await agree()).toBe(
      `Done: ${read}.\nSaved. Inky reads mail that arrives from now on, while you have its page open.`,
    );
    expect(last()).toMatchObject({ decision: 'result', rule: 'ok', result: 'ok' });
    expect(rows()).toEqual([['Done', 'Read your mail', '']]);
    const day = { from: '2026-03-09T00:00:00-07:00', to: '2026-03-10T00:00:00-07:00' };
    const answer = await w.state.gate.handle('list_events', day, ctx);
    expect(answer).toMatchObject({ status: 'ok' });
    expect(JSON.stringify(answer)).not.toMatch(/mail|Saved/);
  });

  test('the rounds that follow the yes are not listed', async () => {
    w.boot();
    await agree();
    const round = { actionId: 'round', action: 'read_email' };
    w.entries.push({ ...round, decision: 'allow', rule: 'read_email' });
    w.entries.push({ ...round, decision: 'result', rule: 'ok', result: 'ok' });
    expect(rows()).toEqual([['Done', 'Read your mail', '']]);
  });

  test('"no" is declined everywhere', async () => {
    w.boot();
    await w.begin();
    expect(await w.write(`no ${w.code()}`)).toEqual([`Declined: ${read}. Nothing was changed.`]);
    expect(last()).toMatchObject({ decision: 'declined' });
    expect(rows()).toEqual([['Declined', 'Read your mail', '']]);
  });

  test('a question that expired is expired everywhere', async () => {
    w.boot();
    await w.begin();
    const code = w.code();
    w.clock.advance(15 * 60_000);
    expect(await w.write(`yes ${code}`)).toEqual([
      `That question has expired: ${read}. Nothing was changed.`,
    ]);
    expect(rows()).toEqual([['Expired', 'Read your mail', '']]);
    expect(yes()).toBe(false);
  });

  test.each([
    [
      'cannot be written',
      () => {
        w.service.seal = () => {
          throw new Error('disk full');
        };
      },
    ],
    ['cannot be read', () => writeFileSync(w.record, 'not json')],
  ])('a yes whose record %s is not done anywhere', async (_, breakIt) => {
    w.boot();
    await w.begin();
    breakIt();
    const [answer] = await w.write(`yes ${w.code()}`);
    expect(answer).toBe(
      `${read}: Inky could not read or write its mail records. Your yes was not saved.`,
    );
    expect(last()).toMatchObject({ rule: 'failed', result: 'internal_error' });
    expect(rows()).toEqual([['Failed', 'Read your mail', 'Something went wrong inside Inky.']]);
    expect(yes()).toBe(false);
  });

  test('a yes to another mailbox than the settings now name is not done anywhere', async () => {
    w.boot();
    await w.begin();
    w.settings(withMail(example, 'other@example.com'));
    const [answer] = await w.write(`yes ${w.code()}`);
    expect(answer).toContain('not saved');
    expect(rows()).toEqual([['Refused', 'Read your mail', 'Inky refused it.']]);
  });
});

describe('a start while stopped', () => {
  const notices = () => w.state.chat.sent.filter((text) => text.includes(NOTICE));

  test('the notice comes once after "start", and not at the next one', async () => {
    w.boot();
    w.state.gate.stop('user');
    w.boot();
    await w.begin();
    expect(w.state.chat.sent).toEqual([]);
    // After such a restart the first "start" only asks for another.
    for (const answer of [0, 1]) {
      w.clock.advance(1000);
      await w.write('start');
      expect(notices()).toHaveLength(answer);
    }
    await w.write('stop');
    w.clock.advance(1000);
    await w.write('start');
    expect(notices()).toHaveLength(1);
    expect(asked()).toEqual([]);
  });

  test('a notice already asked is not asked again by "start"', async () => {
    w.boot();
    await w.begin();
    await w.write('stop');
    w.clock.advance(1000);
    await w.write('start');
    expect(w.state.gate.stopped).toBe(false);
    expect(notices()).toHaveLength(1);
    expect(asked()).toEqual([]);
  });
});

describe('the policy lines (R72, R78.2)', () => {
  const older = shipped.replace(LINES, '');

  test('an older policy goes on working, and refuses mail that is on', async () => {
    expect(older).not.toContain('email');
    w.policy(older);
    w.boot();
    await w.begin();
    expect(w.state.chat.sent).toEqual([]);
    expect(w.said).toEqual([expect.stringContaining('does not allow reading email')]);
    expect(await w.write('mail')).toEqual([expect.stringContaining('does not allow')]);
    expect(asked()).toEqual([]);
    const day = { from: '2026-03-09T00:00:00-07:00', to: '2026-03-10T00:00:00-07:00' };
    expect(await w.state.gate.handle('list_events', day, ctx)).toMatchObject({ status: 'ok' });
  });

  test.each(['read_email', 'send_email_to_reader'])(
    '"%s" removed or not "allow": not asked, and an open question saves nothing',
    async (action) => {
      w.boot();
      await w.begin();
      const code = w.code();
      w.policy(shipped.replace(new RegExp(`(${action}:) allow`), '$1 ask'));
      expect((await w.write(`yes ${code}`))[0]).toContain('does not allow');
      expect(yes()).toBe(false);
      w.policy(shipped.replace(new RegExp(`^ {2}${action}:.*\\n`, 'm'), ''));
      await w.write('mail');
      expect(asked()).toEqual([]);
    },
  );
});

describe('with mail off (R71.1)', () => {
  beforeEach(() => w.settings(example));

  test('nothing is asked or read, and "mail" is any other message', async () => {
    w.boot();
    await w.begin();
    w.state.gate.lookTabs(true);
    expect(w.state.chat.sent).toEqual([]);
    expect(await w.write('mail')).toEqual(await w.write('hello'));
    expect(w.entries.map(({ action }) => action)).not.toContain('read_email');
    expect(existsSync(w.record)).toBe(false);
    expect(w.used).toEqual([]);
    expect(w.said).toEqual([]);
  });

  test('the page has no tab "Mail", also not as one that is switched off', () => {
    w.boot();
    const titles = () => [...w.state.gate.tabs().map(({ title }) => title)];
    expect(titles()).not.toContain('Mail');
    expect(w.state.gate.offTabs()).not.toContain('Mail');
    const page = pageApi({
      clock: w.clock,
      gate: w.state.gate,
      config: w,
      logPath: `${w.folder}/actions.jsonl`,
      logFailing: () => false,
      toolLimit: () => undefined,
    });
    expect(JSON.stringify(page.view(true))).not.toMatch(/mail/i);
  });

  test('get_policy shows none of the three lines', async () => {
    w.boot();
    const answer = await w.state.gate.handle('get_policy', {}, ctx);
    expect(answer).toMatchObject({ status: 'ok' });
    expect(JSON.stringify(answer)).not.toContain('email');
  });

  test('switched off deletes the yes and all but the counts, without a key', async () => {
    w.settings(withMail());
    w.boot();
    await agree();
    const record = new MailStore(w.record, w.service);
    record.save({ ...record.load(), next: 9, sentAt: [1, 2], mails: { a: 'done' } });
    w.settings(example);
    w.boot({ mail: null });
    expect(JSON.parse(readFileSync(w.record, 'utf8'))).toEqual({ next: 9, sentAt: [1, 2] });
  });

  test('settings that are invalid delete nothing', async () => {
    w.settings(withMail());
    w.boot();
    await agree();
    const before = readFileSync(w.record, 'utf8');
    w.settings(`${example}\nmail: { address: nobody }\n`);
    w.boot();
    expect(readFileSync(w.record, 'utf8')).toBe(before);
  });
});

describe('the switch', () => {
  test.each([
    'mail: {}',
    'mail: { address: Inky }',
    'mail: { address: a@example.com, other: 1 }',
    'mail: true',
  ])('%s makes the settings invalid', (line) => {
    expect(parseSettings(`${example}\n${line}\n`)).toMatchObject({ ok: false });
  });

  test('on: the gate still names what it changes as before', () => {
    const gate = w.boot();
    expect(gate.noun).toBe('your calendar');
    expect(gate.tabs().map(({ title }) => title)).toContain('Mail');
    expect(BLOCKS.map(({ name }) => name)).toContain('mail');
  });

  test('closing the gate closes the connection to mail', () => {
    w.boot().close();
    expect(w.used).toEqual(['box closed', 'reader closed']);
  });
});
