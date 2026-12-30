// The connection to the mailbox, against a loopback imitation of Google's Gmail MCP server. Nothing
// here shows what Google does.

import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import { FakeGmailMcp, MAIL_ADDRESS, MAIL_CREDENTIALS } from '../fakes/gmail-mcp.ts';
import { FakeMailbox } from '../fakes/mail.ts';
import { approvalForm, drop, held, json, messageFor, toolOutput } from '../fakes/mcp-server.ts';
import { GMAIL_MCP_URL, GmailBox, type GmailBoxOptions } from '../src/mail/gmail.ts';
import { MailError } from '../src/mail/types.ts';

const SINCE = '2026/02/16';
const SCOPE = 'https://www.googleapis.com/auth';
const SECRETS = [...Object.values(MAIL_CREDENTIALS), MAIL_ADDRESS, 'made-up-access-token'];

let clock: FakeClock;
let mailbox: FakeMailbox;
let fake: FakeGmailMcp;
let asked: string[];
let open: GmailBox[];

beforeEach(async () => {
  clock = new FakeClock();
  mailbox = new FakeMailbox(clock);
  fake = await FakeGmailMcp.start(mailbox);
  asked = [];
  open = [];
});
afterEach(async () => {
  open.forEach((box) => box.close());
  await fake.close();
});

function connect(extra: Partial<GmailBoxOptions> = {}) {
  const box = new GmailBox({
    address: MAIL_ADDRESS,
    credentials: MAIL_CREDENTIALS,
    clock,
    beforeRequest: (kind) => void asked.push(kind),
    url: fake.url,
    tokenUrl: fake.tokenUrl,
    timeoutMs: 2000,
    ...extra,
  });
  open.push(box);
  return box;
}

/** The kind and `sent` of a `MailError` that holds nothing secret. */
async function failure(call: Promise<unknown>): Promise<[string, boolean]> {
  const error = await call.then(
    () => expect.fail('it succeeded'),
    (thrown: unknown) => thrown as MailError,
  );
  expect(error).toBeInstanceOf(MailError);
  expect(error).toMatchObject({ message: error.kind });
  expect(error.cause).toBeUndefined();
  const shown = inspect(error, { showHidden: true, depth: 9 });
  for (const secret of SECRETS) expect(shown).not.toContain(secret);
  return [error.kind, error.sent];
}

/** The next tool call gets this output, whatever it asked. */
const nextOutput = (output: unknown) =>
  fake.next((response, request) =>
    json(response, messageFor(request, toolOutput(output as object))),
  );

const calls = () => fake.requests.map(({ message }) => message.params);

test('the address of the real server is Google’s', () => {
  expect(GMAIL_MCP_URL).toBe('https://gmailmcp.googleapis.com/mcp/v1');
});

describe('the two tools', () => {
  test('search the inbox since a date, page by page', async () => {
    const box = connect();
    expect(await box.list(SINCE)).toEqual({ threads: [] });
    mailbox.add({ id: 'a' });
    clock.advance(1000);
    mailbox.add({ id: 'b' });
    mailbox.pageSize = 1;
    expect(await box.list(SINCE)).toEqual({
      threads: [{ threadId: 'thread-b', count: 1, ids: ['b'] }],
      next: 'page-1',
    });
    expect(await box.list(SINCE, 'page-1')).toEqual({
      threads: [{ threadId: 'thread-a', count: 1, ids: ['a'] }],
    });
    const search = {
      query: 'in:inbox after:2026/02/16',
      pageSize: 50,
      view: 'THREAD_VIEW_METADATA_ONLY',
    };
    expect(calls().map(({ name, arguments: args }) => [name, args])).toEqual([
      ['search_threads', search],
      ['search_threads', search],
      ['search_threads', { ...search, pageToken: 'page-1' }],
    ]);
  });

  test('read one conversation, its inbox mail only', async () => {
    const box = connect();
    const mail = mailbox.add({ id: 'a', threadId: 't' });
    mailbox.add({ id: 'bin', threadId: 't', labels: ['TRASH'] });
    mailbox.add({ id: 'junk', threadId: 't', labels: ['SPAM'] });
    expect(await box.read('t')).toEqual([
      {
        id: 'a',
        at: mail.at,
        subject: mail.subject,
        text: mail.text,
        from: mail.from,
        fromName: mail.fromName,
      },
    ]);
    expect(calls().map(({ name, arguments: args }) => [name, args])).toEqual([
      ['get_thread', { threadId: 't', messageFormat: 'PLAIN_TEXT' }],
    ]);
  });

  test('take the time of `date` where there is no `internalDate`, and of that first', async () => {
    const box = connect();
    fake.internalDate = false;
    const mail = mailbox.add({ threadId: 't' });
    expect((await box.read('t'))[0]!.at).toBe(mail.at);
    const one = { id: 'x', sender: 'a@example.com', labelIds: ['INBOX'] };
    nextOutput({
      id: 't',
      messages: [{ ...one, date: '2026-01-01T00:00:00Z', internalDate: '5000' }],
    });
    expect(await box.read('t')).toEqual([
      { id: 'x', at: 5000, subject: '', text: '', from: 'a@example.com', fromName: '' },
    ]);
  });

  test('name the sender by the entry of its own address', async () => {
    nextOutput({
      id: 't',
      messages: [
        {
          id: 'x',
          sender: 'a@example.com',
          addressDisplayNames: [
            { emailAddress: 'other@example.com', displayName: 'Not the sender' },
            { emailAddress: 'a@example.com', displayName: 'The Sender' },
          ],
          internalDate: '1',
          labelIds: ['INBOX'],
        },
      ],
    });
    expect((await connect().read('t'))[0]).toMatchObject({ fromName: 'The Sender' });
  });

  test.each(['2026-02-16', '2026/02/16 older_than:1d', '2026/2/16', ''])(
    'nothing is sent for the date %j',
    async (since) => {
      expect(await failure(connect().list(since))).toEqual(['refused', false]);
      expect([...fake.refreshes, ...fake.requests]).toEqual([]);
    },
  );

  test('pass the gate’s check before every request, as no calendar request', async () => {
    const box = connect();
    await box.list(SINCE);
    await box.list(SINCE);
    expect(asked).toEqual(['token_refresh', 'not_calendar', 'not_calendar']);
  });

  test.each(['token_refresh', 'not_calendar'])(
    'send nothing if the check before %s throws',
    async (refused) => {
      const stop = new Error('stop');
      const box = connect({
        beforeRequest: (kind) => {
          if (kind === refused) throw stop;
        },
      });
      await expect(box.list(SINCE)).rejects.toBe(stop);
      await expect(box.read('t')).rejects.toBe(stop);
      expect(fake.requests).toEqual([]);
    },
  );
});

describe('the mailbox that is opened', () => {
  const refused = async (box = connect()) => {
    expect(await failure(box.list(SINCE))).toEqual(['wrong_mailbox', false]);
    expect(await failure(box.read('t'))).toEqual(['wrong_mailbox', false]);
    expect(fake.requests).toEqual([]);
  };

  test('is not another address', async () => {
    fake.address = 'private@example.com';
    await refused();
  });

  test('is not one the token does not name', async () => {
    fake.address = undefined;
    await refused();
  });

  test.each<[string, object]>([
    ['is not verified', { email: MAIL_ADDRESS, email_verified: false }],
    ['has no word on being verified', { email: MAIL_ADDRESS }],
    ['is verified in a text only', { email: MAIL_ADDRESS, email_verified: 'true' }],
    ['is missing', { email_verified: true }],
  ])('is not one whose address %s', async (_, claims) => {
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const reply = {
      access_token: 'made-up-access-token',
      expires_in: 3600,
      scope: `${SCOPE}/gmail.readonly`,
      id_token: `e30.${payload}.eA`,
    };
    fake.nextToken((response) => json(response, reply));
    fake.nextToken((response) => json(response, reply));
    await refused();
  });

  test.each(['not-a-token', 'e30.!!!.eA', ''])(
    'is not one with the id_token %j',
    async (idToken) => {
      const reply = {
        access_token: 'made-up-access-token',
        scope: `${SCOPE}/gmail.readonly`,
        id_token: idToken,
      };
      fake.nextToken((response) => json(response, reply));
      expect(await failure(connect().list(SINCE))).toEqual(['wrong_mailbox', false]);
      expect(fake.requests).toEqual([]);
    },
  );

  test.each([
    `${SCOPE}/gmail.readonly openid https://mail.google.com/`,
    `${SCOPE}/gmail.readonly ${SCOPE}/gmail.send`,
    `${SCOPE}/gmail.modify`,
    `${SCOPE}/gmail.readonly ${SCOPE}/calendar`,
    `${SCOPE}/gmail.readonly profile`,
    '',
  ])('is not opened with the scope %j', async (scope) => {
    fake.scope = scope;
    await refused();
  });

  test('may name the scope `email` in either way, and the address in capitals', async () => {
    fake.scope = `openid email ${SCOPE}/gmail.readonly`;
    expect(await connect().list(SINCE)).toEqual({ threads: [] });
    fake.scope = `${SCOPE}/gmail.readonly openid ${SCOPE}/userinfo.email`;
    expect(await connect({ address: 'Inky.Inbox@Example.com' }).list(SINCE)).toEqual({
      threads: [],
    });
  });

  test('is checked again for every new token', async () => {
    const box = connect();
    await box.list(SINCE);
    fake.address = 'private@example.com';
    clock.advance(3600_000);
    expect(await failure(box.list(SINCE))).toEqual(['wrong_mailbox', false]);
    expect(fake.requests).toHaveLength(1);
    fake.address = MAIL_ADDRESS;
    expect(await box.list(SINCE)).toEqual({ threads: [] });
  });

  test('is checked for the very token that a call is sent with', async () => {
    // Without `expires_in` every call gets a new token.
    const reply = (email: string) => {
      const claims = JSON.stringify({ email, email_verified: true });
      return {
        access_token: 'made-up-access-token',
        scope: `${SCOPE}/gmail.readonly`,
        id_token: `e30.${Buffer.from(claims).toString('base64url')}.eA`,
      };
    };
    const box = connect();
    fake.nextToken((response) => json(response, reply(MAIL_ADDRESS)));
    nextOutput({});
    await box.list(SINCE);
    fake.nextToken((response) => json(response, reply('private@example.com')));
    expect(await failure(box.list(SINCE))).toEqual(['wrong_mailbox', false]);
    expect(fake.requests).toHaveLength(1);
  });
});

describe('what goes wrong', () => {
  test('ended access gives no call', async () => {
    mailbox.authExpired = true;
    expect(await failure(connect().list(SINCE))).toEqual(['auth_expired', false]);
    expect(fake.requests).toEqual([]);
  });

  test('a token address that does not answer gives no call', async () => {
    fake.nextToken(drop);
    expect(await failure(connect().list(SINCE))).toEqual(['unreachable', false]);
    expect(fake.requests).toEqual([]);
  });

  test('a lost answer leaves the request sent, and it is not sent again', async () => {
    mailbox.offline = true;
    expect(await failure(connect().list(SINCE))).toEqual(['unreachable', true]);
    expect(fake.requests).toHaveLength(1);
  });

  test.each<[number, string]>([
    [400, 'refused'],
    [401, 'unreachable'],
    [403, 'refused'],
    [429, 'unreachable'],
    [500, 'unreachable'],
  ])('the status %i is %s', async (status, kind) => {
    fake.next((response) => json(response, { error: MAIL_ADDRESS }, status));
    expect(await failure(connect().list(SINCE))).toEqual([kind, true]);
    expect(fake.requests).toHaveLength(1);
  });

  test('a form is never answered', async () => {
    const box = connect();
    for (let i = 0; i < 2; i++) {
      fake.next((response, request) => json(response, messageFor(request, approvalForm())));
    }
    expect(await failure(box.list(SINCE))).toEqual(['needs_approval', true]);
    expect(await failure(box.read('t'))).toEqual(['needs_approval', true]);
    expect(calls()).toHaveLength(2);
    expect(calls().some((params) => params.inputResponses !== undefined)).toBe(false);
  });

  test('a reply over 4 MB is too large', async () => {
    const box = connect();
    // The imitation writes it twice, as Google may: about 3 MB, then about 5 MB.
    mailbox.add({ threadId: 's', text: 'x'.repeat(1.5 * 1024 * 1024) });
    expect(await box.read('s')).toHaveLength(1);
    fake.requests.length = 0;
    mailbox.add({ threadId: 't', text: 'x'.repeat(2.5 * 1024 * 1024) });
    expect(await failure(box.read('t'))).toEqual(['too_large', true]);
    expect(fake.requests).toHaveLength(1);
  });

  const listed = { id: 't', messageCount: 1, messages: [{ id: 'a' }] };
  test.each<[string, unknown]>([
    ['another reply', { messages: [] }],
    ['a field more', { threads: [], note: MAIL_ADDRESS }],
    ['threads of another type', { threads: 'none' }],
    ['more threads than asked for', { threads: Array(51).fill(listed) }],
    ['a thread without an ID', { threads: [{ messageCount: 1 }] }],
    ['an ID with a space', { threads: [{ ...listed, id: 'a b' }] }],
    ['a count that is none', { threads: [{ ...listed, messageCount: -1 }] }],
    ['a message without an ID', { threads: [{ ...listed, messages: [{}] }] }],
    ['an endless page token', { threads: [listed], nextPageToken: 'p'.repeat(9000) }],
  ])('a search answered with %s is refused', async (_, output) => {
    nextOutput(output);
    expect(await failure(connect().list(SINCE))).toEqual(['bad_reply', true]);
  });

  const one = {
    id: 'a',
    sender: 'a@example.com',
    internalDate: '1',
    labelIds: ['INBOX'],
  };
  test.each<[string, unknown]>([
    ['nothing', {}],
    ['another conversation', { id: 'other', messages: [one] }],
    ['too many messages', { id: 't', messages: Array(501).fill(one) }],
    ['a message without sender', { id: 't', messages: [{ ...one, sender: undefined }] }],
    ['a message without a time', { id: 't', messages: [{ ...one, internalDate: undefined }] }],
    ['a time that is no number', { id: 't', messages: [{ ...one, internalDate: 'soon' }] }],
    [
      'a date that is none',
      { id: 't', messages: [{ ...one, internalDate: undefined, date: 'soon' }] },
    ],
    ['a subject of another type', { id: 't', messages: [{ ...one, subject: 5 }] }],
    ['a text of another type', { id: 't', messages: [{ ...one, plaintextBody: ['x'] }] }],
    ['labels of another type', { id: 't', messages: [{ ...one, labelIds: 'INBOX' }] }],
    ['an endless sender', { id: 't', messages: [{ ...one, sender: 'a'.repeat(3000) }] }],
  ])('a conversation answered with %s is refused', async (_, output) => {
    nextOutput(output);
    expect(await failure(connect().read('t'))).toEqual(['bad_reply', true]);
  });

  test('closing ends a call that is under way, and sends none after it', async () => {
    const box = connect({ timeoutMs: 60_000 });
    const slow = held<unknown>(() => {});
    fake.next(slow.answer);
    const pending = failure(box.list(SINCE));
    await slow.arrived;
    box.close();
    expect(await pending).toEqual(['unreachable', true]);
    expect(await failure(box.list(SINCE))).toEqual(['unreachable', false]);
    expect(fake.requests).toHaveLength(1);
  });

  test('printing it shows no secret', async () => {
    const box = connect();
    await box.list(SINCE);
    const shown = inspect(box, { showHidden: true, depth: 9 }) + JSON.stringify(box);
    for (const secret of SECRETS) expect(shown).not.toContain(secret);
  });
});
