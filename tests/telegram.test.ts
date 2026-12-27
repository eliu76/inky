// The gate chat's Telegram adapter (T15a), against the loopback imitation of
// `fakes/telegram-api.ts`. The token is made up. No request can reach Telegram: the only address a
// test can choose is a port on this computer, and `setup/no-network.ts` blocks all else.

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import { FAKE_TOKEN, FAKE_USER, FakeTelegramApi, refuse, reply } from '../fakes/telegram-api.ts';
import {
  MAX_REPLY_BYTES,
  MAX_REPLY_MARKS,
  MAX_TEXT_LENGTH,
  TelegramChat,
  TelegramSendError,
  type TelegramFault,
  type TelegramOptions,
  type TelegramTiming,
} from '../src/chat/telegram.ts';
import { init, layout, startGate, type RunningGate } from '../src/main.ts';
import type { ChatMessage } from '../src/types.ts';

const TIMING: TelegramTiming = {
  pollSeconds: 1,
  pollGraceMs: 500,
  sendMs: 500,
  firstPauseMs: 20,
  maxPauseMs: 80,
  handlerMs: 200,
};
const USER = String(FAKE_USER);

let api: FakeTelegramApi;
let folder: string;
let offsetPath: string;
let faults: TelegramFault[];
let received: ChatMessage[];
let adapters: TelegramChat[];
/** Everything that could hold a secret: errors, faults, printed adapters, the console. */
let shown: string[];

beforeEach(async () => {
  api = await FakeTelegramApi.start();
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-tg-')));
  offsetPath = join(folder, 'telegram.json');
  faults = [];
  received = [];
  adapters = [];
  shown = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...all) => void shown.push(inspect(all)));
  }
});

afterEach(async () => {
  await Promise.all(adapters.map((one) => one.close()));
  await api.close();
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
  const all = [...shown, ...faults, ...adapters.map((one) => inspect(one, { showHidden: true }))];
  for (const secret of [FAKE_TOKEN, 'made-up-token', '/bot', 'api.telegram.org', '127.0.0.1']) {
    expect(all.join('\n')).not.toContain(secret);
  }
});

function adapter(options: Partial<TelegramOptions> = {}): TelegramChat {
  const made = new TelegramChat({
    token: FAKE_TOKEN,
    chatId: () => USER,
    offsetPath,
    onFault: (fault) => faults.push(fault),
    testPort: api.port,
    timing: TIMING,
    ...options,
  });
  adapters.push(made);
  return made;
}

function listening(options: Partial<TelegramOptions> = {}): TelegramChat {
  const made = adapter(options);
  made.onMessage(async (message) => void received.push(message));
  return made;
}

const until = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 5 });
const texts = () => received.map((one) => one.text);
const polls = () => api.requests.filter((one) => one.method === 'getUpdates');
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const saved = () => JSON.parse(readFileSync(offsetPath, 'utf8'));

/** Sends one more message and waits for it, so that all before it have been handled. */
async function marker(text = 'marker') {
  api.say(text);
  await until(() => expect(texts()).toContain(text));
}

async function mapped(push: () => unknown): Promise<ChatMessage> {
  listening();
  push();
  await until(() => expect(received).toHaveLength(1));
  return received[0];
}

describe('what a message becomes', () => {
  test('a plain message from the user', async () => {
    api.now = () => 1_700_000_000;
    expect(await mapped(() => api.say('yes 123456'))).toEqual({
      senderId: USER,
      chatId: USER,
      isPrivate: true,
      forwarded: false,
      edited: false,
      text: 'yes 123456',
      sentAt: 1_700_000_000_000,
    });
    expect(polls()[0].body).toMatchObject({ allowed_updates: ['message', 'edited_message'] });
  });

  test.each([
    ['forwarded', { forward_origin: { type: 'hidden_user' } }],
    ['forwarded in the older way', { forward_date: 5 }],
    ['forwarded from a channel by itself', { is_automatic_forward: true }],
    ['sent through another bot', { via_bot: { id: 7, is_bot: true } }],
    ['sent by a business bot', { sender_business_bot: { id: 7, is_bot: true } }],
    ['wholly a quotation', { entities: [{ type: 'blockquote', offset: 0, length: 4 }] }],
    ['a folded quotation', { entities: [{ type: 'expandable_blockquote', offset: 0, length: 4 }] }],
    ['quoted past its end', { entities: [{ type: 'blockquote', offset: 2, length: 40 }] }],
    ['quoted at no known place', { entities: [{ type: 'blockquote' }] }],
    ['of unreadable formatting', { entities: 'all' }],
  ])('a message %s is marked forwarded', async (_, fields) => {
    expect(await mapped(() => api.say('stop', fields))).toMatchObject({ forwarded: true });
  });

  test('a quoted part is not part of the text', async () => {
    const quote = { type: 'blockquote', offset: 0, length: 10 };
    const found = await mapped(() => api.say('yes 111111\nno', { entities: [quote] }));
    expect(found).toMatchObject({ text: '\nno', forwarded: false });
  });

  test('parts around a quotation are not joined into a word', async () => {
    const quote = { type: 'blockquote', offset: 2, length: 1 };
    const found = await mapped(() => api.say('st-op', { entities: [quote] }));
    expect(found.text).toBe('st\nop');
  });

  test('a reply holds only what was typed', async () => {
    const found = await mapped(() =>
      api.say('stop', {
        reply_to_message: api.message({ text: 'yes 123456' }),
        quote: { text: 'yes 123456', position: 0 },
        entities: [{ type: 'bold', offset: 0, length: 4 }],
      }),
    );
    expect(found).toMatchObject({ text: 'stop', forwarded: false });
  });

  test('a message that only quotes is marked forwarded and has no text', async () => {
    const found = await mapped(() =>
      api.push({ message: api.message({ external_reply: {}, quote: { text: 'stop' } }) }),
    );
    expect(found).toMatchObject({ text: '', forwarded: true });
  });

  test('an edited message is marked, with the time it was sent', async () => {
    const found = await mapped(() =>
      api.push({ edited_message: api.message({ text: 'stop', date: 100, edit_date: 200 }) }),
    );
    expect(found).toMatchObject({ edited: true, text: 'stop', sentAt: 100_000 });
  });

  test.each([
    ['a photo with a caption', { photo: [{}], caption: 'stop' }],
    ['a sticker', { sticker: {} }],
    ['a text that is not a string', { text: ['stop'] }],
    ['a text longer than Telegram allows', { text: `stop${' '.repeat(MAX_TEXT_LENGTH)}` }],
  ])('%s has no text', async (_, fields) => {
    const found = await mapped(() => api.push({ message: api.message(fields) }));
    expect(found).toMatchObject({ text: '', forwarded: false });
  });

  test('a group message is not private, and another account keeps its own number', async () => {
    const found = await mapped(() =>
      api.say('yes 123456', { from: { id: 2000002 }, chat: { id: -3, type: 'supergroup' } }),
    );
    expect(found).toMatchObject({ senderId: '2000002', chatId: '-3', isPrivate: false });
  });

  test('a message without a time has none, so only "stop" can count', async () => {
    const found = await mapped(() => api.say('stop', { date: undefined }));
    expect(found.sentAt).toBeNaN();
  });

  test('channel posts, unknown kinds and messages without sender or chat are passed over', async () => {
    listening();
    api.push({ channel_post: api.message({ text: 'stop' }) });
    api.push({ business_message: api.message({ text: 'stop' }) });
    api.push({ something_new: {} });
    api.push({ message: null });
    api.push({ message: 'stop' });
    api.say('stop', { from: undefined });
    api.say('stop', { chat: undefined });
    api.say('stop', { from: { id: '1000001' } });
    api.pending.push({ update_id: 'x' } as never);
    await marker();
    expect(texts()).toEqual(['marker']);
    expect(faults).toContain('bad_update');
  });
});

describe('sending', () => {
  test('the text goes as it is, with no parse mode and no link preview', async () => {
    const text = ' *bold* <b>x</b> https://example.org\n\\u{202E} 😀 ';
    await adapter().send(text);
    expect(api.sent).toEqual([text]);
    expect(api.requests[0].body).toEqual({
      chat_id: USER,
      text,
      link_preview_options: { is_disabled: true },
    });
  });

  test('the longest text goes, a longer or empty one is refused before sending', async () => {
    const chat = adapter();
    await chat.send('a'.repeat(MAX_TEXT_LENGTH));
    for (const text of ['a'.repeat(MAX_TEXT_LENGTH + 1), '']) {
      await expect(chat.send(text)).rejects.toMatchObject({ certainlyNotSent: true });
    }
    expect(api.requests).toHaveLength(1);
  });

  test.each([undefined, '-3', '0', '@somewhere', ''])('to the chat %s nothing goes', async (id) => {
    await expect(adapter({ chatId: () => id }).send('x')).rejects.toBeInstanceOf(TelegramSendError);
    expect(api.requests).toHaveLength(0);
  });

  const failures: [string, boolean, (response: http.ServerResponse) => void][] = [
    ['400', true, (r) => refuse(r, 400, 'MARKER Bad Request')],
    ['401', true, (r) => refuse(r, 401, 'MARKER Unauthorized')],
    ['429', true, (r) => refuse(r, 429, 'MARKER Too Many', { retry_after: 1 })],
    ['500', false, (r) => refuse(r, 500, 'MARKER')],
    ['a redirect', false, (r) => void r.writeHead(307, { location: '/elsewhere' }).end()],
    ['a lost reply', false, (r) => void r.socket!.destroy()],
    ['no reply in time', false, () => {}],
    ['a broken reply', false, (r) => reply(r, 200, '{"ok":true,"result":')],
    ['ok false', false, (r) => reply(r, 200, { ok: false })],
    ['no result', false, (r) => reply(r, 200, { ok: true })],
    [
      'the reply of another chat',
      false,
      (r) => reply(r, 200, { ok: true, result: { message_id: 1, chat: { id: 5 } } }),
    ],
  ];

  test.each(failures)('%s: rejects, once, certainly unsent: %s', async (_, unsent, answer) => {
    api.next('sendMessage', answer);
    const error = await adapter()
      .send('x')
      .then(
        () => undefined,
        (e) => e,
      );
    expect(error).toBeInstanceOf(TelegramSendError);
    expect(error.certainlyNotSent).toBe(unsent);
    expect(error.cause).toBeUndefined();
    shown.push(inspect(error), String(error.stack).replaceAll(process.cwd(), ''));
    expect(shown.join()).not.toContain('MARKER');
    await pause(50);
    expect(api.requests).toHaveLength(1);
  });

  test('nobody listening is certainly not sent', async () => {
    const other = await FakeTelegramApi.start();
    await other.close();
    const error = await adapter({ testPort: other.port })
      .send('x')
      .catch((e) => e);
    expect(error).toMatchObject({ certainlyNotSent: true });
    shown.push(inspect(error));
  });
});

describe('the saved offset', () => {
  test('is saved with mode 600, and confirms what was handled', async () => {
    listening();
    api.say('one');
    await until(() => expect(api.pending).toHaveLength(0));
    expect(saved()).toMatchObject({ offset: 501 });
    expect(statSync(offsetPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(folder)).toEqual(['telegram.json']);
    expect(polls().at(-1)!.body.offset).toBe(501);
  });

  test('handling comes first and saving second', async () => {
    let atHandling: boolean | undefined;
    const chat = adapter();
    chat.onMessage(async () => {
      atHandling = readdirSync(folder).includes('telegram.json');
    });
    api.say('stop');
    await until(() => expect(atHandling).toBe(false));
    await until(() => expect(saved().offset).toBe(501));
  });

  test('closed while a message is handled: it is not saved, and comes again', async () => {
    const chat = adapter({ timing: { ...TIMING, handlerMs: 60_000 } });
    let began = false;
    chat.onMessage(() => {
      began = true;
      return new Promise(() => {});
    });
    api.say('stop');
    await until(() => expect(began).toBe(true));
    await chat.close();
    expect(readdirSync(folder)).toEqual([]);
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
  });

  test('after a restart nothing handled comes twice, also if it was never confirmed', async () => {
    const first = adapter();
    first.onMessage(async (message) => {
      received.push(message);
      // Closes before the next poll could confirm.
      if (message.text === 'two') void first.close();
    });
    api.say('one');
    api.say('two');
    await until(() => expect(texts()).toEqual(['one', 'two']));
    await first.close();
    expect(api.pending).toHaveLength(2);
    listening();
    await marker();
    expect(texts()).toEqual(['one', 'two', 'marker']);
  });

  test('a "stop" sent while Inky was off is delivered', async () => {
    const first = listening();
    api.say('one');
    await until(() => expect(api.pending).toHaveLength(0));
    await first.close();
    api.say('stop');
    listening();
    await until(() => expect(texts()).toEqual(['one', 'stop']));
  });

  test('the saved offset is never asked with, so a lower number after a week is not lost', async () => {
    writeFileSync(offsetPath, JSON.stringify({ offset: 900_000, date: 1000 }));
    api.nextId = 20;
    api.say('stop');
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
    expect(polls()[0].body.offset).toBeUndefined();
    await until(() => expect(saved().offset).toBe(21));
  });

  test('an offset older than a day is not asked with', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    api.next('getUpdates', (r) => reply(r, 200, { ok: true, result: [{ update_id: 900 }] }));
    api.next('getUpdates', (r) => {
      now.mockReturnValue(1_000_000 + 25 * 3_600_000);
      refuse(r, 500, 'x');
    });
    listening();
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(3));
    expect(polls()[1].body.offset).toBe(901);
    expect(polls()[2].body.offset).toBeUndefined();
  });

  test.each([
    ['missing', () => {}, false],
    ['not JSON', () => writeFileSync(offsetPath, '{"offset":'), true],
    ['of another shape', () => writeFileSync(offsetPath, '{"offset":-1,"date":1}'), true],
    ['too long', () => writeFileSync(offsetPath, ' '.repeat(300)), true],
    ['a folder', () => mkdirSync(offsetPath), true],
    ['a link', () => symlinkSync('/nowhere', offsetPath), true],
  ])('a file that is %s: what is unconfirmed is delivered', async (_, make, reported) => {
    make();
    api.say('stop');
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
    expect(faults.includes('offset_unreadable')).toBe(reported);
  });

  test('if it cannot be saved, that is reported and the polling goes on', async () => {
    listening({ offsetPath: join(folder, 'no-such-folder', 'telegram.json') });
    api.say('one');
    await marker();
    expect(texts()).toEqual(['one', 'marker']);
    expect(faults).toContain('offset_not_saved');
  });
});

describe('faults', () => {
  test.each([
    ['401', 'not_authorised', (r) => refuse(r, 401, 'MARKER')],
    ['409', 'another_poller', (r) => refuse(r, 409, 'MARKER')],
    ['429', 'too_many_requests', (r) => refuse(r, 429, 'MARKER')],
    ['502', 'server_error', (r) => reply(r, 502, '<html>MARKER</html>')],
    ['a lost reply', 'unreachable', (r) => void r.socket!.destroy()],
    ['no reply in time', 'unreachable', () => {}],
    ['a broken reply', 'bad_reply', (r) => reply(r, 200, 'MARKER{')],
    ['no list', 'bad_reply', (r) => reply(r, 200, { ok: true, result: { update_id: 1 } })],
    ['null', 'bad_reply', (r) => reply(r, 200, 'null')],
    ['an endless list of nothing', 'bad_update', (r) => reply(r, 200, '{"ok":true,"result":[1]}')],
  ] as [string, TelegramFault, (r: http.ServerResponse) => void][])(
    '%s: reported as %s, and the polling goes on',
    async (_, fault, answer) => {
      api.next('getUpdates', answer);
      listening();
      await marker('stop');
      expect(faults).toEqual([fault]);
    },
  );

  test('the pause grows to a bound, and a fault is reported once', async () => {
    const times: number[] = [];
    for (let i = 0; i < 6; i++) {
      api.next('getUpdates', (r) => {
        times.push(performance.now());
        refuse(r, 500, 'x');
      });
    }
    listening();
    await marker();
    const gaps = times.slice(1).map((time, i) => time - times[i]);
    [20, 40, 80, 80, 80].forEach((least, i) => expect(gaps[i]).toBeGreaterThanOrEqual(least - 2));
    expect(Math.max(...gaps)).toBeLessThan(160);
    expect(faults).toEqual(['server_error']);
  });

  test('429 is waited out for as long as it says', async () => {
    api.next('getUpdates', (r) => refuse(r, 429, 'x', { retry_after: 1 }));
    listening();
    const start = performance.now();
    await marker();
    expect(performance.now() - start).toBeGreaterThanOrEqual(990);
    expect(polls().length).toBeLessThanOrEqual(3);
  });

  test('a server that does not hold the poll is not asked without end', async () => {
    for (let i = 0; i < 100; i++) {
      api.next('getUpdates', (r) => reply(r, 200, { ok: true, result: [] }));
    }
    listening();
    await pause(200);
    expect(polls().length).toBeLessThanOrEqual(12);
  });

  test.each(['rejects', 'throws', 'hangs'])(
    'a handler that %s does not block the next message',
    async (how) => {
      const chat = adapter();
      chat.onMessage((message) => {
        received.push(message);
        if (message.text !== 'bad') return Promise.resolve();
        if (how === 'throws') throw new Error('MARKER');
        return how === 'rejects' ? Promise.reject(new Error('MARKER')) : new Promise(() => {});
      });
      api.say('bad');
      api.say('stop');
      await until(() => expect(texts()).toEqual(['bad', 'stop']));
      await until(() => expect(api.pending).toHaveLength(0));
      expect(faults).toContain('handler_failed');
    },
  );

  test('a report that throws does not end the polling', async () => {
    api.next('getUpdates', (r) => refuse(r, 500, 'x'));
    listening({
      onFault: () => {
        throw new Error('x');
      },
    });
    await marker();
  });

  test.each([
    ['too long', `"x":"${'a'.repeat(MAX_REPLY_BYTES)}"`],
    ['of too many parts', `"x":[${'1,'.repeat(MAX_REPLY_MARKS)}1]`],
  ])('an update that is %s even by itself is passed over', async (_, field) => {
    api.say('a');
    api.say('stop');
    for (let i = 0; i < 2; i++) {
      api.next('getUpdates', (r) =>
        reply(r, 200, `{"ok":true,"result":[{"update_id":500,${field}}]}`),
      );
    }
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
    expect(polls()[2].body.offset).toBe(501);
    expect(faults).toEqual(['bad_reply', 'bad_update']);
  });

  test('a reply that is only cut off passes over nothing', async () => {
    api.say('stop');
    for (let i = 0; i < 3; i++) {
      api.next('getUpdates', (r) => reply(r, 200, '{"ok":true,"result":[{"update_id":500,'));
    }
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
  });

  test('after a reply that is too long, one update at a time is asked for', async () => {
    api.next('getUpdates', (r) => reply(r, 200, ' '.repeat(MAX_REPLY_BYTES + 1)));
    api.say('stop');
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
    expect(
      polls()
        .map((one) => one.body.limit)
        .slice(0, 2),
    ).toEqual([10, 1]);
    expect(faults).toEqual(['bad_reply']);
  });
});

describe('hostile replies', () => {
  const update = (fields: string) =>
    `{"ok":true,"result":[{"update_id":1,"message":{"from":{"id":1},"chat":{"id":1},${fields}}}]}`;
  const full = MAX_REPLY_BYTES - 200;
  const marks = MAX_REPLY_MARKS - 100;
  const quotes = '{"type":"blockquote","offset":0,"length":1},'.repeat(marks / 4);

  test.each([
    ['brackets without end', () => '['.repeat(full)],
    ['deep nesting', () => '['.repeat(marks) + ']'.repeat(marks)],
    ['commas', () => `[${','.repeat(full)}]`],
    ['one long number', () => `{"ok":true,"result":${'1'.repeat(full)}}`],
    ['escaped quotes', () => update(`"text":"${'\\"'.repeat(full / 2)}"`)],
    ['backslashes', () => update(`"text":"${'\\\\'.repeat(full / 2)}"`)],
    ['a string never closed', () => `"${'\\"'.repeat(full / 2)}`],
    ['a huge text of dots', () => update(`"text":"a${'.'.repeat(full)}a"`)],
    ['the longest text of emoji', () => update(`"text":"a${'😀'.repeat(2047)}a"`)],
    ['many fields', () => update(`${'"a":1,'.repeat(10)}${'"forward":1,'.repeat(marks)}"b":1`)],
    ['many quotations', () => update(`"text":"abc","entities":[${quotes}1]`)],
    ['many updates', () => `{"ok":true,"result":[${'{},'.repeat(marks / 2)}{}]}`],
  ])('%s does not hold the event loop for 100 ms', async (_, body) => {
    const made = body();
    let longest = 0;
    let last = 0;
    let timer: NodeJS.Timeout | undefined;
    api.next('getUpdates', (r) => {
      last = performance.now();
      timer = setInterval(() => {
        longest = Math.max(longest, performance.now() - last);
        last = performance.now();
      }, 1);
      reply(r, 200, made);
    });
    const chat = adapter();
    // As the gate trims a text.
    const edges = /^[\s\p{P}\p{S}\uFE0F]+|[\s\p{P}\p{S}\uFE0F]+$/gu;
    chat.onMessage(async (message) => void message.text.replace(edges, ''));
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(2));
    clearInterval(timer);
    expect(longest).toBeLessThan(100);
  });
});

describe('close', () => {
  const resources = () =>
    process.getActiveResourcesInfo().filter((one) => /Timeout|TCPSocket|TCPConnect/.test(one));

  test.each([
    ['a held poll', () => {}],
    ['a pause', () => api.next('getUpdates', (r) => refuse(r, 429, 'x', { retry_after: 300 }))],
    ['an unanswered poll', () => api.next('getUpdates', () => {})],
  ])('during %s it ends at once and leaves nothing', async (_, make) => {
    const before = resources().length;
    make();
    const chat = listening({ timing: { ...TIMING, pollSeconds: 30 } });
    await until(() => expect(polls()).toHaveLength(1));
    await pause(30);
    const start = performance.now();
    await chat.close();
    expect(performance.now() - start).toBeLessThan(100);
    api.say('stop');
    await until(() => expect(api.openConnections).toBe(0));
    // The fake's own timer for a poll ends with its connection.
    await until(() => expect(resources().length).toBeLessThanOrEqual(before));
    expect(received).toEqual([]);
    expect(polls()).toHaveLength(1);
  });

  test('it ends a send at once, and nothing is sent afterwards', async () => {
    api.next('sendMessage', () => {});
    const chat = adapter({ timing: { ...TIMING, sendMs: 60_000 } });
    const sending = chat.send('x').catch((e) => e);
    await until(() => expect(api.requests).toHaveLength(1));
    await chat.close();
    expect(await sending).toMatchObject({ certainlyNotSent: false });
    await expect(chat.send('y')).rejects.toMatchObject({ certainlyNotSent: true });
    expect(api.requests).toHaveLength(1);
  });

  test('during a batch nothing more is delivered', async () => {
    const chat = adapter();
    chat.onMessage(async (message) => {
      received.push(message);
      void chat.close();
    });
    api.say('one');
    api.say('two');
    await until(() => expect(received).toHaveLength(1));
    await pause(50);
    expect(texts()).toEqual(['one']);
    expect(polls()).toHaveLength(1);
  });

  test('before the first poll, and before any handler, nothing is asked', async () => {
    adapter();
    await listening().close();
    await pause(50);
    expect(api.requests).toHaveLength(0);
  });
});

describe('the host', () => {
  test('is api.telegram.org over TLS unless a test gives a port', async () => {
    const request = vi.spyOn(https, 'request').mockImplementation(() => {
      throw new Error(`MARKER ${FAKE_TOKEN}`);
    });
    const error = await adapter({ testPort: undefined })
      .send('x')
      .catch((e) => e);
    expect(request.mock.calls[0][0]).toMatchObject({
      protocol: 'https:',
      hostname: 'api.telegram.org',
      port: 443,
      rejectUnauthorized: true,
      agent: false,
    });
    expect(inspect(error)).not.toContain('MARKER');
    shown.push(inspect(error));
  });

  test.each([0, 65536, 1.5, '80@example.org' as never])('%s is not a test port', (testPort) => {
    expect(() => adapter({ testPort })).toThrow('not a port');
  });

  test.each(['', 'abc', '1:a/../b', '1:a?x=1', '1:a@example.org', '1:a b'])(
    'a token like %j is refused without being quoted',
    (token) => {
      expect(() => adapter({ token })).toThrow(/^not a Telegram bot token$/);
    },
  );
});

describe('the fake', () => {
  const call = (method: string, token = FAKE_TOKEN, body: object = {}) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const path = `/bot${token}/${method}`;
      http
        .request({ host: '127.0.0.1', port: api.port, method: 'POST', path }, async (response) => {
          let text = '';
          for await (const chunk of response) text += chunk;
          resolve({ status: response.statusCode!, body: JSON.parse(text) });
        })
        .on('error', reject)
        .end(JSON.stringify(body));
    });

  test('answers getMe, refuses another token, and ends an older poll', async () => {
    expect(await call('getMe')).toMatchObject({ status: 200, body: { result: { is_bot: true } } });
    expect(await call('getMe', '1:other')).toMatchObject({ status: 401, body: { ok: false } });
    const first = call('getUpdates', FAKE_TOKEN, { timeout: 30 });
    await until(() => expect(polls()).toHaveLength(1));
    const second = call('getUpdates', FAKE_TOKEN, { timeout: 1 });
    expect(await first).toMatchObject({ status: 409 });
    expect((await second).body).toEqual({ ok: true, result: [] });
  });
});

describe('with the gate', () => {
  let running: RunningGate | undefined;
  let home: string;
  const clock = new FakeClock();

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-tg-home-')));
    init(home, clock);
    api.now = () => Math.floor(clock.now().getTime() / 1000);
    running = undefined;
  });

  afterEach(async () => {
    await running?.close();
    rmSync(home, { recursive: true, force: true });
  });

  const start = async () => {
    running = await startGate({ home, clock, chat: adapter(), say: () => {} });
  };
  const stopped = () => JSON.parse(readFileSync(layout(home).stop, 'utf8')).stopped;

  test('a "stop" from while Inky was off stops it; only the user\'s own "start" undoes it', async () => {
    api.say('stop');
    clock.advance(60_000);
    await start();
    await until(() => expect(stopped()).toBe(true));
    await until(() => expect(api.sent.join()).toContain('Stopped.'));
    const before = api.sent.length;
    api.say('start', { from: { id: 2000002 }, chat: { id: 2000002, type: 'private' } });
    api.say('start', { forward_origin: {} });
    api.say('start', { entities: [{ type: 'blockquote', offset: 0, length: 5 }] });
    api.say('start', { via_bot: { id: 7 } });
    await until(() => expect(api.pending).toHaveLength(0));
    expect(stopped()).toBe(true);
    expect(api.sent).toHaveLength(before);
    clock.advance(1000);
    api.say('start');
    await until(() => expect(stopped()).toBe(false));
  });
});
