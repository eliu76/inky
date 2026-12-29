// The client of Google's MCP servers, against a loopback imitation: the call and what comes back.
// Nothing here shows what Google itself does.

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { describe, expect, test } from 'vitest';
import {
  answerWith,
  drop,
  json,
  messageFor,
  send,
  sse,
  toolError,
  toolOutput,
  type Answer,
} from '../fakes/google-mcp.ts';
import type { McpClientOptions } from '../src/google/mcp.ts';
import {
  ALLOWED,
  ARGS,
  connect,
  env,
  failure,
  OUTPUT,
  READ,
  setUp,
  WRITE,
} from './support/google-mcp.ts';

setUp();

/** The same call as a read and as a write, each with a queued answer. */
async function kinds(answer: Answer, extra: Partial<McpClientOptions> = {}) {
  const client = connect(extra);
  env.fake.next(answer);
  const read = await failure(client.call('get_event', ARGS, READ));
  env.fake.next(answer);
  const write = await failure(client.call('delete_event', ARGS, ALLOWED));
  // Each call was sent once.
  expect(env.fake.requests).toHaveLength(2);
  return [read, write];
}

/** An answer made from the reply that would be right. */
const replying =
  (change: (right: ReturnType<typeof messageFor>) => unknown): Answer =>
  (response, request) =>
    json(response, change(messageFor(request, toolOutput(OUTPUT))));

describe('a call', () => {
  test('is one POST with the headers and the message of MCP 2026-07-28', async () => {
    env.fake.next(answerWith(toolOutput(OUTPUT)));
    expect(await connect().call('get_event', ARGS, READ)).toEqual(OUTPUT);
    const [request] = env.fake.requests;
    expect(request).toMatchObject({ method: 'POST', url: '/mcp/v1' });
    expect(request!.headers).toMatchObject({
      authorization: 'Bearer made-up-access-token-1',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'accept-language': 'en',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'get_event',
    });
    expect(request!.headers['mcp-session-id']).toBeUndefined();
    expect(request!.message).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'get_event',
        arguments: ARGS,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'inky', version: '0.0.0' },
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
        },
      },
    });
    expect(env.allowed).toEqual(['token_refresh', 'request']);
  });

  test.each<[string, Answer]>([
    ['JSON', answerWith(toolOutput(OUTPUT))],
    [
      'an event stream',
      (response, request) => sse(response, messageFor(request, toolOutput(OUTPUT))),
    ],
    [
      'a stream with a sign of life, CRLF and data over two lines',
      (response, request) => {
        const text = JSON.stringify(messageFor(request, toolOutput(OUTPUT)));
        const rest = text.slice(1);
        send(
          response,
          'text/event-stream; charset=utf-8',
          `:\r\ndata:\r\n\r\ndata: {\r\ndata: ${rest}\r\n\r\n`,
        );
      },
    ],
    ['structured output only', answerWith({ resultType: 'complete', structuredContent: OUTPUT })],
    [
      'output as text only',
      answerWith({ resultType: 'complete', content: [{ type: 'text', text: '{"id":"abc123"}' }] }),
    ],
  ])('takes %s', async (_, answer) => {
    env.fake.next(answer);
    expect(await connect().call('get_event', ARGS, READ)).toEqual(OUTPUT);
  });

  test.each(['respond_to_event', 'Get_event', ''])(
    'of the tool "%s", which is not listed, sends nothing',
    async (tool) => {
      expect(await failure(connect().call(tool, ARGS, ALLOWED))).toBe('turned_down');
      expect([...env.fake.requests, ...env.fake.refreshes]).toEqual([]);
      expect(env.allowed).toEqual([]);
    },
  );

  test('has its own id', async () => {
    const client = connect();
    for (let i = 0; i < 2; i++) {
      env.fake.next(answerWith(toolOutput(OUTPUT)));
      await client.call('get_event', ARGS, READ);
    }
    expect(env.fake.requests.map((r) => r.message.id)).toEqual([1, 2]);
  });
});

describe('a reply that is not expected fails a read, and leaves a write unknown', () => {
  const complete = { resultType: 'complete' };
  const block = { type: 'text', text: '{}' };

  test.each<[string, Answer]>([
    ['the wrong id', replying((right) => ({ ...right, id: right.id + 1 }))],
    ['the id as text', replying((right) => ({ ...right, id: String(right.id) }))],
    ['no id', replying(({ id, ...right }) => right)],
    ['no JSON-RPC', replying(({ jsonrpc, ...right }) => right)],
    ['a request from the server', replying((right) => ({ ...right, method: 'sampling' }))],
    ['a result and an error', replying((right) => ({ ...right, error: { code: 1 } }))],
    ['a result beside "form not declared"', replying((r) => ({ ...r, error: { code: -32021 } }))],
    [
      'a stream in another type',
      (response, request) => {
        const right = JSON.stringify(messageFor(request, toolOutput(OUTPUT)));
        send(response, 'text/html', `data: ${right}\n\n`);
      },
    ],
    [
      'an event and the start of another',
      (response, request) => {
        const right = JSON.stringify(messageFor(request, toolOutput(OUTPUT)));
        send(response, 'text/event-stream', `data: ${right}\n\ndata: {}\n`);
      },
    ],
    ['neither', replying(({ result, ...right }) => right)],
    ['a batch', replying((right) => [right])],
    ['an error', replying(({ result, ...right }) => ({ ...right, error: { code: -32603 } }))],
    ['no result type', answerWith({ structuredContent: OUTPUT })],
    ['another result type', answerWith({ resultType: 'task', structuredContent: OUTPUT })],
    ['no output', answerWith(complete)],
    ['output that is a list', answerWith({ ...complete, structuredContent: [OUTPUT] })],
    ['text that is not JSON', answerWith({ ...complete, content: [{ ...block, text: 'Done' }] })],
    ['text that is a number', answerWith({ ...complete, content: [{ ...block, text: '7' }] })],
    ['two blocks', answerWith({ ...complete, content: [block, block] })],
    ['a failed tool', answerWith(toolError())],
    ['a failed tool with another reason', answerWith(toolError('NotFound'))],
    ['not JSON', (response) => send(response, 'application/json', 'no')],
    ['another type', (response) => send(response, 'text/html', '{}')],
    [
      'two messages',
      (response, request) => {
        const right = messageFor(request, toolOutput(OUTPUT));
        sse(response, right, right);
      },
    ],
    [
      'a notification before the reply',
      (response, request) =>
        sse(
          response,
          { jsonrpc: '2.0', method: 'notifications/message', params: {} },
          messageFor(request, toolOutput(OUTPUT)),
        ),
    ],
    ['a stream with no event', (response) => send(response, 'text/event-stream', ': hello\n\n')],
    [
      'a stream that ends inside an event',
      (response, request) => {
        const right = JSON.stringify(messageFor(request, toolOutput(OUTPUT)));
        send(response, 'text/event-stream', `data: ${right}\n`);
      },
    ],
  ])('%s', async (_, answer) => {
    expect(await kinds(answer)).toEqual(['tool_failed', 'unknown_result']);
  });

  const many = `[${'0,'.repeat(2000)}0]`;
  test.each<[string, Answer]>([
    ['too long', (response) => send(response, 'application/json', ' '.repeat(100_001))],
    [
      'a huge event stream',
      (response) => send(response, 'text/event-stream', `data: ${'0'.repeat(100_001)}\n\n`),
    ],
    [
      'a stream of too many lines',
      (response) => send(response, 'text/event-stream', '\n'.repeat(2000)),
    ],
    ['too many marks', answerWith(toolOutput({ all: JSON.parse(many) }))],
    [
      'too many marks behind a quote in a comment of a stream',
      (response, request) => {
        const right = messageFor(request, toolOutput({ all: JSON.parse(many) }));
        send(response, 'text/event-stream', `: "\ndata: ${JSON.stringify(right)}\n\n`);
      },
    ],
    [
      'too many marks in the output as text',
      answerWith({ ...complete, content: [{ type: 'text', text: `{"all":${many}}` }] }),
    ],
  ])('%s', async (_, answer) => {
    expect(await kinds(answer)).toEqual(['too_large', 'unknown_result']);
  });

  test.each<[string, Answer]>([
    ['a lost reply', drop],
    [
      'a reply that is cut off',
      (response) => {
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
        response.write('{', () => response.socket!.destroy());
      },
    ],
    ['status 500', (response) => json(response, {}, 500)],
    ['status 404', (response) => json(response, {}, 404)],
    ['status 421', (response) => json(response, {}, 421)],
    ['a redirect', (response) => void response.writeHead(307, { location: env.fake.url }).end()],
  ])('%s', async (_, answer) => {
    expect(await kinds(answer)).toEqual(['unreachable', 'unknown_result']);
  });

  test('no reply in time', async () => {
    expect(await kinds(() => {}, { timeoutMs: 100 })).toEqual(['unreachable', 'unknown_result']);
  });
});

describe('a certain refusal', () => {
  const notDeclared: Answer = (response, request) =>
    json(response, { jsonrpc: '2.0', id: request.message.id, error: { code: -32021 } });

  test.each<[string, Answer, string]>([
    ['status 400', (response) => json(response, {}, 400), 'turned_down'],
    ['status 401', (response) => json(response, {}, 401), 'try_again'],
    ['status 403', (response) => json(response, {}, 403), 'turned_down'],
    ['status 429', (response) => json(response, {}, 429), 'try_again'],
    ['UserDeniedAction', answerWith(toolError('UserDeniedAction')), 'turned_down'],
    ['AdminPolicyBlock', answerWith(toolError('AdminPolicyBlock')), 'turned_down'],
    ['a form that was not declared', notDeclared, 'needs_approval'],
  ])('%s is known for a read and a write', async (_, answer, kind) => {
    expect(await kinds(answer)).toEqual([kind, kind]);
  });

  test('after a 401 the next call gets a new token', async () => {
    const client = connect();
    env.fake.next((response) => json(response, {}, 401));
    await failure(client.call('get_event', ARGS, READ));
    env.fake.next(answerWith(toolOutput(OUTPUT)));
    await client.call('get_event', ARGS, READ);
    expect(env.fake.refreshes).toHaveLength(2);
    expect(env.fake.requests).toHaveLength(2);
  });

  test('no connection', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    const client = connect({ url: `http://127.0.0.1:${port}/mcp/v1` });
    expect(await failure(client.call('delete_event', ARGS, WRITE))).toBe('unreachable');
  });

  test('a token that cannot be had: nothing is sent', async () => {
    env.fake.nextToken((response) => json(response, { error: 'invalid_grant' }, 400));
    expect(await failure(connect().call('delete_event', ARGS, WRITE))).toBe('auth_expired');
    expect(env.fake.requests).toEqual([]);
  });
});

describe('where it may send', () => {
  test.each(['http://example.com/mcp/v1', 'https://calendarmcp.googleapis.com/mcp/v1?key=1'])(
    '%s is refused',
    (url) => expect(() => connect({ url })).toThrow(/^the address must be https/),
  );

  test('printing it shows no secret', async () => {
    const client = connect();
    env.fake.next(answerWith(toolOutput(OUTPUT)));
    await client.call('get_event', ARGS, READ);
    const shown = inspect(client, { showHidden: true, depth: 9 }) + JSON.stringify(client);
    expect(shown).not.toContain('made-up-');
  });
});
