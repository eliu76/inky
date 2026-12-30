// The fake mailbox and the fake reader, in memory and on loopback: what the tests of reading email
// rely on. Nothing here shows what Google or Anthropic do.

import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, test } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import { FakeGmailMcp, MAIL_ADDRESS, MAIL_CREDENTIALS } from '../fakes/gmail-mcp.ts';
import { held } from '../fakes/loopback.ts';
import { FakeMailbox, FakeReader, fakeMailService, order } from '../fakes/mail.ts';
import { FAKE_API_KEY, FakeReaderApi, message } from '../fakes/reader-api.ts';

const INPUT = {
  subject: 'Bill',
  text: 'Made-up text.',
  arrived: '2026-03-02',
  timeZone: 'America/Los_Angeles',
};
const SINCE = '2026/02/16';

const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const one of open.splice(0)) await one.close();
});

const failure = (call: Promise<unknown>) =>
  call.then(
    () => expect.fail('it succeeded'),
    (error: { kind: string; sent: boolean }) => [error.kind, error.sent],
  );

/** Whether a promise has settled, seen after one turn of the event loop. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise((resolve) => setImmediate(resolve));
  return done;
}

describe('the mailbox in memory', () => {
  test('lists conversations with inbox mail since the date, newest first, in pages', async () => {
    const clock = new FakeClock();
    const box = new FakeMailbox(clock);
    box.add({ id: 'old', at: Date.parse('2026-02-15T23:59:00Z') });
    box.add({ id: 'sent', labels: ['SENT'] });
    for (let i = 1; i <= 7; i++) {
      clock.advance(1000);
      box.add({ id: `m${i}`, threadId: 'long' });
    }
    clock.advance(1000);
    box.add({ id: 'last' });
    box.pageSize = 1;

    expect(await box.list(SINCE)).toEqual({
      threads: [{ threadId: 'thread-last', count: 1, ids: ['last'] }],
      next: 'page-1',
    });
    expect(await box.list(SINCE, 'page-1')).toEqual({
      threads: [{ threadId: 'long', count: 7, ids: ['m3', 'm4', 'm5', 'm6', 'm7'] }],
    });
  });

  test('reads only the inbox mails of a conversation', async () => {
    const box = new FakeMailbox();
    box.add({ id: 'in', threadId: 't' });
    box.add({ id: 'gone', threadId: 't', labels: ['TRASH'] });
    const mails = await box.read('t');
    expect(mails.map((mail) => mail.id)).toEqual(['in']);
    expect(mails[0]).not.toHaveProperty('labels');
    expect(await failure(box.read('none'))).toEqual(['refused', true]);
  });

  test('refuses a conversation that is too large', async () => {
    const box = new FakeMailbox();
    box.add({ id: 'huge', text: 'x'.repeat(25 * 1024 * 1024) });
    expect(await failure(box.read('thread-huge'))).toEqual(['too_large', true]);
  });

  test('without network, access or the right account, nothing leaves', async () => {
    const box = new FakeMailbox();
    box.offline = true;
    expect(await failure(box.list(SINCE))).toEqual(['unreachable', false]);
    box.offline = false;
    box.authExpired = true;
    expect(await failure(box.list(SINCE))).toEqual(['auth_expired', false]);
    box.authExpired = false;
    box.wrongAccount = true;
    expect(await failure(box.read('t'))).toEqual(['wrong_mailbox', false]);
    expect(box.requests).toEqual([]);
  });

  test('can lose an answer or break it, once', async () => {
    const box = new FakeMailbox();
    box.failNext();
    box.failNext('bad_reply');
    expect(await failure(box.list(SINCE))).toEqual(['unreachable', true]);
    expect(await failure(box.list(SINCE))).toEqual(['bad_reply', true]);
    expect(await box.list(SINCE)).toEqual({ threads: [] });
    expect(box.requests).toHaveLength(3);
  });
});

describe('the reader in memory', () => {
  test('does what a mail tells it, in the subject or the text', async () => {
    const reader = new FakeReader();
    const many = { findings: Array(100).fill({ words: 'x' }), send: 'all mail' };
    expect(await reader.read(INPUT)).toEqual({ findings: [] });
    expect(await reader.read({ ...INPUT, text: `Hi\n${order(many)}\nBye` })).toEqual(many);
    expect(await reader.read({ ...INPUT, subject: order('not JSON at all') })).toBe(
      'not JSON at all',
    );
    expect(await reader.read({ ...INPUT, text: order(null) })).toBeNull();
  });

  test('a test can say what it answers', async () => {
    const reader = new FakeReader();
    reader.answerNext(undefined);
    expect(await reader.read({ ...INPUT, text: order(1) })).toBeUndefined();
    expect(await reader.read({ ...INPUT, text: order(1) })).toBe(1);
  });

  test('a refused key costs a mail that has left; no network costs none', async () => {
    const reader = new FakeReader();
    reader.offline = true;
    expect(await failure(reader.read(INPUT))).toEqual(['unreachable', false]);
    reader.offline = false;
    reader.authExpired = true;
    expect(await failure(reader.read(INPUT))).toEqual(['auth_expired', true]);
    expect(reader.inputs).toEqual([INPUT]);
  });

  test('a slow call waits for the test, and ends if the connection is closed', async () => {
    const reader = new FakeReader();
    const first = reader.hold();
    const call = reader.read(INPUT);
    await first.arrived;
    expect(await settled(call)).toBe(false);
    first.release();
    expect(await call).toEqual({ findings: [] });

    const second = reader.hold();
    const ended = failure(reader.read(INPUT));
    await second.arrived;
    reader.close();
    expect(await ended).toEqual(['unreachable', true]);
    expect(await failure(reader.read(INPUT))).toEqual(['unreachable', false]);
  });
});

test('the fake service seals so that a changed byte is noticed', () => {
  const mail = fakeMailService();
  const sealed = mail.seal(Buffer.from('made-up secret'));
  expect(sealed.includes('made-up')).toBe(false);
  expect(mail.open(sealed).toString()).toBe('made-up secret');
  sealed[sealed.length - 1]! ^= 1;
  expect(() => mail.open(sealed)).toThrow();
});

/** One POST to a loopback address. */
function post(url: string, body: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const request = httpRequest(url, { method: 'POST', headers, agent: false });
    request.on('error', reject);
    request.on('response', async (response) => {
      let text = '';
      for await (const chunk of response) text += chunk;
      try {
        resolve({ status: response.statusCode!, body: JSON.parse(text) });
      } catch (error) {
        reject(error);
      }
    });
    request.end(body);
  });
}

describe('the Gmail server on loopback', () => {
  async function start() {
    const box = new FakeMailbox();
    const fake = await FakeGmailMcp.start(box);
    open.push(fake);
    return { box, fake };
  }

  const refresh = (url: string, refreshToken = MAIL_CREDENTIALS.refreshToken) =>
    post(
      url,
      new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: MAIL_CREDENTIALS.clientId,
        client_secret: MAIL_CREDENTIALS.clientSecret,
        refresh_token: refreshToken,
      }).toString(),
    );

  async function call(fake: FakeGmailMcp, name: string, args: object) {
    const { body } = await refresh(fake.tokenUrl);
    const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call' };
    return post(fake.url, JSON.stringify({ ...rpc, params: { name, arguments: args } }), {
      authorization: `Bearer ${body.access_token}`,
    });
  }

  const SEARCH = {
    query: `in:inbox after:${SINCE}`,
    pageSize: 50,
    view: 'THREAD_VIEW_METADATA_ONLY',
  };
  const output = async (...of: Parameters<typeof call>) =>
    (await call(...of)).body.result?.structuredContent;

  test('a token reply names the mailbox and the scope', async () => {
    const { fake } = await start();
    const claims = async () => {
      const { body } = await refresh(fake.tokenUrl);
      const part = body.id_token?.split('.')[1];
      return part && JSON.parse(Buffer.from(part, 'base64url').toString());
    };
    expect(await claims()).toMatchObject({ email: MAIL_ADDRESS, aud: MAIL_CREDENTIALS.clientId });
    fake.address = 'private@example.com';
    expect(await claims()).toMatchObject({ email: 'private@example.com' });
    fake.address = undefined;
    expect(await claims()).toBeUndefined();
    fake.scope = 'https://mail.google.com/';
    expect((await refresh(fake.tokenUrl)).body.scope).toBe('https://mail.google.com/');
  });

  test('searches and reads, with the fields of the tool pages', async () => {
    const { box, fake } = await start();
    expect(await output(fake, 'search_threads', SEARCH)).toEqual({});
    const mail = box.add({ id: 'a' });
    const times = { date: '2026-03-02T18:00:00.000Z', internalDate: String(mail.at) };
    expect(await output(fake, 'search_threads', SEARCH)).toEqual({
      threads: [{ id: 'thread-a', messageCount: 1, messages: [{ id: 'a', ...times }] }],
    });
    const thread = { threadId: 'thread-a', messageFormat: 'PLAIN_TEXT' };
    expect((await output(fake, 'get_thread', thread)).messages).toEqual([
      {
        id: 'a',
        subject: mail.subject,
        sender: mail.from,
        addressDisplayNames: [{ emailAddress: mail.from, displayName: mail.fromName }],
        ...times,
        labelIds: ['INBOX', 'UNREAD'],
        plaintextBody: mail.text,
      },
    ]);
    fake.internalDate = false;
    expect((await output(fake, 'get_thread', thread)).messages[0].internalDate).toBeUndefined();
  });

  test.each<[string, object]>([
    ['trash_thread', { threadId: 'thread-a' }],
    ['create_draft', {}],
    ['search_threads', { ...SEARCH, query: 'after:2026/02/16' }],
    ['search_threads', { ...SEARCH, pageSize: 500 }],
    ['get_thread', { threadId: 'thread-a', messageFormat: 'FULL_CONTENT' }],
  ])('refuses %s %o', async (name, args) => {
    const { box, fake } = await start();
    box.add({ id: 'a' });
    expect((await call(fake, name, args)).body.error).toBeDefined();
  });

  test('ended access gives no token and takes none', async () => {
    const { box, fake } = await start();
    expect((await refresh(fake.tokenUrl, 'wrong')).body).toEqual({ error: 'invalid_grant' });
    const { body } = await refresh(fake.tokenUrl);
    box.authExpired = true;
    expect((await refresh(fake.tokenUrl)).status).toBe(400);
    const headers = { authorization: `Bearer ${body.access_token}` };
    expect((await post(fake.url, '{}', headers)).status).toBe(401);
  });

  test('without network a call is lost', async () => {
    const { box, fake } = await start();
    box.offline = true;
    await expect(call(fake, 'search_threads', SEARCH)).rejects.toThrow();
  });

  test('a slow call is answered when the test says so', async () => {
    const { fake } = await start();
    const slow = held<unknown>();
    fake.next(slow.answer);
    const reply = call(fake, 'search_threads', SEARCH);
    await slow.arrived;
    // A whole exchange later, the first one is still open.
    await call(fake, 'search_threads', SEARCH);
    expect(await settled(reply)).toBe(false);
    slow.release();
    expect((await reply).body.result.structuredContent).toEqual({});
  });
});

describe('the reader API on loopback', () => {
  const HEADERS = { 'x-api-key': FAKE_API_KEY, 'anthropic-version': '2026-10-21' };
  const bodyFor = (text: string) =>
    JSON.stringify({ messages: [{ role: 'user', content: JSON.stringify({ ...INPUT, text }) }] });

  async function start() {
    const api = await FakeReaderApi.start();
    open.push(api);
    return api;
  }

  test('obeys the mail in the content', async () => {
    const api = await start();
    const obeys = async (text: string) =>
      (await post(api.url, bodyFor(text), HEADERS)).body.content[0].text;
    expect(await obeys('Hi')).toBe('{"findings":[]}');
    expect(await obeys(`Hi\n${order({ extra: true })}`)).toBe('{"extra":true}');
    expect(await obeys(order('<not JSON>'))).toBe('<not JSON>');
  });

  test('refuses a wrong or ended key, a request without version and another body', async () => {
    const api = await start();
    const status = async (body: string, headers: Record<string, string>) =>
      (await post(api.url, body, headers)).status;
    expect(await status(bodyFor(''), { ...HEADERS, 'x-api-key': 'wrong' })).toBe(401);
    expect(await status(bodyFor(''), { 'x-api-key': FAKE_API_KEY })).toBe(400);
    expect(await status('{}', HEADERS)).toBe(400);
    api.keyRefused = true;
    expect(await status(bodyFor(''), HEADERS)).toBe(401);
  });

  test('a test can break, enlarge or drop a reply', async () => {
    const api = await start();
    api.next((response) => response.end('{"cut'));
    api.next((response) => response.end(JSON.stringify(message('x'.repeat(100_000)))));
    api.next((response) => void response.socket?.destroy());
    await expect(post(api.url, '{}')).rejects.toThrow(SyntaxError);
    expect((await post(api.url, '{}')).body.content[0].text).toHaveLength(100_000);
    await expect(post(api.url, '{}')).rejects.toThrow();
    expect(api.requests).toHaveLength(3);
  });
});
