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
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import {
  FAKE_TOKEN,
  FAKE_USER,
  FakeTelegramApi,
  refuse,
  reply,
  type Answer,
} from '../fakes/telegram-api.ts';
import { ChatRoute } from '../src/gate/chat.ts';
import {
  MAX_REPLY_BYTES,
  MAX_REPLY_MARKS,
  MAX_SEARCH_BYTES,
  MAX_TEXT_LENGTH,
  TelegramChat,
  TelegramSendError,
  type TelegramFault,
  type TelegramOptions,
  type TelegramTiming,
} from '../src/chat/telegram.ts';
import { init, layout, startGate, type RunningGate } from '../src/main.ts';
import type { ChatMessage } from '../src/types.ts';
import { inPlace } from './support/tool-limit.ts';

/** What was flushed to disk and renamed, in order. */
const disk = vi.hoisted(() => [] as string[]);
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>();
  return {
    ...real,
    fsyncSync: (fd: number) => {
      disk.push(real.fstatSync(fd).isDirectory() ? 'sync folder' : 'sync file');
      real.fsyncSync(fd);
    },
    renameSync: (from: string, to: string) => {
      disk.push('rename');
      real.renameSync(from, to);
    },
  };
});

// Long limits, so that a busy machine fails nothing. A test that waits one out sets a short one.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const TIMING: TelegramTiming = {
  pollSeconds: 1,
  pollGraceMs: 10_000,
  sendMs: 10_000,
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

const until = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 5 });
const texts = () => received.map((one) => one.text);
const polls = () => api.requests.filter((one) => one.method === 'getUpdates');
const limits = () => polls().map((one) => one.body.limit);
const offsets = () => polls().map((one) => one.body.offset);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const saved = () => JSON.parse(readFileSync(offsetPath, 'utf8'));

/** The delays of the timers set from now on that are among these. */
function timers(...of: number[]): () => number[] {
  const spy = vi.spyOn(globalThis, 'setTimeout');
  return () => spy.mock.calls.map((call) => call[1]!).filter((ms) => of.includes(ms));
}

/** The most CPU time used between two turns of the event loop, which other processes do not add to. */
function busiest(): () => number {
  let longest = 0;
  let last = process.cpuUsage();
  const look = () => {
    const used = process.cpuUsage(last);
    longest = Math.max(longest, (used.user + used.system) / 1000);
    last = process.cpuUsage();
  };
  const timer = setInterval(look, 1);
  return () => {
    clearInterval(timer);
    look();
    return longest;
  };
}

/** Pauses as long as in use, and unlike every other wait, so that each is told apart. */
const REAL = { ...TIMING, firstPauseMs: 1001, maxPauseMs: 30_000 };
const REAL_PAUSES = [1001, 2002, 4004, 8008, 16_016, 30_000];

const stranger = { id: 5, type: 'private' };
const theirs = (text = 'hi', fields: object = {}) =>
  api.say(text, { from: stranger, chat: stranger, ...fields });
/** More parts than are parsed. */
const huge = () => Array(MAX_REPLY_MARKS + 1).fill(1);

/** A reply of `getUpdates` with more parts than are parsed, and these fields in its update. */
const crowded = (fields: string) =>
  `{"ok":true,"result":[{${fields}"x":[${'1,'.repeat(MAX_REPLY_MARKS)}1]}]}`;

const answerWith = (body: unknown, times = 1) => {
  for (let i = 0; i < times; i++) api.next('getUpdates', (r) => reply(r, 200, body));
};

/** The same in two parts, or cut off after the first. */
const answerInParts = (times: number, start: string, rest?: string) => {
  for (let i = 0; i < times; i++) {
    api.next('getUpdates', (response) => {
      response.writeHead(200);
      const end = () => (rest === undefined ? response.destroy() : response.end(rest));
      response.write(start, () => setTimeout(end, 100));
    });
  }
};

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
    expect(faults).toContain('messages_missed');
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
    const timing = _ === 'no reply in time' ? { ...TIMING, sendMs: 1000 } : TIMING;
    const error = await adapter({ timing })
      .send('x')
      .catch((e) => e);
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

  test.each([
    ['older than a day', 1_000_000 + 25 * 3_600_000],
    ['from before the clock was set back', 500_000],
  ])('an offset %s is not asked with', async (_, later) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    answerWith({ ok: true, result: [{ update_id: 900 }] });
    api.next('getUpdates', (r) => {
      now.mockReturnValue(later);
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
      const short = _ === 'no reply in time' ? { pollGraceMs: 500 } : {};
      listening({ timing: { ...TIMING, ...short } });
      await marker('stop');
      expect(faults).toEqual([fault]);
    },
  );

  test('the pause grows to a bound, and a fault is reported once', async () => {
    for (let i = 0; i < 6; i++) api.next('getUpdates', (r) => refuse(r, 500, 'x'));
    const slept = timers(20, 40, 80, 160, 320);
    listening();
    await marker();
    expect(slept().slice(0, 6)).toEqual([20, 40, 80, 80, 80, 80]);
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
    answerWith({ ok: true, result: [] }, 100);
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
    answerWith(`{"ok":true,"result":[{"update_id":500,${field}}]}`, 2);
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
    expect(polls()[2].body.offset).toBe(501);
    expect(faults).toEqual(['bad_reply', 'messages_missed']);
  });

  test('a reply that is only cut off passes over nothing', async () => {
    api.say('stop');
    answerWith('{"ok":true,"result":[{"update_id":500,', 3);
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
  });
});

describe('hostile replies', () => {
  const update = (fields: string) =>
    `{"ok":true,"result":[{"update_id":1,"message":{"from":{"id":1},"chat":{"id":1},${fields}}}]}`;
  const full = MAX_REPLY_BYTES - 200;
  const marks = MAX_REPLY_MARKS - 100;
  const quotes = '{"type":"blockquote","offset":0,"length":1},'.repeat(marks / 4);
  const hundred = (fields: string) => {
    const one = (i: number) =>
      `{"update_id":${i},"message":{"from":{"id":1},"chat":{"id":1},${fields}}}`;
    return `{"ok":true,"result":[${Array.from({ length: 100 }, (_, i) => one(i))}]}`;
  };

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
    ['a hundred long texts', () => hundred(`"text":"a${'.'.repeat(4094)}a"`)],
    ['a hundred of many fields', () => hundred(`${'"forward":1,'.repeat(180)}"b":1`)],
  ])('%s does not hold the event loop for 100 ms', async (_, body) => {
    const made = body();
    let worst: (() => number) | undefined;
    api.next('getUpdates', (r) => {
      worst = busiest();
      reply(r, 200, made);
    });
    const chat = adapter();
    // As the gate trims a text.
    const edge = /[\s\p{P}\p{S}\uFE0F]/u;
    const inside = (one: string) => !edge.test(one);
    chat.onMessage(async (message) => {
      const characters = [...message.text];
      const from = characters.findIndex(inside);
      if (from >= 0) characters.slice(from, characters.findLastIndex(inside) + 1).join('');
    });
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(2));
    expect(worst!()).toBeLessThan(100);
  });

  const every = (from: number, step: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({ type: 'blockquote', offset: from + step * i }));
  const empty = (entities: object[]) => entities.map((one) => ({ ...one, length: 0 }));
  const dots = '.'.repeat(4094);
  const emoji = '😀'.repeat(2047);

  test.each([
    ['dots between letters', `a${dots}a`, undefined],
    ['spaces between letters', `a${' '.repeat(4094)}a`, undefined],
    ['emoji between letters', `a${emoji}a`, undefined],
    ['dots after an emoji', `😀${'.'.repeat(4090)}a`, undefined],
    ['empty quotations between emoji', `a${emoji}a`, empty(every(1, 2, 2048))],
    ['empty quotations among dots', `a${dots}a`, empty(every(0, 1, 4096))],
    ['runs just short of the bound', `${`${'.'.repeat(64)}a`.repeat(63)}`, undefined],
    ['dots between "stop" and a letter', `stop${'.'.repeat(4090)}a`, undefined],
  ])('%s costs the adapter and the gate under 100 ms', async (_, text, entities) => {
    const settingsPath = join(folder, 'settings.yaml');
    const example = new URL('../config.example/settings.example.yaml', import.meta.url);
    writeFileSync(settingsPath, readFileSync(example));
    const chat = adapter();
    const gate = { connectChat() {}, onLateResult() {}, openQuestions: () => [], stopped: false };
    const notes: string[] = [];
    let worst: (() => number) | undefined;
    api.next('getUpdates', (r) => {
      worst = busiest();
      const message = api.message({ text, ...(entities ? { entities } : {}) });
      reply(r, 200, { ok: true, result: [{ update_id: 1, message }] });
    });
    new ChatRoute({
      gate: gate as never,
      port: chat,
      clock: new FakeClock('2020-01-01T00:00:00Z'),
      log: { write: (entry) => void notes.push(entry.rule) },
      settingsPath,
    });
    await until(() => expect(notes).toEqual(['not_an_answer']));
    await until(() => expect(api.sent).toHaveLength(1));
    expect(worst!()).toBeLessThan(100);
  });

  test.each([
    ['empty quotations change nothing', 'st😀op', empty(every(0, 1, 6)), 'st😀op'],
    ['a long run inside arrives unchanged', `a${dots.slice(0, 65)}a`, undefined, null],
    ['a short one stays', `a${dots.slice(0, 64)}a`, undefined, `a${dots.slice(0, 64)}a`],
    [
      'dots around "stop" stay',
      `${dots.slice(0, 2000)}stop${dots.slice(0, 2000)}`,
      undefined,
      null,
    ],
    ['an emoji and spaces before "stop" stay', `🛑${' '.repeat(4000)}stop`, undefined, null],
    [
      'the same before another word arrives unchanged',
      `🛑${' '.repeat(4000)}start`,
      undefined,
      null,
    ],
  ])('%s', async (_, text, entities, expected) => {
    const found = await mapped(() => api.say(text, entities ? { entities } : {}));
    expect(found.text).toBe(expected ?? text);
  });
});

describe('fields that a typed message does not have', () => {
  const fields: [string, unknown][] = [
    ['is_from_offline', true],
    ['business_connection_id', 'b'],
    ['guest_query_id', 'g'],
    ['guest_bot_caller_user', { id: FAKE_USER }],
    ['sender_chat', { id: -5 }],
    ['added_later', {}],
  ];

  test.each(fields)('%s: cannot approve, and "stop" is as before', async (name, value) => {
    listening();
    api.say('yes 123456', { [name]: value });
    api.say(' STOP! 🛑', { [name]: value });
    await until(() => expect(received).toHaveLength(2));
    expect(received.map((one) => one.forwarded)).toEqual([true, false]);
  });

  test('every field of an ordinary message leaves it unmarked', async () => {
    const other = { id: 1 };
    const found = await mapped(() =>
      api.say('yes 123456', {
        message_thread_id: 1,
        is_topic_message: true,
        direct_messages_topic: other,
        edit_date: 5,
        sender_tag: 'x',
        sender_boost_count: 1,
        entities: [{ type: 'bold', offset: 0, length: 3 }],
        link_preview_options: {},
        effect_id: '1',
        paid_star_count: 1,
        has_protected_content: true,
        reply_to_message: other,
        reply_to_story: other,
        reply_to_checklist_task_id: 1,
        reply_to_poll_option_id: '1',
        external_reply: other,
        quote: other,
      }),
    );
    expect(found).toMatchObject({ forwarded: false, text: 'yes 123456' });
  });
});

describe('messages too big to read', () => {
  test.each([
    ['of too many parts', { rich_message: huge() }],
    ['too long', { caption: 'a'.repeat(MAX_REPLY_BYTES) }],
  ])('a flood of them, each %s, delays "stop" by one request each', async (_, field) => {
    for (let i = 0; i < 7; i++) theirs('', field);
    api.say('stop');
    const slept = timers(...REAL_PAUSES);
    listening({ timing: REAL });
    await until(() => expect(texts()).toEqual(['stop']));
    expect(slept()).toEqual([]);
    expect(limits().slice(0, 9)).toEqual([100, 1, 1, 1, 1, 1, 1, 1, 1]);
    expect(faults).toEqual(['bad_reply', 'bad_update']);
    // Also the rest of a long one is read, so no connection is opened again.
    expect(api.connections).toBe(1);
  });

  test('large ones that can be read one at a time are all read, without a pause', async () => {
    for (let i = 0; i < 4; i++) theirs('', { caption: 'a'.repeat(MAX_REPLY_BYTES / 2) });
    api.say('stop');
    const slept = timers(...REAL_PAUSES);
    listening({ timing: REAL });
    await until(() => expect(texts()).toContain('stop'));
    expect(received).toHaveLength(5);
    expect(slept()).toEqual([]);
  });

  test.each([
    ['after its other fields', crowded('').replace(']}]}', '],"update_id" : 500 }]}')],
    [
      'past what is parsed',
      `{"ok":true,"result":[{"x":"${'a'.repeat(3 * MAX_REPLY_BYTES)}","update_id":500}]}`,
    ],
    ['beside a text that imitates it', crowded('"t":"\\"update_id\\":9,","update_id":500,')],
  ])('the number is found %s', async (_, body) => {
    answerWith(body, 2);
    api.say('a');
    api.say('stop');
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
    expect(polls()[2].body.offset).toBe(501);
    expect(faults).toEqual(['bad_reply', 'messages_missed']);
  });

  const nameless = [
    ['no number', crowded('')],
    [
      'a number too far on to be looked for',
      `"${'a'.repeat(MAX_SEARCH_BYTES + MAX_REPLY_BYTES)}","update_id":9}`,
    ],
  ];

  test.each(nameless)('with %s, the next known one is passed over', async (_, body) => {
    answerWith({ ok: true, result: [{ update_id: 500, message: api.message({ text: 'one' }) }] });
    // For all, for one, and for all again, which finds no later number either.
    answerWith(body, 3);
    api.nextId = 502;
    api.say('stop');
    const slept = timers(20, 40, 80);
    listening();
    await until(() => expect(texts()).toEqual(['one', 'stop']));
    expect(polls()[4].body.offset).toBe(502);
    // One pause: none that grows, and none left out.
    expect(slept()).toEqual([20]);
    expect(faults).toEqual(['bad_reply', 'messages_missed']);
  });

  test('with no number and none known, ever fewer of the newest are asked for', async () => {
    answerWith(crowded(''), 5);
    api.say('stop');
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
    expect(offsets().slice(0, 6)).toEqual([undefined, undefined, undefined, -100, -100, -50]);
    // Told again: with one asked for of the newest 50, others may have been dropped.
    expect(faults).toEqual(['bad_reply', 'messages_missed', 'messages_missed']);
    // Once something was read, its number is asked with again.
    await until(() => expect(polls().at(-1)!.body.offset).toBe(501));
  });

  test('one that comes again after it was passed over is not asked for without pause', async () => {
    answerWith(crowded('"update_id":500,'), 5);
    const slept = timers(20, 40, 80);
    api.nextId = 501;
    listening();
    await marker();
    expect(slept().slice(0, 3)).toEqual([20, 40, 80]);
  });
});

describe('many messages of others', () => {
  test('ordinary ones are asked for a hundred at once, on one connection', async () => {
    for (let i = 0; i < 250; i++) theirs();
    api.say('stop');
    listening();
    await until(() => expect(texts()).toContain('stop'));
    expect(limits().slice(0, 3)).toEqual([100, 100, 100]);
    expect(offsets().slice(0, 3)).toEqual([undefined, 600, 700]);
    expect(api.connections).toBe(1);
  });

  test('after a reply that was too much, one is asked for alone, then soon many again', async () => {
    answerWith(' '.repeat(MAX_REPLY_BYTES + 1));
    for (let id = 1; id <= 9; id++) answerWith({ ok: true, result: [{ update_id: id }] });
    listening();
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(10));
    expect(limits().slice(0, 10)).toEqual([100, 1, 1, 100, 100, 100, 100, 100, 100, 100]);
    expect(faults).toEqual(['bad_reply']);
  });

  test('crowded ones cost less than a request each, on one connection', async () => {
    for (let i = 0; i < 40; i++) theirs('', { rich_message: Array(2500).fill(1) });
    api.say('stop');
    listening();
    await until(() => expect(texts()).toContain('stop'));
    // As many as came whole, the next by itself, as many again, and only then many.
    const cycle = [100, 7, 1, 7];
    expect(limits().slice(0, 8)).toEqual([...cycle, ...cycle]);
    expect(api.connections).toBe(1);
  });

  /** As the fake answers, but an update marked `nameless` comes without its number. */
  function unnumbered(times: number) {
    for (let i = 0; i < times; i++) {
      api.next('getUpdates', (response, { body }) => {
        const result = api
          .take(body)
          .map(({ update_id, nameless, ...rest }) => (nameless ? rest : { update_id, ...rest }));
        reply(response, 200, { ok: true, result });
      });
    }
  }
  const nameless = () =>
    api.push({
      nameless: true,
      message: api.message({ from: stranger, chat: stranger, rich_message: huge() }),
    });

  test('one without a number, with more behind it, costs no pause and drops no other', async () => {
    nameless();
    api.say('stop');
    for (let i = 0; i < 120; i++) theirs();
    // Those that pass it over; then the fake answers by itself again, and holds a poll.
    unnumbered(3);
    const slept = timers(...REAL_PAUSES);
    listening({ timing: REAL });
    await until(() => expect(received).toHaveLength(121));
    expect(texts()[0]).toBe('stop');
    expect(limits().slice(0, 3)).toEqual([100, 1, 100]);
    expect(offsets().slice(0, 4)).toEqual([undefined, undefined, undefined, 501]);
    expect(slept()).toEqual([]);
    expect(faults).toEqual(['bad_reply', 'messages_missed']);
  });

  test('several before a "stop" are passed over at once', async () => {
    for (let i = 0; i < 7; i++) nameless();
    api.say('stop');
    unnumbered(3);
    const slept = timers(...REAL_PAUSES);
    listening({ timing: REAL });
    await until(() => expect(texts()).toEqual(['stop']));
    expect(offsets().slice(0, 4)).toEqual([undefined, undefined, undefined, 507]);
    expect(slept()).toEqual([]);
  });

  test('with nothing behind them, each is passed over after the same short pause', async () => {
    unnumbered(50);
    theirs();
    const slept = timers(...REAL_PAUSES);
    listening({ timing: REAL });
    await until(() => expect(received).toHaveLength(1));
    for (let i = 0; i < 3; i++) nameless();
    await until(() => expect(api.pending).toHaveLength(0));
    api.say('stop');
    await until(() => expect(texts()).toContain('stop'));
    expect(slept().filter((ms) => ms !== 1001)).toEqual([]);
    expect(offsets()).toContain(504);
  });

  test.each([
    ['too long', { caption: 'a'.repeat(MAX_REPLY_BYTES) }],
    ['of too many parts', { rich_message: huge() }],
  ])('a "stop" that replies to a message %s is told as missed', async (_, field) => {
    api.say('stop', { reply_to_message: { from: stranger, ...field } });
    api.say('after');
    listening();
    await until(() => expect(texts()).toEqual(['after']));
    expect(faults).toEqual(['bad_reply', 'messages_missed']);
  });

  const big = (start: string) => `{"ok":true,"result":[{${start},"x":[${huge()}]}}]}`;
  const from = (id: unknown) => `"from":{"id":${id}}`;

  test.each([
    [
      "a stranger's, set out over lines",
      'bad_update',
      `"update_id":500,\n"message":{"message_id":1,\n${from(5)}`,
    ],
    [
      "a stranger's edited one",
      'bad_update',
      `"update_id":500,"edited_message":{"message_id":1,${from(5)}`,
    ],
    [
      "the user's",
      'messages_missed',
      `"update_id":500,"message":{"message_id":1,${from(FAKE_USER)}`,
    ],
    [
      'one replying to a stranger, before its sender',
      'messages_missed',
      `"update_id":500,"message":{"message_id":1,"reply_to_message":{${from(5)}}`,
    ],
  ])('a passed-over message that is %s is reported as %s', async (_, fault, start) => {
    answerWith(big(start), 2);
    api.nextId = 501;
    listening();
    await marker();
    expect(faults).toEqual(['bad_reply', fault]);
  });

  test.each([
    ['not known', () => undefined],
    [
      'not to be had',
      () => {
        throw new Error('MARKER');
      },
    ],
  ])("with the user %s, none counts as a stranger's", async (_, chatId) => {
    answerWith(big(`"update_id":500,"message":{"message_id":1,${from(5)}}`), 2);
    api.nextId = 501;
    listening({ chatId });
    await marker();
    expect(faults).toEqual(['bad_reply', 'messages_missed']);
  });

  test('one cut off after it was already too long is passed over all the same', async () => {
    const start = `{"ok":true,"result":[{"update_id":500,"x":"${'a'.repeat(MAX_REPLY_BYTES)}`;
    answerInParts(2, start);
    api.say('a');
    api.say('stop');
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
  });

  test('a number split between two parts of a long reply is found', async () => {
    const start = `{"ok":true,"result":[{"x":"${'a'.repeat(MAX_REPLY_BYTES)}","update_id":5`;
    answerInParts(2, start, '00}]}');
    api.say('a');
    api.say('stop');
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
    expect(offsets()[2]).toBe(501);
  });

  test('a lower number is skipped only if it is no newer: a later message is taken', async () => {
    writeFileSync(offsetPath, JSON.stringify({ offset: 900, date: 1000 }));
    api.nextId = 20;
    api.say('start');
    listening();
    await until(() => expect(texts()).toEqual(['start']));
  });

  test('once something was read, the newest are no longer asked for', async () => {
    answerWith(crowded(''), 3);
    answerWith({ ok: true, result: [] });
    listening();
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(5));
    expect(offsets().slice(3, 5)).toEqual([-100, undefined]);
  });

  test('a list without a usable number is followed by a growing pause', async () => {
    answerWith({ ok: true, result: [1] }, 3);
    const slept = timers(20, 40, 80);
    listening();
    await marker();
    expect(slept().slice(0, 3)).toEqual([20, 40, 80]);
  });

  test('the same lower number again and again is not asked for without pause', async () => {
    answerWith({ ok: true, result: [{ update_id: 5 }] }, 4);
    const slept = timers(...REAL_PAUSES);
    listening({ timing: REAL });
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(5));
    expect(slept()).toEqual([1001, 1001, 1001]);
  });
});

describe('how many are asked for after a reply that was too much', () => {
  const long = { caption: 'a'.repeat(30_000) };
  const bold = { rich_message: Array(400).fill(1) };

  test.each([
    ['long', long, 34],
    ['of many parts', bold, 48],
  ])(
    '100 that are %s: as many as came whole, not one and then ever more',
    async (_, field, fit) => {
      for (let i = 0; i < 100; i++) theirs('', field);
      api.say('stop');
      listening();
      await until(() => expect(texts()).toContain('stop'));
      // One by itself, which fits, so as many as before again.
      expect(limits().slice(0, 5)).toEqual([100, fit, 1, fit, 100]);
      expect(polls().length).toBeLessThanOrEqual(9);
      expect(api.connections).toBe(1);
    },
  );

  test.each([
    ['too long', { caption: 'a'.repeat(MAX_REPLY_BYTES) }],
    ['of too many parts', { rich_message: huge() }],
  ])('each one %s among small ones costs three requests', async (_, field) => {
    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < 10; j++) theirs();
      theirs('', field);
    }
    api.say('stop');
    listening();
    await until(() => expect(texts()).toContain('stop'));
    expect(received).toHaveLength(51);
    expect(limits().slice(0, 7)).toEqual([100, 10, 1, 100, 10, 1, 100]);
    // The last one, and "stop" behind it.
    expect(polls().length).toBeLessThanOrEqual(5 * 3 + 2);
  });

  test('never more than half again, also if the reply holds more numbers than fit', async () => {
    const many = `{"ok":true,"result":[${'{"update_id":1},'.repeat(120)}"${'a'.repeat(MAX_REPLY_BYTES)}"]}`;
    answerWith(many, 7);
    listening();
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(7));
    expect(limits().slice(0, 7)).toEqual([100, 50, 25, 12, 6, 3, 1]);
  });
});

describe('what may have been the "stop" of the user', () => {
  const other = { from: stranger, chat: stranger };

  test.each([
    ['without a number', 'messages_missed', { update_id: undefined }, {}],
    ['without a number, edited', 'messages_missed', { update_id: undefined }, { edited: true }],
    ['without a number, of a stranger', 'bad_update', { update_id: undefined }, other],
    ['edited, of a stranger', 'bad_update', {}, { from: stranger, chat: undefined, edited: true }],
    ['without a chat', 'messages_missed', {}, { chat: undefined }],
    ['without a chat, of a stranger', 'bad_update', {}, { from: stranger, chat: undefined }],
    ['without a sender', 'messages_missed', {}, { from: undefined }],
  ])('a message %s is reported as %s', async (_, fault, update, { edited, ...fields }: any) => {
    const message = api.message({ text: 'stop', ...fields });
    const kind = edited ? 'edited_message' : 'message';
    answerWith({ ok: true, result: [{ update_id: 400, [kind]: message, ...update }] });
    listening();
    await marker();
    expect(texts()).toEqual(['marker']);
    expect(faults).toEqual([fault]);
  });

  test('a second one that is missed, after a poll that went well, is told again', async () => {
    theirs();
    api.say('stop', { chat: undefined });
    listening();
    await marker();
    api.say('stop', { chat: undefined });
    await marker('again');
    expect(faults).toEqual(['messages_missed', 'messages_missed']);
  });

  test('a long reply cut off before its number was found passes over nothing', async () => {
    answerWith({ ok: true, result: [{ update_id: 500 }] });
    answerInParts(4, `{"ok":true,"result":[{"x":"${'a'.repeat(MAX_REPLY_BYTES)}`);
    api.nextId = 501;
    api.say('stop');
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
  });

  test('a later number that is not past the one asked with is not gone on from', async () => {
    answerWith({ ok: true, result: [{ update_id: 900 }] });
    answerWith(crowded(''), 2);
    answerWith(crowded('"update_id":5,'));
    listening();
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(5));
    expect(offsets().slice(1, 5)).toEqual([901, 901, 901, 902]);
  });

  test('a number more than a day old is not gone on from', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    answerWith({ ok: true, result: [{ update_id: 900 }] });
    api.next('getUpdates', (r) => {
      now.mockReturnValue(1_000_000 + 25 * 3_600_000);
      reply(r, 200, { ok: true, result: [] });
    });
    answerWith(crowded(''), 3);
    listening();
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(6));
    expect(offsets()[5]).toBe(-100);
  });

  test('after a reply that held nothing, a lower number is not asked past', async () => {
    answerWith({ ok: true, result: [{ update_id: 900 }] });
    api.next('getUpdates', (r) => {
      api.nextId = 20;
      api.say('stop');
      reply(r, 200, { ok: true, result: [] });
    });
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
  });
});

/**
 * A server that honours `offset` and `limit` as Telegram does, with the queue given to what this
 * returns. `at` is the number an update goes by, also if it does not show one.
 */
type Queued = { at: number; json: string };
function serve(
  answered: (body: Record<string, unknown>, add: (...more: Queued[]) => void) => void = () => {},
): (queue: Queued[]) => void {
  let held: Queued[] = [];
  const add = (...more: Queued[]) => void (held = [...held, ...more]);
  const answer: Answer = (response, { body }) => {
    api.next('getUpdates', answer);
    const offset = (body.offset as number | undefined) ?? 0;
    held = offset < 0 ? held.slice(offset) : held.filter((one) => one.at >= offset);
    response.writeHead(200);
    response.write('{"ok":true,"result":[');
    // One part for each, as together they may be longer than a string can be.
    const part = held.slice(0, body.limit as number);
    part.forEach((one, i) => response.write(i === 0 ? one.json : `,${one.json}`));
    response.end(']}');
    answered(body, add);
  };
  api.next('getUpdates', answer);
  return (queue) => (held = queue);
}

/** An update as the server sends it, with its number first, last, or not at all. */
function queued(at: number, fields: object, number: 'first' | 'last' | 'none' = 'first'): Queued {
  const message = api.message({ from: stranger, chat: stranger, text: 'hi', ...fields });
  const body = `"message":${JSON.stringify(message)}`;
  const id = `"update_id":${at}`;
  const parts = { first: [id, body], last: [body, id], none: [body] }[number];
  return { at, json: `{${parts.join()}}` };
}
const fromUser = { from: { id: FAKE_USER }, chat: { id: FAKE_USER, type: 'private' } };
const userStop = (at: number, text = 'stop') => queued(at, { ...fromUser, text });

describe('every reply moves the polling forward', () => {
  test.each([
    ['a number known', true],
    ['none known', false],
  ])('one without a number, a small one, an oversized one, "stop", with %s', async (_, known) => {
    serve()([
      ...(known ? [queued(99, {})] : []),
      queued(100, {}, 'none'),
      queued(101, { text: 'a' }),
      queued(102, { rich_message: huge() }),
      userStop(103),
    ]);
    let used: number | undefined;
    adapter({ timing: { ...TIMING, firstPauseMs: 0, maxPauseMs: 0 } }).onMessage(
      async (message) => {
        if (message.text === 'stop') used = polls().length;
      },
    );
    await until(() => expect(used).toBeDefined());
    expect(used).toBeLessThanOrEqual(8);
    expect(faults).toContain('messages_missed');
  });

  test.each([
    ['a number known', true],
    ['none known', false],
  ])('130 without a number, then "stop", with %s', async (_, known) => {
    serve()([
      ...(known ? [queued(99, {})] : []),
      ...Array.from({ length: 130 }, (_, i) => queued(100 + i, {}, 'none')),
      userStop(230),
    ]);
    let used: number | undefined;
    adapter({ timing: { ...TIMING, firstPauseMs: 0, maxPauseMs: 0 } }).onMessage(
      async (message) => {
        if (message.text === 'stop') used = polls().length;
      },
    );
    await until(() => expect(used).toBeDefined());
    expect(used).toBeLessThanOrEqual(4);
    expect(faults).toContain('messages_missed');
  });

  test('random queues of every kind: "stop" is reached after a bounded number of requests', async () => {
    let seed = 20261228;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    const long = 'a'.repeat(30_000);
    const tooLong = 'a'.repeat(MAX_REPLY_BYTES);
    const tooLongToSearch = 'a'.repeat(MAX_SEARCH_BYTES + MAX_REPLY_BYTES);
    const sizes: object[] = [
      {},
      {},
      {},
      { caption: long },
      { rich_message: Array(2500).fill(1) },
      { rich_message: huge() },
      { caption: tooLong },
    ];
    const words = ['hi', '"update_id":900,', 'update_id', '"from":{"id":5}'];
    const kinds = [
      ...(['plain', 'edited', 'other', 'none', 'no chat'] as const),
      ...(['not an object', 'goes back', 'stop'] as const),
    ];
    let queue: Queued[] = [];
    let mustCome: number[] = [];
    let unnumberedStops = 0;
    const load = serve();
    for (let run = 0; run < 320; run++) {
      // Few kinds in each, and in runs, so that some are all of one kind. Now and then more than
      // are asked for at once are all without a number.
      const many = run % 20 === 4;
      const mix = Array.from({ length: 1 + random(4) }, () => ({
        kind: many ? ('none' as const) : kinds[random(kinds.length)],
        size: sizes[random(sizes.length)],
      }));
      const length = many ? 101 + random(29) : random(run % 4 === 0 ? 131 : 25);
      queue = [];
      mustCome = [];
      unnumberedStops = 0;
      let at = 1000;
      let one = mix[0];
      // Half of them after a number that is known.
      if (run % 2 === 0) queue.push(queued(at++, {}));
      for (let i = 0; i < length; i++, at++) {
        if (random(4) === 0) one = mix[random(mix.length)];
        // Large ones seldom in a long queue, to be quick.
        const size = length > 40 && random(8) !== 0 ? {} : one.size;
        const fields = { text: words[random(words.length)], ...size };
        const place = random(5) === 0 ? 'last' : 'first';
        if (one.kind === 'plain') queue.push(queued(at, fields, place));
        if (one.kind === 'no chat') queue.push(queued(at, { ...fields, chat: undefined }, place));
        if (one.kind === 'edited' || one.kind === 'other') {
          const { json } = queued(at, fields, place);
          const name = one.kind === 'edited' ? '"edited_message":' : '"channel_post":';
          queue.push({ at, json: json.replace('"message":', name) });
        }
        if (one.kind === 'not an object') {
          queue.push({ at, json: ['1', 'null', '"update_id"', '[]'][random(4)] });
        }
        if (one.kind === 'goes back') {
          queue.push({ ...queued(at - 1 - random(50), fields, place) });
        }
        if (one.kind === 'none') {
          const own = random(3) === 0;
          if (own) unnumberedStops++;
          queue.push(queued(at, own ? { ...size, ...fromUser, text: 'stop' } : fields, 'none'));
        }
        if (one.kind === 'stop') {
          mustCome.push(at);
          queue.push(queued(at, { ...fromUser, text: `stop${'!'.repeat(mustCome.length)}` }));
        }
      }
      if (run % 100 === 7) {
        queue.push(queued(at++, { caption: tooLongToSearch }, 'none'));
      }
      queue.push(userStop(at));
      const total = queue.length - 1;

      load(queue);
      api.requests.length = 0;
      const got: string[] = [];
      const told: TelegramFault[] = [];
      let used: number | undefined;
      const chat = adapter({
        offsetPath: join(folder, `o${run}`),
        onFault: (fault) => told.push(fault),
        timing: { ...TIMING, pollSeconds: 0, firstPauseMs: 0, maxPauseMs: 0 },
      });
      chat.onMessage(async (message) => {
        got.push(message.text);
        if (message.text === 'stop') used ??= polls().length;
      });
      // Ten for each update before it, and a few: counted, so that no time matters.
      const bound = 10 + 10 * total;
      await until(() => expect(used ?? polls().length > bound).toBeTruthy());
      await chat.close();
      expect(used, `run ${run}: no "stop" within ${bound} requests`).toBeLessThanOrEqual(bound);

      // Every other "stop" of the user that can be read came too. Only where no number was to be
      // had, and the newest were asked for, may one have been dropped, and then that is told.
      const blind = offsets().some((offset) => (offset as number) < 0);
      const missing = mustCome.filter((_, i) => !got.includes(`stop${'!'.repeat(i + 1)}`));
      if (missing.length > 0) expect([run, blind]).toEqual([run, true]);
      if (missing.length > 0 || unnumberedStops > 0) expect(told).toContain('messages_missed');
    }
  }, 300_000);

  test.each([
    ['a number known', true, ['bad_update', 'messages_missed']],
    ['none known', false, ['bad_update']],
  ] as const)(
    'one without a number that stays, with %s, is told once, and a new one again',
    async (_, known, once) => {
      // It ignores the offset, so what is in it stays whatever is asked.
      const queue = [queued(100, {}, 'none')];
      const answer: Answer = (response) => {
        api.next('getUpdates', answer);
        reply(response, 200, `{"ok":true,"result":[${queue.map((one) => one.json).join()}]}`);
      };
      if (known) answerWith({ ok: true, result: [{ update_id: 99 }] });
      api.next('getUpdates', answer);
      listening({ timing: { ...TIMING, firstPauseMs: 1, maxPauseMs: 1 } });
      await until(() => expect(polls().length).toBeGreaterThan(20));
      expect(faults).toEqual(once);
      // Another behind it, the user's own "stop" without a number: told, not handled.
      queue.push(queued(101, { ...fromUser, text: 'stop' }, 'none'));
      await until(() => expect(faults.length).toBeGreaterThan(once.length));
      const now = polls().length;
      await until(() => expect(polls().length).toBeGreaterThan(now + 20));
      expect(faults.filter((fault) => fault === 'messages_missed')).toHaveLength(known ? 2 : 1);
      expect(texts()).toEqual([]);
    },
  );

  // Each "stop" here is the user's own and is lost. No reply between the two is read whole.
  const lostStop = (at: number) =>
    queued(at, { ...fromUser, text: 'stop', reply_to_message: { rich_message: huge() } });
  const numberless = (at: number) =>
    queued(at, { ...fromUser, rich_message: huge(), text: 'stop' }, 'none');
  test.each([
    ['both with a number', lostStop, lostStop],
    ['the first without one', numberless, lostStop],
    ['the second without one', lostStop, numberless],
  ])('two lost messages in a row, %s, are each told', async (_, first, second) => {
    serve()([queued(99, {}), first(100), second(101), userStop(102)]);
    listening({ timing: { ...TIMING, firstPauseMs: 0, maxPauseMs: 0 } });
    await until(() => expect(texts()).toEqual(['hi', 'stop']));
    expect(faults.filter((fault) => fault === 'messages_missed')).toHaveLength(2);
  });

  test('stuck messages that differ only in their words are each told', async () => {
    // Nothing but the text tells them apart.
    const bare = (text: string) =>
      `{"ok":true,"result":[{"message":{"from":{"id":${FAKE_USER}},` +
      `"chat":{"id":${FAKE_USER}},"text":"${text}"}}]}`;
    answerWith({ ok: true, result: [{ update_id: 99 }] });
    answerWith(bare('stop'));
    answerWith(bare('stop!'));
    listening({ timing: { ...TIMING, firstPauseMs: 0, maxPauseMs: 0 } });
    await marker();
    expect(faults).toEqual(['messages_missed', 'messages_missed']);
  });

  test('a stuck message seen while few are asked for is told once', async () => {
    answerWith({ ok: true, result: [{ update_id: 99 }] });
    // Too much for one reply, so fewer are asked for; then one without a number, then two.
    answerWith(crowded('"update_id":100,'));
    const one = JSON.stringify({ message: api.message({ from: stranger, chat: undefined }) });
    const other = JSON.stringify({ message: api.message({ from: stranger, chat: undefined }) });
    answerWith(`{"ok":true,"result":[${one}]}`);
    answerWith(`{"ok":true,"result":[${one},${other}]}`);
    listening({ timing: { ...TIMING, firstPauseMs: 0, maxPauseMs: 0 } });
    await marker();
    expect(limits().slice(1, 4)).toEqual([100, 1, 100]);
    expect(faults).toEqual(['bad_reply', 'bad_update', 'messages_missed']);
  });

  test('a number past what a reply may hold does not unstick it', async () => {
    const without = JSON.stringify({ message: api.message({ text: 'x' }) });
    answerWith({ ok: true, result: [{ update_id: 99 }] });
    answerWith(`{"ok":true,"result":[${`${without},`.repeat(100)}{"update_id":900}]}`);
    listening({ timing: { ...TIMING, firstPauseMs: 0, maxPauseMs: 0 } });
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(3));
    expect(offsets()[2]).toBe(200);
  });
});

describe('with no number known, a loss is told', () => {
  const missed = () => faults.filter((fault) => fault === 'messages_missed').length;
  const quick = { ...TIMING, firstPauseMs: 0, maxPauseMs: 0 };

  /** Lets many polls go by: what stays the same is not told of again. */
  async function settled() {
    const now = polls().length;
    await until(() => expect(polls().length).toBeGreaterThan(now + 10));
  }

  test.each([
    [
      '150 without a number, then "stop" and 60 more',
      150,
      {},
      60,
      (body: Record<string, unknown>) => body.offset === -100,
    ],
    [
      'one of 17 MB without a number, then "stop" and another',
      1,
      { caption: 'a'.repeat(17 * MAX_REPLY_BYTES) },
      1,
      (body: Record<string, unknown>) => body.offset === -1 && body.limit === 100,
    ],
  ])('%s', async (_, before, fields, after, when) => {
    const many = (from: number, count: number) =>
      Array.from({ length: count }, (__, i) => queued(from + i, fields, 'none'));
    let added = false;
    let toldBefore: number | undefined;
    // They arrive in the pause after a reply, and the next request drops the "stop". What was told
    // before it is counted when that request is answered.
    serve((body, add) => {
      if (added) toldBefore ??= missed();
      else if (when(body)) {
        added = true;
        add(userStop(2000), ...many(2001, after));
      }
    })(many(1000, before));
    listening({ timing: { ...quick, firstPauseMs: 200, maxPauseMs: 200 } });
    await until(() => expect(missed()).toBeGreaterThan(toldBefore!));
    // Also with nothing new since.
    await settled();
    expect(missed()).toBe(toldBefore! + 1);
    expect(texts()).toEqual([]);
  });

  test('with fewer than were asked for, none was dropped, so nothing is told', async () => {
    const one = () => ({ message: api.message({ from: stranger, chat: undefined }) });
    answerWith({ ok: true, result: Array.from({ length: 100 }, one) });
    answerWith({ ok: true, result: [one()] });
    listening({ timing: quick });
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(3));
    expect(offsets()[1]).toBe(-100);
    expect(faults).toEqual(['bad_update', 'messages_missed', 'bad_update']);
  });

  test('one too big by its length or by its parts is known for the same', async () => {
    // Two are too long for one reply, and one alone has too many parts.
    const from = { id: 5, first_name: '\u00e9' };
    const fields = { from, rich_message: huge(), caption: 'a'.repeat((MAX_REPLY_BYTES * 3) / 5) };
    serve()([queued(100, fields, 'none'), queued(101, fields, 'none')]);
    listening({ timing: quick });
    await until(() => expect(offsets()).toContain(-25));
    expect(missed()).toBe(1);
  });

  test('the newest one is asked for at the least, never all from the start', async () => {
    answerWith(crowded(''), 30);
    api.say('stop');
    listening({ timing: quick });
    await until(() => expect(texts()).toEqual(['stop']));
    expect(offsets()).toContain(-1);
    expect(offsets()).not.toContain(0);
  });
});

describe('what one reply leaves behind for the next', () => {
  const stuck = () => ({ ok: true, result: [{ message: api.message({ chat: undefined }) }] });
  const numbered = crowded('"update_id":500,');

  test('after a stuck reply, one too big is cut again, not passed over', async () => {
    answerWith(crowded(''), 2);
    answerWith(stuck());
    answerWith(numbered);
    listening();
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(5));
    expect(offsets()[4]).toBeUndefined();
  });

  test('a number found behind, after a loss that was told, is told again', async () => {
    answerWith(stuck());
    answerWith(crowded(''), 2);
    answerWith(numbered);
    api.nextId = 501;
    listening();
    await marker();
    expect(faults).toEqual(['messages_missed', 'bad_reply', 'messages_missed']);
  });

  test('one passed over by count, after a loss that was told, is told again', async () => {
    const load = serve();
    const lost = queued(100, { ...fromUser, rich_message: huge() });
    load([queued(99, {}), lost, queued(101, { ...fromUser, rich_message: huge() }, 'none')]);
    listening({ timing: { ...TIMING, firstPauseMs: 0, maxPauseMs: 0 } });
    await until(() =>
      expect(faults.filter((fault) => fault === 'messages_missed')).toHaveLength(2),
    );
  });

  test('an old one too big that comes again is told once', async () => {
    answerWith(numbered, 5);
    api.nextId = 501;
    listening();
    await marker();
    expect(faults).toEqual(['bad_reply', 'messages_missed']);
  });

  test('with a number known, stuck replies are each followed by the same short pause', async () => {
    answerWith({ ok: true, result: [{ update_id: 99 }] });
    for (let i = 0; i < 3; i++) answerWith(stuck());
    api.nextId = 200;
    const slept = timers(20, 40, 80);
    listening();
    await marker();
    expect(slept()).toEqual([20, 20, 20]);
  });

  test.each([
    ['one that was read', () => [{ ok: true, result: [{ update_id: 10 }] }]],
    ['one too big, passed over by its number', () => [numbered, numbered]],
    ['a number found behind', () => [crowded(''), crowded(''), numbered]],
  ])('after %s, the next pause is the first again', async (_, replies) => {
    const failure = () => api.next('getUpdates', (r) => refuse(r, 500, 'x'));
    failure();
    for (const body of replies()) answerWith(body);
    failure();
    api.nextId = 501;
    const slept = timers(20, 40, 80);
    listening();
    await marker();
    expect(slept()).toEqual([20, 20]);
  });

  /** A number that is known, and then more than a day gone by. */
  function staleNumber() {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    answerWith({ ok: true, result: [{ update_id: 900 }] });
    api.next('getUpdates', (r) => {
      now.mockReturnValue(1_000_000 + 25 * 3_600_000);
      reply(r, 200, { ok: true, result: [] });
    });
  }

  test('by a number too old, a stuck reply is not passed over', async () => {
    staleNumber();
    answerWith(stuck(), 2);
    listening();
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(5));
    expect(offsets().slice(2, 5)).toEqual([undefined, undefined, undefined]);
  });

  test('with a number too old, the same one too big is told once', async () => {
    staleNumber();
    answerWith(crowded(''), 8);
    listening();
    await until(() => expect(polls().length).toBeGreaterThanOrEqual(11));
    expect(faults).toEqual(['bad_reply', 'messages_missed']);
  });
});

describe('the event loop gets a turn', () => {
  test('between the messages of one reply', async () => {
    for (let i = 0; i < 20; i++) api.say(`${i}`);
    let turned = true;
    const turns: boolean[] = [];
    adapter().onMessage(async () => {
      turns.push(turned);
      turned = false;
      setImmediate(() => (turned = true));
    });
    await until(() => expect(turns).toHaveLength(20));
    expect(turns).not.toContain(false);
  });

  test('between the end of a reply and its parsing', async () => {
    let turned: boolean | undefined;
    const atParsing: (boolean | undefined)[] = [];
    const request = http.request;
    vi.spyOn(http, 'request').mockImplementation((...all: any[]) => {
      const made = (request as any)(...all);
      made.on('response', (response: http.IncomingMessage) =>
        response.on('end', () => {
          turned = false;
          setImmediate(() => (turned = true));
        }),
      );
      return made;
    });
    const parse = JSON.parse;
    vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
      if (text.startsWith('{"ok":true,"result":[]')) atParsing.push(turned);
      return parse(text, reviver);
    });
    answerWith({ ok: true, result: [] });
    listening();
    await until(() => expect(atParsing.length).toBeGreaterThanOrEqual(1));
    expect(atParsing[0]).toBe(true);
  });
});

describe('the connection of the polls', () => {
  const empty = { ok: true, result: [] };

  test('is kept, and each message goes on one of its own', async () => {
    const chat = listening();
    api.say('one');
    await until(() => expect(texts()).toEqual(['one']));
    await marker();
    expect(polls().length).toBeGreaterThanOrEqual(2);
    expect(api.connections).toBe(1);
    await chat.send('x');
    await chat.send('y');
    expect(api.connections).toBe(3);
  });

  test('many polls on it leave nothing behind on the connection', async () => {
    const warnings: string[] = [];
    const note = (warning: Error) => warnings.push(warning.name);
    process.on('warning', note);
    listening();
    for (let i = 0; i < 15; i++) await marker(`${i}`);
    expect(api.connections).toBe(1);
    expect(warnings).toEqual([]);
    process.off('warning', note);
  });

  test.each([
    ['as the next poll arrives', false],
    ['right after a reply', true],
  ])('closed by the server %s, it is replaced without a fault or a pause', async (_, after) => {
    api.next('getUpdates', (response) => {
      const socket = response.socket!;
      reply(response, 200, empty);
      if (after) response.on('finish', () => socket.end());
    });
    if (!after) api.next('getUpdates', (response) => void response.socket!.destroy());
    api.say('stop');
    const slept = timers(20);
    listening();
    await until(() => expect(texts()).toEqual(['stop']));
    expect(faults).toEqual([]);
    expect(api.connections).toBe(2);
    // Only the one after the empty list that was not held.
    expect(slept().length).toBeLessThanOrEqual(1);
  });

  test('a second reply to one poll is never taken for the reply to the next', async () => {
    const forged = JSON.stringify({
      ok: true,
      result: [{ update_id: 900, message: api.message({ text: 'forged' }) }],
    });
    api.next('getUpdates', (response) => {
      const body = JSON.stringify(empty);
      const one = (text: string) =>
        `HTTP/1.1 200 OK\r\ncontent-length: ${Buffer.byteLength(text)}\r\n\r\n${text}`;
      response.socket!.write(one(body) + one(forged));
    });
    listening();
    await marker();
    expect(texts()).toEqual(['marker']);
  });

  test('over TLS is kept too, to the same host', async () => {
    const request = vi.spyOn(https, 'request').mockImplementation(() => {
      throw new Error('x');
    });
    const chat = listening({ testPort: undefined });
    await until(() => expect(request).toHaveBeenCalled());
    await chat.close();
    const options = request.mock.calls[0][0] as https.RequestOptions;
    expect(options).toMatchObject({ hostname: 'api.telegram.org', rejectUnauthorized: true });
    expect(options.agent).toBeInstanceOf(https.Agent);
    expect((options.agent as https.Agent & { keepAlive: boolean }).keepAlive).toBe(true);
  });
});

describe('what else must hold', () => {
  const update = (id: number, text: string, date = api.now()) => ({
    update_id: id,
    message: api.message({ text, date }),
  });

  test.each([
    ['far too high a number', { offset: Number.MAX_SAFE_INTEGER, date: 2_000_000_000 }],
    ['a higher number in the same second', { offset: 900, date: 1_700_000_000 }],
    ['far too high a number and time', { offset: 9e15, date: 9e15 }],
  ])('a saved offset with %s swallows no "stop"', async (_, offset) => {
    api.now = () => (offset.date < 9e15 ? offset.date : 1_700_000_000);
    writeFileSync(offsetPath, JSON.stringify(offset));
    api.say('Stop.');
    listening();
    await until(() => expect(texts()).toEqual(['Stop.']));
  });

  test('a saved time from days ahead is not believed, so nothing is kept back', async () => {
    writeFileSync(offsetPath, JSON.stringify({ offset: 9e15, date: 9e15 }));
    api.say('start');
    listening();
    await until(() => expect(texts()).toEqual(['start']));
    expect(faults).toEqual(['offset_unreadable']);
  });

  test('the saved time is the latest seen', async () => {
    api.say('one', { date: 200 });
    api.say('two', { date: 100 });
    listening();
    await until(() => expect(saved()).toEqual({ offset: 502, date: 200 }));
  });

  test('no more than were asked for are taken from a reply', async () => {
    answerWith({ ok: true, result: Array.from({ length: 105 }, (_, i) => update(i + 1, `${i}`)) });
    api.nextId = 200;
    listening();
    await marker();
    expect(texts()).toEqual([...Array.from({ length: 100 }, (_, i) => `${i}`), 'marker']);
  });

  test('what was handled is remembered when it cannot be saved', async () => {
    const same = { ok: true, result: [update(500, 'one')] };
    answerWith(same, 2);
    api.nextId = 501;
    listening({ offsetPath: join(folder, 'no-such-folder', 'telegram.json') });
    await marker();
    expect(texts()).toEqual(['one', 'marker']);
  });

  test('the file is on disk before it takes the place of the old one', async () => {
    listening();
    disk.length = 0;
    api.say('one');
    await until(() => expect(disk).toHaveLength(3));
    expect(disk).toEqual(['sync file', 'rename', 'sync folder']);
  });

  test('429 cannot ask for a wait of more than five minutes', async () => {
    api.next('getUpdates', (r) => refuse(r, 429, 'x', { retry_after: 1e9 }));
    const slept = timers(300_000, 1e12);
    listening();
    await until(() => expect(slept()).toEqual([300_000]));
  });

  test.each([
    ['connect', true],
    ['secureConnect', false],
  ])('over TLS, "%s" leaves a failed send certainly unsent: %s', async (event, unsent) => {
    vi.spyOn(https, 'request').mockImplementation(() => {
      const request = Object.assign(new EventEmitter(), {
        destroy() {},
        end() {
          const socket = new EventEmitter();
          request.emit('socket', socket);
          socket.emit(event);
          request.emit('error', new Error('x'));
        },
      });
      return request as never;
    });
    await expect(adapter({ testPort: undefined }).send('x')).rejects.toMatchObject({
      certainlyNotSent: unsent,
    });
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
    const long = { pollSeconds: 30, firstPauseMs: 60_000, maxPauseMs: 60_000 };
    const chat = listening({ timing: { ...TIMING, ...long } });
    await until(() => expect(polls()).toHaveLength(1));
    await pause(30);
    const told = [...faults];
    // The waits it cuts short last 30 s and more.
    let ended = false;
    void chat.close().then(() => (ended = true));
    await vi.waitFor(() => expect(ended).toBe(true), { timeout: 10_000, interval: 5 });
    api.say('stop');
    await until(() => expect(api.openConnections).toBe(0));
    // The fake's own timer for a poll ends with its connection.
    await until(() => expect(resources().length).toBeLessThanOrEqual(before));
    expect(received).toEqual([]);
    expect(polls()).toHaveLength(1);
    // What ends because of the closing is no fault.
    expect(faults).toEqual(told);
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
    running = await startGate({ home, clock, chat: adapter(), say: () => {}, toolLimit: inPlace });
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
    await until(() => expect(api.sent.at(-1)).toContain('it is forwarded or quoted'));
    expect(api.sent).toHaveLength(before + 1);
    clock.advance(1000);
    api.say('start');
    await until(() => expect(stopped()).toBe(false));
  });

  test('a scheduled "stop" stops it, and a scheduled "start" does not start it', async () => {
    await start();
    api.say('stop', { is_from_offline: true });
    await until(() => expect(stopped()).toBe(true));
    clock.advance(1000);
    api.say('start', { is_from_offline: true });
    await until(() => expect(api.pending).toHaveLength(0));
    expect(stopped()).toBe(true);
  });
});
