// The connection to the AI service, against a loopback imitation of it. Nothing here shows what
// Anthropic does.

import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { drop, held, json } from '../fakes/loopback.ts';
import { order } from '../fakes/mail.ts';
import { FAKE_API_KEY, FakeReaderApi, message } from '../fakes/reader-api.ts';
import { ANTHROPIC_URL, AnthropicReader, type ReaderOptions } from '../src/mail/anthropic.ts';
import { MailError } from '../src/mail/types.ts';

const INPUT = {
  subject: 'A made-up bill',
  text: 'Your bill of $64.00 is due on January 14.',
  arrived: '2026-03-02',
  timeZone: 'America/Los_Angeles',
};

let api: FakeReaderApi;
let asked: string[];
let open: AnthropicReader[];

beforeEach(async () => {
  api = await FakeReaderApi.start();
  asked = [];
  open = [];
});
afterEach(async () => {
  open.forEach((reader) => reader.close());
  await api.close();
});

function connect(extra: Partial<ReaderOptions> = {}) {
  const reader = new AnthropicReader({
    apiKey: FAKE_API_KEY,
    beforeRequest: (kind) => void asked.push(kind),
    url: api.url,
    timeoutMs: 2000,
    ...extra,
  });
  open.push(reader);
  return reader;
}

/** The kind and `sent` of a `MailError` that does not hold the key or the mail. */
async function failure(call: Promise<unknown>): Promise<[string, boolean]> {
  const error = await call.then(
    () => expect.fail('it succeeded'),
    (thrown: unknown) => thrown as MailError,
  );
  expect(error).toBeInstanceOf(MailError);
  expect(error).toMatchObject({ message: error.kind });
  expect(error.cause).toBeUndefined();
  const shown = inspect(error, { showHidden: true, depth: 9 });
  for (const secret of [FAKE_API_KEY, INPUT.text]) expect(shown).not.toContain(secret);
  return [error.kind, error.sent];
}

const body = () => JSON.parse(api.requests[0]!.body);

describe('the request', () => {
  test('goes to Anthropic', () => {
    expect(ANTHROPIC_URL).toBe('https://api.anthropic.com/v1/messages');
  });

  test('is one POST with the key and the version', async () => {
    expect(await connect().read(INPUT)).toEqual({ findings: [] });
    expect(api.requests).toHaveLength(1);
    const [{ method, url, headers }] = api.requests as [(typeof api.requests)[0]];
    expect([method, url]).toEqual(['POST', '/v1/messages']);
    expect(headers).toMatchObject({
      'x-api-key': FAKE_API_KEY,
      'anthropic-version': '2026-10-21',
      'content-type': 'application/json',
    });
    expect(headers.authorization).toBeUndefined();
    expect(asked).toEqual(['not_calendar']);
  });

  test('has exactly these parts: no tools, no cache, no files', async () => {
    await connect().read(INPUT);
    const sent = body();
    expect(Object.keys(sent).sort()).toEqual(
      ['max_tokens', 'messages', 'model', 'output_config', 'system', 'thinking'].sort(),
    );
    expect(sent).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 1000,
      thinking: { type: 'disabled' },
    });
    expect(Object.keys(sent.output_config)).toEqual(['format']);
    expect(Object.keys(sent.output_config.format)).toEqual(['type', 'schema']);
    expect(sent.output_config.format.type).toBe('json_schema');
  });

  test('asks for the findings of the interface, with nothing else allowed', async () => {
    await connect().read(INPUT);
    const { schema } = body().output_config.format;
    expect(schema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(schema.required).toEqual(['findings']);
    const item = schema.properties.findings.items;
    const fields = 'kind date start end amount currency otherZone words'.split(' ');
    expect(item).toMatchObject({ type: 'object', additionalProperties: false, required: fields });
    expect(Object.keys(item.properties)).toEqual(fields);
    expect(item.properties.kind.enum).toEqual([
      'bill',
      'appointment',
      'booking',
      'event',
      'deadline',
    ]);
  });

  test('holds the mail only in the user’s message, as JSON', async () => {
    const extra = { ...INPUT, from: 'sender@example.com', id: 'mail1' };
    await connect().read(extra);
    const { messages, ...rest } = body();
    expect(messages).toEqual([{ role: 'user', content: JSON.stringify(INPUT) }]);
    for (const value of Object.values(INPUT)) {
      expect(JSON.stringify(rest)).not.toContain(value);
    }
  });

  test('has the same instructions and schema for every mail', async () => {
    const reader = connect();
    await reader.read(INPUT);
    await reader.read({ ...INPUT, subject: 'Another', text: order('x') }).catch(() => {});
    const [first, second] = api.requests.map((request) => {
      const { messages: _, ...rest } = JSON.parse(request.body);
      return rest;
    });
    expect(second).toEqual(first);
  });

  test('holds the first 10,000 characters of the text', async () => {
    await connect().read({ ...INPUT, text: `${'a'.repeat(10_000)}b` });
    expect(JSON.parse(body().messages[0].content).text).toBe('a'.repeat(10_000));
  });

  test('is not sent if the gate’s check throws, and what it threw is passed on', async () => {
    const stop = new Error('stop');
    const reader = connect({
      beforeRequest: () => {
        throw stop;
      },
    });
    await expect(reader.read(INPUT)).rejects.toBe(stop);
    expect(api.requests).toEqual([]);
  });
});

describe('the answer', () => {
  test('is the JSON of the one text block, not yet trusted', async () => {
    const answer = { findings: [{ kind: 'bill' }], more: 1 };
    expect(await connect().read({ ...INPUT, text: order(answer) })).toEqual(answer);
  });

  const right = message('{"findings":[]}');
  const text = { type: 'text', text: '{"findings":[]}' };
  test.each<[string, unknown]>([
    ['cut at the limit', { ...right, stop_reason: 'max_tokens' }],
    ['refused', { ...right, stop_reason: 'refusal' }],
    ['asking for a tool', { ...right, stop_reason: 'tool_use' }],
    ['without a block', { ...right, content: [] }],
    ['with two blocks', { ...right, content: [text, text] }],
    ['with another block', { ...right, content: [{ type: 'tool_use', name: 'send' }] }],
    ['with a text that is no JSON', message(`Sure! ${FAKE_API_KEY}`)],
    ['an error', { type: 'error', error: { message: FAKE_API_KEY } }],
    ['nothing', null],
  ])('%s is thrown away', async (_, reply) => {
    api.next((response) => json(response, reply));
    expect(await failure(connect().read(INPUT))).toEqual(['bad_reply', true]);
    expect(api.requests).toHaveLength(1);
  });

  test('a reply that is no JSON is thrown away', async () => {
    api.next((response) => response.end(`{"cut ${FAKE_API_KEY}`));
    expect(await failure(connect().read(INPUT))).toEqual(['bad_reply', true]);
  });

  test('a reply over 64 KB is too large', async () => {
    api.next((response) => json(response, message('x'.repeat(100_000))));
    expect(await failure(connect().read(INPUT))).toEqual(['too_large', true]);
  });
});

describe('what goes wrong: the mail is sent once', () => {
  test.each<[number, string]>([
    [400, 'refused'],
    [401, 'auth_expired'],
    [403, 'auth_expired'],
    [413, 'too_large'],
    [421, 'unreachable'],
    [429, 'unreachable'],
    [500, 'unreachable'],
    [529, 'unreachable'],
  ])('the status %i is %s', async (status, kind) => {
    api.next((response) => json(response, { error: { message: FAKE_API_KEY } }, status));
    expect(await failure(connect().read(INPUT))).toEqual([kind, true]);
    expect(api.requests).toHaveLength(1);
  });

  test('a redirect is not followed', async () => {
    api.next((response) => void response.writeHead(307, { location: api.url }).end());
    expect(await failure(connect().read(INPUT))).toEqual(['unreachable', true]);
    expect(api.requests).toHaveLength(1);
  });

  test('a lost answer counts as sent', async () => {
    api.next(drop);
    expect(await failure(connect().read(INPUT))).toEqual(['unreachable', true]);
    expect(api.requests).toHaveLength(1);
  });

  test('a broken-off reply counts as sent', async () => {
    api.next((response) => {
      response.writeHead(200, { 'content-length': '500' });
      response.write('{', () => response.socket?.destroy());
    });
    expect(await failure(connect().read(INPUT))).toEqual(['unreachable', true]);
    expect(api.requests).toHaveLength(1);
  });

  test('a reply that does not come ends at the time limit', async () => {
    api.next(() => {});
    expect(await failure(connect({ timeoutMs: 200 }).read(INPUT))).toEqual(['unreachable', true]);
    expect(api.requests).toHaveLength(1);
  });

  test('no connection is the one case in which it certainly did not leave', async () => {
    const gone = await FakeReaderApi.start();
    await gone.close();
    expect(await failure(connect({ url: gone.url }).read(INPUT))).toEqual(['unreachable', false]);
  });

  test('closing ends a call that is under way, and sends none after it', async () => {
    const reader = connect({ timeoutMs: 60_000 });
    const slow = held<unknown>(() => {});
    api.next(slow.answer);
    const pending = failure(reader.read(INPUT));
    await slow.arrived;
    reader.close();
    expect(await pending).toEqual(['unreachable', true]);
    expect(await failure(reader.read(INPUT))).toEqual(['unreachable', false]);
    expect(api.requests).toHaveLength(1);
  });
});

describe('the key', () => {
  test.each(['', 'made-up\nkey', 'made-up key ', 'made-up-ключ'])(
    '%j is refused, and not repeated',
    (apiKey) => {
      expect(() => connect({ apiKey })).toThrow(/^not an API key$/);
    },
  );

  test('is not shown by printing the reader', async () => {
    const reader = connect();
    await reader.read(INPUT);
    const shown = inspect(reader, { showHidden: true, depth: 9 }) + JSON.stringify(reader);
    expect(shown).not.toContain(FAKE_API_KEY);
  });

  test.each(['http://example.com/v1/messages', 'https://u:hunter2@example.com/v1/messages'])(
    'goes to no address like %s',
    (url) => {
      expect(() => connect({ url })).toThrow(/^the address must be https/);
    },
  );
});
