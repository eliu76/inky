// Reading email put together: the gate with the real connections, against the imitations on this
// computer. Each test tries to have something of mail built, sent or shown that must not be.

import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { FakeGmailMcp, MAIL_ADDRESS, MAIL_CREDENTIALS } from '../fakes/gmail-mcp.ts';
import { FakeMailbox } from '../fakes/mail.ts';
import { held, json } from '../fakes/mcp-server.ts';
import { FAKE_API_KEY, FakeReaderApi, message } from '../fakes/reader-api.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { ChatRoute } from '../src/gate/chat.ts';
import { connectGate } from '../src/gate/connect.ts';
import { ActionLog } from '../src/gate/log.ts';
import { pageApi } from '../src/gate/page.ts';
import { StopState } from '../src/gate/stop.ts';
import { saveSecrets } from '../src/mail/secrets.ts';
import { example, gateFolder } from './support/gate-folder.ts';
import { withMail } from './support/mail-gate.ts';
import { inPlace } from './support/tool-limit.ts';

const SECRETS = { ...MAIL_CREDENTIALS, apiKey: FAKE_API_KEY };
const BILL = {
  kind: 'bill',
  date: '2026-03-20',
  start: null,
  end: null,
  amount: '64.00',
  currency: 'USD',
  otherZone: false,
  words: '$64.00 is due on March 20',
};

let paths: ReturnType<typeof gateFolder>;
let keys: string;
let clock: FakeClock;
let mailbox: FakeMailbox;
let gmail: FakeGmailMcp;
let reader: FakeReaderApi;
let said: string[];

beforeEach(async () => {
  paths = gateFolder('mail-connect', withMail(example, MAIL_ADDRESS));
  keys = join(paths.folder, 'keys');
  clock = new FakeClock();
  mailbox = new FakeMailbox(clock);
  gmail = await FakeGmailMcp.start(mailbox);
  reader = await FakeReaderApi.start();
  said = [];
});
afterEach(async () => {
  await gmail.close();
  await reader.close();
  rmSync(paths.folder, { recursive: true, force: true });
});

const save = () => saveSecrets(paths.folder, keys, SECRETS);
const sent = () => gmail.refreshes.length + gmail.requests.length + reader.requests.length;

function boot({ fakes = true } = {}) {
  const guard = new CalendarGuard(new StopState(paths.stopPath, clock));
  const asked = vi.spyOn(guard, 'beforeRequest');
  const logPath = join(paths.folder, 'actions.jsonl');
  const log = new ActionLog(logPath, clock);
  const chat = new FakeChat({ clock });
  const gate = connectGate({
    clock,
    log,
    guard,
    config: paths,
    undoPath: join(paths.folder, 'undo.json'),
    toolLimit: inPlace,
    connector: (_, beforeRequest) => new FakeCalendar({ beforeRequest }),
    chat: true,
    keyFolder: keys,
    say: (line) => said.push(line),
    ...(fakes ? { mailTestPorts: { gmail: portOf(gmail.url), reader: portOf(reader.url) } } : {}),
  });
  const route = new ChatRoute({ gate, port: chat, clock, log, settingsPath: paths.settingsPath });
  const settled = async () => {
    await route.idle();
    await gate.idle();
    await route.idle();
  };
  const write = async (text: string) => {
    const from = chat.sent.length;
    await chat.asUser(text);
    await settled();
    return chat.sent.slice(from);
  };
  const agree = async () => {
    gate.begin();
    await settled();
    const answer = await write(`yes ${gate.openApprovals().at(-1)!.code}`);
    clock.advance(60_000);
    return answer[0]!;
  };
  const look = async () => {
    gate.lookTabs(true);
    await settled();
  };
  const page = pageApi({
    clock,
    gate,
    config: paths,
    logPath,
    logFailing: () => false,
    toolLimit: () => undefined,
  });
  const rows = () => {
    const { actions } = page.view(false);
    if (!actions.ok) throw new Error(actions.say);
    return actions.value.rows.map(({ label, what }) => `${label}: ${what}`);
  };
  const tab = () =>
    gate
      .tabs()
      .find(({ title }) => title === 'Mail')
      ?.lines?.join('\n');
  return { gate, chat, asked, write, agree, look, settled, rows, tab };
}
const portOf = (url: string) => Number(new URL(url).port);

const bill = () =>
  mailbox.add({ subject: 'Your bill', text: `Your bill of ${BILL.words}.`, fromName: 'Water' });
const answer = () =>
  reader.next((response) => json(response, message(JSON.stringify({ findings: [BILL] }))));

describe('connected', () => {
  test('reads after the yes, through the guard, and the page says only what was agreed', async () => {
    save();
    const w = boot();
    expect(await w.agree()).toContain('Done: Permission to read the mailbox');
    expect(sent()).toBe(0);
    bill();
    answer();
    await w.look();
    expect(reader.requests).toHaveLength(1);
    expect(w.tab()).toContain('64.00 USD');
    const kinds = w.asked.mock.calls.map(([kind]) => kind);
    expect(kinds).toHaveLength(sent());
    expect(new Set(kinds)).toEqual(new Set(['token_refresh', 'not_calendar']));
    // The yes is listed; the rounds are not, the sending is.
    expect(w.rows()).toEqual(['Done: Read your mail', 'Done: Send a mail to the AI service']);
    expect(said).toEqual([]);
    w.gate.close();
  });

  test('"stop" while the token is fetched: no tool is called', async () => {
    save();
    const w = boot();
    await w.agree();
    bill();
    const slow = held();
    gmail.nextToken(slow.answer);
    w.gate.lookTabs(true);
    await slow.arrived;
    w.gate.stop('user');
    slow.release();
    await w.settled();
    expect(gmail.requests).toEqual([]);
    expect(reader.requests).toEqual([]);
    w.gate.close();
  });

  test('a test with a fake calendar and no fake mail servers reaches no service', async () => {
    save();
    const w = boot({ fakes: false });
    expect(await w.write('mail')).toEqual([expect.stringContaining('not connected')]);
    expect(w.asked).not.toHaveBeenCalled();
  });
});

describe('not connected', () => {
  test('mail off: nothing is built, no key folder is made or looked at', async () => {
    save();
    rmSync(keys, { recursive: true });
    writeFileSync(paths.settingsPath, example);
    const w = boot();
    w.gate.begin();
    await w.look();
    expect(w.chat.sent).toEqual([]);
    expect(said).toEqual([]);
    expect(existsSync(keys)).toBe(false);
    expect(sent()).toBe(0);
  });

  test.each<[string, () => void, string]>([
    ['no secrets', () => {}, 'there is no Google client ID, Google client secret'],
    [
      'the key refused',
      () => {
        save();
        chmodSync(join(keys, 'key'), 0o644);
      },
      'others can use',
    ],
    [
      'the key gone',
      () => {
        save();
        rmSync(join(keys, 'key'));
      },
      'is gone',
    ],
  ])('%s: says so, sends nothing, and the rest works', async (_, set, words) => {
    set();
    const w = boot();
    w.gate.begin();
    await w.look();
    expect(said).toEqual([expect.stringMatching(/^Mail is not connected, so none is read: /)]);
    expect(said[0]).toContain(words);
    for (const value of Object.values(SECRETS)) expect(said[0]).not.toContain(value);
    expect(await w.write('mail')).toEqual([expect.stringContaining('not connected')]);
    expect(w.tab()).toContain('not connected');
    const day = { from: '2026-03-09T00:00:00-07:00', to: '2026-03-10T00:00:00-07:00' };
    expect(await w.gate.handle('list_events', day, { conversation: 'c' })).toMatchObject({
      status: 'ok',
    });
    expect(sent()).toBe(0);
  });
});

describe('a mail record with a damaged outer part', () => {
  const record = () => join(paths.folder, 'mail.json');

  test.each(['not json', '{"next":3,"sentAt":[1],"seal'])(
    '(%s) stays while mail is on, and the tab says how to repair it',
    async (text) => {
      save();
      writeFileSync(record(), text);
      const w = boot();
      w.gate.begin();
      await w.look();
      expect(w.tab()).toContain('To repair');
      expect(readFileSync(record(), 'utf8')).toBe(text);
    },
  );

  test('switching mail off deletes it, and the day’s 20 count as used', async () => {
    save();
    writeFileSync(record(), 'cut off');
    writeFileSync(paths.settingsPath, example);
    boot();
    const { sentAt, ...rest } = JSON.parse(readFileSync(record(), 'utf8'));
    expect(rest).toEqual({ next: 1 });
    expect(sentAt).toEqual(Array(20).fill(clock.now().getTime()));

    writeFileSync(paths.settingsPath, withMail(example, MAIL_ADDRESS));
    const w = boot();
    await w.agree();
    bill();
    await w.look();
    expect(reader.requests).toEqual([]);
    expect(w.tab()).toContain('the limit of 20 mails in 24 hours is reached');
    clock.advance(24 * 60 * 60_000);
    answer();
    await w.look();
    expect(reader.requests).toHaveLength(1);
  });
});
