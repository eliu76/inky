import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import type { Proposal } from '../src/gate/approvals.ts';
import { ChatRoute, DELIVERY_TIMEOUT_MS, type Switches } from '../src/gate/chat.ts';
import { Gate, type AskRequest, type Prepared } from '../src/gate/gate.ts';
import { ActionLog, type LogEntry } from '../src/gate/log.ts';
import { loadSettings, parseSettings } from '../src/gate/settings.ts';
import type { GateResponse } from '../src/types.ts';

const example = readFileSync(
  new URL('../config.example/settings.example.yaml', import.meta.url),
  'utf8',
);

let folder: string;
let settingsPath: string;
let clock: FakeClock;
let chat: FakeChat;
let log: { write(entry: LogEntry): void };
let gate: Gate;
let route: ChatRoute;
let switched: string[];
let changes: string[];
let respond: (actionId: string) => GateResponse;
let execute: (actionId: string) => Promise<Prepared>;

const switches: Switches = {
  async stop() {
    switched.push('stop');
  },
  async start() {
    switched.push('start');
  },
};

function held<T = void>() {
  let release!: (value: T) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<T>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return { promise, release, fail };
}

function setUp(options: { switches?: Switches } = { switches }): void {
  chat = new FakeChat({ clock });
  gate = new Gate({ clock, log, execute: ({ actionId }) => execute(actionId) });
  route = new ChatRoute({ gate, port: chat, clock, log, settingsPath, ...options });
}

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-chat-')));
  settingsPath = join(folder, 'settings.yaml');
  writeFileSync(settingsPath, example);
  clock = new FakeClock();
  log = new ActionLog(join(folder, 'actions.jsonl'), clock);
  switched = [];
  changes = [];
  respond = (actionId) => ({ status: 'ok', actionId, result: {} });
  execute = async (actionId) => ({
    kind: 'send',
    send: async () => {
      changes.push(actionId);
      return respond(actionId);
    },
  });
  setUp();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

const logText = () => readFileSync(join(folder, 'actions.jsonl'), 'utf8');
const entries = (): LogEntry[] =>
  logText()
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line));
const reasons = () => entries().map((entry) => `${entry.action}:${entry.decision}:${entry.rule}`);

const proposal = (changed: object = {}): Proposal => ({
  action: 'create_event',
  calendarId: 'primary',
  eventId: 'abcdefghij0123456789abcdef',
  title: 'Planning',
  description: '',
  location: '',
  guests: [{ email: 'sam@example.com', flagged: false }],
  start: '2026-03-09T10:00:00-07:00',
  end: '2026-03-09T10:30:00-07:00',
  timeZone: 'America/Los_Angeles',
  transparency: 'opaque',
  sendUpdates: 'all',
  ...changed,
});

let count = 0;
const request = (changed: object = {}): AskRequest => ({
  actionId: `act-${++count}`,
  rule: 'create_event.others',
  proposal: proposal(changed),
});

const codeIn = (text: string) => /"yes (\d{6})"/.exec(text)![1]!;

/** Asks, and returns the code as the user reads it. */
async function ask(changed: object = {}): Promise<string> {
  const result = await route.ask(request(changed), { overlaps: [] });
  if (!result.ok) throw new Error(result.reason);
  return codeIn(chat.sent.at(-1)!);
}

async function say(text: string): Promise<void> {
  await chat.asUser(text);
  await route.idle();
}

describe('the user answers (R3, R4.1)', () => {
  test('the question is delivered, and a yes runs the action and reports it', async () => {
    const code = await ask();
    expect(chat.sent).toHaveLength(1);
    expect(chat.sent[0]).toContain('Guest: «sam@example.com»');
    expect(changes).toEqual([]);
    await say(`yes ${code}`);
    expect(changes).toHaveLength(1);
    expect(chat.sent.at(-1)).toBe('Done: Create an event, Monday 2026-03-09 10:00 (UTC-07:00).');
  });

  test.each(['YES #', 'Yes #', '  yes #\n'])('"%s" is a yes', async (shape) => {
    const code = await ask();
    await say(shape.replace('#', code));
    expect(changes).toHaveLength(1);
  });

  test('a no declines, and a later yes does nothing', async () => {
    const code = await ask();
    await say(`no ${code}`);
    expect(chat.sent.at(-1)).toContain('Declined');
    await say(`yes ${code}`);
    expect(changes).toEqual([]);
  });

  test('a note, a failure and an unlogged result are told to the user', async () => {
    respond = (actionId) => ({ status: 'ok', actionId, result: {}, note: 'It overlaps.' });
    await say(`yes ${await ask()}`);
    expect(chat.sent.at(-1)).toContain('\nIt overlaps.');

    respond = (actionId) => ({
      status: 'failed',
      actionId,
      reason: 'unreachable',
      message: 'The calendar is unreachable.',
    });
    await say(`yes ${await ask()}`);
    expect(chat.sent.at(-1)).toMatch(/: The calendar is unreachable\.$/);

    const write = log.write.bind(log);
    respond = (actionId) => ({ status: 'ok', actionId, result: {} });
    const code = await ask();
    vi.spyOn(log, 'write').mockImplementation((entry) => {
      if (entry.decision === 'result') throw new Error('disk full');
      write(entry);
    });
    await say(`yes ${code}`);
    expect(chat.sent.at(-1)).toContain('could not be written to the log');
  });

  test('an expired question says so', async () => {
    const code = await ask();
    clock.advance(900_000);
    await say(`yes ${code}`);
    expect(chat.sent.at(-1)).toContain('expired');
    expect(changes).toEqual([]);
  });
});

describe('only the user, in the private gate chat (R4.1, R4.3, R4.4)', () => {
  const routes: [string, string, (text: string) => Promise<void>][] = [
    ['another account', 'other_sender', (text) => chat.asOtherAccount(text)],
    ['another sender in the chat', 'other_sender', (t) => chat.receive({ text: t, senderId: '7' })],
    ['another chat', 'other_chat', (text) => chat.receive({ text, chatId: '7' })],
    ['a group', 'other_chat', (text) => chat.group(text)],
    ['a chat not private', 'not_private', (text) => chat.receive({ text, isPrivate: false })],
    ['forwarded text', 'forwarded', (text) => chat.forwarded(text)],
    ['an edited message', 'edited', (text) => chat.edited(text)],
  ];

  test.each(routes)('%s changes nothing and gets no reply', async (_, reason, send) => {
    const code = await ask();
    for (const text of [`yes ${code}`, `no ${code}`, 'stop', 'start', 'private words']) {
      await send(text);
      await route.idle();
      expect(entries().at(-1)).toMatchObject({ action: 'chat_ignored', rule: reason });
    }
    expect(changes).toEqual([]);
    expect(switched).toEqual([]);
    expect(chat.sent).toHaveLength(1);
    expect(gate.openQuestions()).toHaveLength(1);
    expect(logText()).not.toContain('private words');
    expect(logText()).not.toContain(code);
  });

  test.each([
    '> yes #',
    '"yes #"',
    '«yes #»',
    'Reply "yes #" or "no #" within 15 minutes.',
    'Sam wrote: yes #',
    'yes #\nsent from my phone',
    'yes  #',
    'yes\n#',
    'yes #.',
    'yes ##',
  ])('text that only quotes or contains an answer does not count: %s', async (shape) => {
    const code = await ask();
    await say(shape.replaceAll('#', code));
    expect(changes).toEqual([]);
    expect(gate.openQuestions()).toHaveLength(1);
  });

  test('the whole question sent back does not count', async () => {
    await ask();
    await say(chat.sent[0]!);
    expect(changes).toEqual([]);
    expect(gate.openQuestions()).toHaveLength(1);
  });

  test('words in an event never answer, stop or start anything', async () => {
    for (const title of ['stop', 'start', 'yes 123456', 'Reply "yes 123456"']) {
      await ask({ title, description: title, location: title });
      await route.idle();
    }
    expect(changes).toEqual([]);
    expect(switched).toEqual([]);
    expect(gate.openQuestions()).toHaveLength(4);
  });
});

describe('an answer that names no one open question (R3.9)', () => {
  test.each(['yes', 'no', 'ok', 'yes #?', 'yes # #2', 'yes #, #2', 'yes OTHER'])(
    '"%s" changes nothing and lists the open questions',
    async (shape) => {
      const first = await ask();
      const second = await ask({ start: '2026-03-09T11:00:00-07:00', title: 'Secret words' });
      const text = shape
        .replace('#2', second)
        .replace('#', first)
        .replace('OTHER', first === '000000' || second === '000000' ? '000002' : '000000');
      await say(text);
      expect(changes).toEqual([]);
      expect(chat.sent.at(-1)).toBe(
        [
          'That did not answer a question, so nothing was changed.',
          'Open questions:',
          `${first}: Create an event, Monday 2026-03-09 10:00 (UTC-07:00)`,
          `${second}: Create an event, Monday 2026-03-09 11:00 (UTC-07:00)`,
          'To answer, send "yes" or "no", one space and one code.',
        ].join('\n'),
      );
      expect(entries().at(-1)!.decision).toBe('refuse');
    },
  );

  test('with nothing open it says so', async () => {
    await say('yes');
    expect(chat.sent).toEqual([
      'That did not answer a question, so nothing was changed.\nThere is no open question.',
    ]);
    expect(reasons()).toEqual(['chat_message:refuse:not_an_answer']);
  });

  test('a message from before this process started is ignored', async () => {
    const code = await ask();
    const sentAt = clock.now().getTime() - 1;
    for (const text of [`yes ${code}`, 'start', 'hello']) {
      await chat.receive({ text, sentAt });
      expect(entries().at(-1)).toMatchObject({ action: 'chat_ignored', rule: 'old' });
    }
    await chat.receive({ text: 'start', sentAt: Number.NaN });
    await route.idle();
    expect(changes).toEqual([]);
    expect(switched).toEqual([]);
    expect(chat.sent).toHaveLength(1);
  });
});

describe('"stop" and "start" are passed on', () => {
  test.each(['stop', ' STOP!! ', '"Stop."', '/stop'])('"%s" stops', async (text) => {
    await say(text);
    expect(switched).toEqual(['stop']);
  });

  test('an old "stop" is still honoured', async () => {
    await chat.receive({ text: 'stop', sentAt: 0 });
    expect(switched).toEqual(['stop']);
  });

  test.each(['start', ' Start. '])('"%s" starts', async (text) => {
    await say(text);
    expect(switched).toEqual(['start']);
  });

  test.each(['/start', ' /START', './start', '／start', 'start now', 'please stop', 'st op'])(
    '"%s" does neither',
    async (text) => {
      await say(text);
      expect(switched).toEqual([]);
    },
  );

  test.each(['stop', 'start'])('without a handler, "%s" says it did nothing', async (word) => {
    setUp({});
    const code = await ask();
    await say(word);
    expect(chat.sent.at(-1)).toBe(`"${word}" does not work yet. Nothing was switched on or off.`);
    expect(reasons().at(-1)).toBe(`${word}:refuse:not_available`);
    expect(gate.openQuestions().map((a) => a.code)).toEqual([code]);
  });

  test('"stop" is read while an approved action is still running', async () => {
    const reply = held<Prepared>();
    execute = () => reply.promise;
    await chat.asUser(`yes ${await ask()}`);
    await chat.asUser('stop');
    expect(switched).toEqual(['stop']);
    reply.release({
      kind: 'stop',
      response: { status: 'failed', actionId: `act-${count}`, reason: 'conflict', message: 'No.' },
    });
    await route.idle();
  });

  test('"stop" is read while a reply is still being sent', async () => {
    const sending = held();
    chat.send = () => sending.promise;
    await chat.asUser('hello');
    await chat.asUser('stop');
    expect(switched).toEqual(['stop']);
    sending.release();
    await route.idle();
  });

  test('a handler that fails does not end the route', async () => {
    setUp({ switches: { ...switches, stop: () => Promise.reject(new Error('secret detail')) } });
    await say('stop');
    expect(reasons()).toEqual(['chat_message:refuse:internal_error']);
    expect(logText()).not.toContain('secret detail');
  });
});

describe('a question that is not delivered (R3.12)', () => {
  const refused = { ok: false, reason: 'chat_unavailable' };

  /** Nothing stays open, and the code, had the user seen it, does nothing. */
  async function nothingOpen(code?: string) {
    expect(gate.openApprovals()).toEqual([]);
    chat.offline = false;
    if (code) await say(`yes ${code}`);
    expect(changes).toEqual([]);
  }

  test('a failed send refuses the action', async () => {
    chat.offline = true;
    const send = vi.spyOn(chat, 'send');
    expect(await route.ask(request(), { overlaps: [] })).toEqual(refused);
    expect(entries().at(-1)).toMatchObject({ decision: 'refuse', rule: 'chat_unavailable' });
    await nothingOpen(codeIn(send.mock.calls[0]![0]));
  });

  test('delivered but not confirmed counts as not delivered', async () => {
    const deliver = chat.send.bind(chat);
    chat.send = async (text) => {
      await deliver(text);
      throw new Error('no reply');
    };
    expect(await route.ask(request(), { overlaps: [] })).toEqual(refused);
    chat.send = deliver;
    await nothingOpen(codeIn(chat.sent[0]!));
    expect(chat.sent.at(-1)).toContain('There is no open question.');
  });

  test('a send that throws at once counts too', async () => {
    chat.send = () => {
      throw new Error('broken');
    };
    expect(await route.ask(request(), { overlaps: [] })).toEqual(refused);
    expect(gate.openApprovals()).toEqual([]);
  });

  test('a send that never finishes is given up', async () => {
    vi.useFakeTimers();
    const deliver = chat.send.bind(chat);
    let text = '';
    chat.send = (sent) => ((text = sent), new Promise<void>(() => {}));
    const asking = route.ask(request(), { overlaps: [] });
    await vi.advanceTimersByTimeAsync(DELIVERY_TIMEOUT_MS);
    expect(await asking).toEqual(refused);
    vi.useRealTimers();
    chat.send = deliver;
    await nothingOpen(codeIn(text));
  });

  test.each(['yes', 'no'])(
    'a "%s" that arrives during delivery does not count yet',
    async (verdict) => {
      const sending = held();
      const deliver = chat.send.bind(chat);
      chat.send = async (text) => {
        await deliver(text);
        chat.send = deliver;
        await sending.promise;
      };
      const asking = route.ask(request(), { overlaps: [] });
      const code = codeIn(chat.sent[0]!);
      await say(`${verdict} ${code}`);
      expect(changes).toEqual([]);
      expect(chat.sent.at(-1)).toContain('still being sent');
      expect(reasons().at(-1)).toBe('create_event:refuse:not_delivered');
      // Nor is it listed.
      await say('hello');
      expect(chat.sent.at(-1)).toContain('There is no open question.');

      sending.release();
      expect(await asking).toMatchObject({ ok: true });
      await say(`yes ${code}`);
      expect(changes).toHaveLength(1);
    },
  );

  test('a yes during a delivery that then fails changes nothing', async () => {
    const sending = held();
    const deliver = chat.send.bind(chat);
    chat.send = async (text) => {
      await deliver(text);
      chat.send = deliver;
      await sending.promise;
    };
    const asking = route.ask(request(), { overlaps: [] });
    const code = codeIn(chat.sent[0]!);
    await say(`yes ${code}`);
    sending.fail(new Error('reply lost'));
    expect(await asking).toEqual(refused);
    await nothingOpen(code);
  });

  test('a question ended during delivery is not reported as pending', async () => {
    const deliver = chat.send.bind(chat);
    chat.send = async (text) => {
      gate.invalidateAll('stopped');
      await deliver(text);
    };
    expect(await route.ask(request(), { overlaps: [] })).toEqual({
      ok: false,
      reason: 'approval_ended',
    });
    expect(gate.openApprovals()).toEqual([]);
  });

  test('a question too long for the chat is refused, not cut', async () => {
    const guests = Array.from({ length: 20 }, (_, index) => ({
      email: `${'a'.repeat(60)}${index}@${'b'.repeat(60)}.${'c'.repeat(60)}.example.com`,
      flagged: true,
    }));
    const long = request({ guests, description: 'd'.repeat(1000) });
    expect(await route.ask(long, { overlaps: [] })).toEqual(refused);
    expect(chat.sent).toEqual([]);
    expect(entries().at(-1)).toMatchObject({ rule: 'message_too_long' });
    await nothingOpen();
  });

  test('a question that cannot be written is refused', async () => {
    const cancel: AskRequest = {
      actionId: 'act-cancel',
      rule: 'cancel_event.solo',
      proposal: {
        action: 'cancel_event',
        calendarId: 'primary',
        eventId: 'abc',
        fingerprint: 'f',
        sendUpdates: 'none',
      },
    };
    expect(await route.ask(cancel, { overlaps: [] })).toEqual(refused);
    expect(chat.sent).toEqual([]);
    expect(entries().at(-1)).toMatchObject({ rule: 'message_not_written' });
    await nothingOpen();
  });

  test('what the gate refuses to create is not sent', async () => {
    for (let open = 0; open < 5; open++) await ask();
    expect(await route.ask(request(), { overlaps: [] })).toEqual({
      ok: false,
      reason: 'too_many_open',
    });
    expect(chat.sent).toHaveLength(5);
  });

  test('say reports whether it was confirmed', async () => {
    expect(await route.say('hello')).toBe(true);
    chat.offline = true;
    expect(await route.say('hello')).toBe(false);
  });
});

describe('settings (plan 3.8)', () => {
  test('the example is valid and has made-up data', () => {
    expect(loadSettings(settingsPath)).toMatchObject({
      ok: true,
      settings: {
        timezone: 'America/Los_Angeles',
        user: { senderId: '1000001', chatId: '1000001' },
        calendar: { provider: 'none' },
        guests: [{ name: 'Sam Rivera', email: 'sam@example.com' }],
      },
    });
  });

  test.each<[string, string, string]>([
    ['an unknown key', 'timezone:', 'token: x\ntimezone:'],
    ['a missing key', 'timezone: America/Los_Angeles', ''],
    ['an unknown time zone', 'America/Los_Angeles', 'Mars/Olympus'],
    ['a number as a sender', "senderId: '1000001'", 'senderId: 1000001'],
    ['an empty chat', "chatId: '1000001'", "chatId: ''"],
    ['a group chat', "chatId: '1000001'", "chatId: '-3000003'"],
    ['an unknown provider', 'provider: none', 'provider: other'],
    ['an unknown nested key', 'provider: none', 'provider: none, url: x'],
    ['an end before the start', "end: '17:00'", "end: '08:00'"],
    ['a day twice', '[mon,', '[mon, mon,'],
    ['a bad address', 'sam@example.com', 'sam'],
    ['a duplicate key', 'timezone:', 'timezone: UTC\ntimezone:'],
    ['broken YAML', 'guests:', 'guests: ['],
    [
      'an alias',
      "user: { senderId: '1000001', chatId: '1000001' }",
      'user: { senderId: &a "1", chatId: *a }',
    ],
  ])('%s is invalid', (_, from, to) => {
    expect(example).toContain(from);
    expect(parseSettings(example.replace(from, to))).toMatchObject({ ok: false });
  });

  test('invalid or missing settings refuse everything, and are read each time', async () => {
    const code = await ask();
    for (const breaks of [() => writeFileSync(settingsPath, 'x: 1'), () => rmSync(settingsPath)]) {
      breaks();
      for (const text of [`yes ${code}`, 'stop', 'start', 'hello']) await say(text);
      expect(await route.ask(request(), { overlaps: [] })).toEqual({
        ok: false,
        reason: 'chat_unavailable',
      });
      expect(entries().at(-1)).toMatchObject({ rule: 'settings_invalid' });
    }
    expect(changes).toEqual([]);
    expect(switched).toEqual([]);
    expect(chat.sent).toHaveLength(1);

    writeFileSync(settingsPath, example.replaceAll('1000001', '5'));
    await say(`yes ${code}`);
    expect(changes).toEqual([]);
    expect(entries().at(-1)).toMatchObject({ rule: 'other_sender' });
    writeFileSync(settingsPath, example);
    await say(`yes ${code}`);
    expect(changes).toHaveLength(1);
  });
});
