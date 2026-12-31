// Calls the tools of one of Google's MCP servers: MCP 2026-07-28, stateless, so one POST a call,
// with no `initialize` and no session. Proven only against `fakes/google-mcp.ts`: no request of
// this code has ever reached Google.
//
// Every reply is outside data. What is not expected is refused, and an error holds only its kind.
// Nothing is sent again. After a write there are two answers only: a kind that says it is certain
// that nothing changed, or `unknown_result`.

import { z } from 'zod';
import { tooManyMarksAt } from '../marks.ts';
import { GoogleError, safeAddress, sendOnce, textOf, type GoogleErrorKind } from './http.ts';
import type { GoogleSignIn } from './signin.ts';

const PROTOCOL = '2026-07-28';
const CLIENT_META = {
  'io.modelcontextprotocol/protocolVersion': PROTOCOL,
  'io.modelcontextprotocol/clientInfo': { name: 'inky', version: '0.0.0' },
  'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
};
/** The one answer ever given to an approval form: this call, this once. */
const APPROVAL = {
  approval_choice: { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } },
};
/** It is sent back with the answer. */
const MAX_REQUEST_STATE = 64 * 1024;
/** The statuses that say the call was not carried out. */
const REFUSALS = new Map<number, GoogleErrorKind>([
  [400, 'turned_down'],
  [401, 'try_again'],
  [403, 'turned_down'],
  [429, 'try_again'],
]);
/** JSON-RPC: the call needs a form, and the client did not say that it shows forms. */
const FORM_NOT_DECLARED = -32021;
/** Reasons of a failed tool that say it did nothing. */
const REFUSED_REASONS = new Set<unknown>(['UserDeniedAction', 'AdminPolicyBlock']);

export type McpClientOptions = {
  url: string;
  signIn: GoogleSignIn;
  /** The only tools that may be called. */
  tools: readonly string[];
  /** Called synchronously immediately before every call. What it throws is passed on. */
  beforeRequest: () => void;
  timeoutMs: number;
  /** Of a reply. */
  maxBytes: number;
  /** Commas and opening brackets of a reply, outside strings; also its lines, as an event stream. */
  maxMarks: number;
};

export type McpCall = {
  /** True if the tool can change something. */
  writes: boolean;
  /**
   * With it, an approval form is answered with "once". It is called synchronously right before
   * that answer is sent, which what it throws prevents.
   */
  allowOnce?: () => void;
};

const message = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.number(),
  method: z.never().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number() }).optional(),
});

const toolResult = z.object({
  resultType: z.enum(['complete', 'input_required']),
  isError: z.boolean().optional(),
  structuredContent: z.looseObject({}).optional(),
  content: z.array(z.unknown()).optional(),
  _meta: z
    .object({ 'google.com/error': z.object({ details: z.array(z.unknown()) }).optional() })
    .optional(),
});

/** The only form that is answered. Anything more that it asks for is not known, so it is not. */
const approvalForm = z.object({
  requestState: z.string().min(1).max(MAX_REQUEST_STATE),
  inputRequests: z.strictObject({
    approval_choice: z.object({
      method: z.literal('elicitation/create'),
      params: z.object({
        mode: z.literal('form'),
        requestedSchema: z.object({
          properties: z.strictObject({
            approval_choice: z.object({ enum: z.array(z.unknown()) }),
          }),
        }),
      }),
    }),
  }),
});

/** A result that asks for something, of whatever kind, and holds no output. */
const asking = z.object({
  inputRequests: z
    .record(z.string(), z.object({ method: z.string() }))
    .refine((requests) => Object.keys(requests).length > 0),
  structuredContent: z.never().optional(),
  content: z.never().optional(),
});

const textBlock = z.object({ type: z.literal('text'), text: z.string() });

type Found = { output: object } | { form: unknown } | { refused: GoogleErrorKind };

/** JSON of a reply. It is counted first, so that no shape makes parsing it delay "stop" long. */
function parse(text: string, maxMarks: number): unknown {
  if (tooManyMarksAt(text, maxMarks) >= 0) throw new GoogleError('too_large');
  return JSON.parse(text);
}

/** The data of the one event of a stream. More than one, a notification included, is refused. */
function onlyEvent(stream: string, maxLines: number): string {
  const lines = stream.split(/\r\n|\r|\n/, maxLines + 1);
  if (lines.length > maxLines) throw new GoogleError('too_large');
  if (lines.pop() !== '') throw new Error('a line without its end');
  const events: string[] = [];
  let data: string[] = [];
  for (const line of lines) {
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    if (line !== '') continue;
    // An event ends at an empty line. One without data is only a sign of life.
    const whole = data.join('\n');
    if (whole !== '') events.push(whole);
    data = [];
  }
  if (events.length !== 1 || data.length > 0) throw new Error('not one event');
  return events[0]!;
}

/** Which of the two places Google puts a tool's output in is not known, so both are taken. */
function outputOf(result: z.infer<typeof toolResult>, maxMarks: number): object {
  if (result.structuredContent) return result.structuredContent;
  const [block, ...more] = result.content ?? [];
  if (more.length > 0) throw new Error('more than one block');
  return z.looseObject({}).parse(parse(textBlock.parse(block).text, maxMarks));
}

/** What the reply to call `id` says. Throws for whatever is not expected. */
function readReply(type: string, body: string, id: number, maxMarks: number): Found {
  const media = type.split(';')[0]!.trim().toLowerCase();
  if (media !== 'application/json' && media !== 'text/event-stream') throw new Error('type');
  const json = media === 'application/json' ? body : onlyEvent(body, maxMarks);
  const reply = message.parse(parse(json, maxMarks));
  if (reply.id !== id || (reply.error === undefined) === (reply.result === undefined)) {
    throw new Error('not the reply to this call');
  }
  if (reply.error) {
    if (reply.error.code === FORM_NOT_DECLARED) return { refused: 'needs_approval' };
    throw new Error('an error');
  }
  const result = toolResult.parse(reply.result);
  if (result.resultType === 'input_required') {
    asking.parse(reply.result);
    return { form: reply.result };
  }
  if (result.isError) {
    const details = result._meta?.['google.com/error']?.details ?? [];
    const reasons = details.map((one) => (one as { reason?: unknown } | null)?.reason);
    if (reasons.some((reason) => REFUSED_REASONS.has(reason))) return { refused: 'turned_down' };
    throw new Error('the tool failed');
  }
  return { output: outputOf(result, maxMarks) };
}

/** What to send the form's call again with, or nothing for a form that is not answered. */
function approvalOf(form: unknown) {
  const read = approvalForm.safeParse(form);
  if (!read.success) return undefined;
  const { requestState, inputRequests } = read.data;
  const { properties } = inputRequests.approval_choice.params.requestedSchema;
  if (!properties.approval_choice.enum.includes('ALLOW_ONCE')) return undefined;
  return { requestState, inputResponses: APPROVAL };
}

// Replies are parsed one for each turn of the event loop, over all clients, so that "stop" is read
// between two of them.
let queue: Promise<void> = Promise.resolve();
function nextTurn(): Promise<void> {
  queue = queue.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
  return queue;
}

export class McpClient {
  #url: string;
  #signIn: GoogleSignIn;
  #tools: ReadonlySet<string>;
  #beforeRequest: () => void;
  #timeoutMs: number;
  #maxBytes: number;
  #maxMarks: number;
  #id = 0;
  #open: Parameters<typeof sendOnce>[2] = new Set();
  #closed = false;

  constructor(options: McpClientOptions) {
    this.#url = safeAddress(options.url);
    this.#signIn = options.signIn;
    this.#tools = new Set(options.tools);
    this.#beforeRequest = options.beforeRequest;
    this.#timeoutMs = options.timeoutMs;
    this.#maxBytes = options.maxBytes;
    this.#maxMarks = options.maxMarks;
  }

  /**
   * The output of the tool: an object that nothing is known about yet. A call that Google answers
   * with a form has done nothing. If what `allowOnce` or `beforeRequest` throws then keeps the
   * answer from being sent, it is marked `nothingDone`.
   */
  async call(
    tool: string,
    args: Record<string, unknown>,
    { writes, allowOnce }: McpCall,
  ): Promise<unknown> {
    if (!this.#tools.has(tool)) throw new GoogleError('turned_down');
    // A copy, so that a form's answer goes with exactly what was first sent.
    const params = { name: tool, arguments: structuredClone(args), _meta: CLIENT_META };

    let found = await this.#ask(params, writes);
    if ('form' in found) {
      const approval = allowOnce ? approvalOf(found.form) : undefined;
      if (!approval) throw new GoogleError('needs_approval');
      found = await this.#ask({ ...params, ...approval }, writes, allowOnce);
    }
    if ('form' in found) throw new GoogleError('needs_approval');
    if ('refused' in found) throw new GoogleError(found.refused);
    return found.output;
  }

  /** Ends what is being sent, the sign-in's refresh included, and sends nothing more. */
  close(): void {
    this.#closed = true;
    this.#signIn.close();
    for (const request of this.#open) request.destroy();
  }

  /** One request, after a token refresh if one is needed. `allowOnce`: it answers a form. */
  async #ask(params: { name: string }, writes: boolean, allowOnce?: () => void): Promise<Found> {
    const id = ++this.#id;
    let token: string;
    try {
      token = await this.#signIn.token();
      if (this.#closed) throw new GoogleError('unreachable');
      // No `await` between these and the send.
      allowOnce?.();
      this.#beforeRequest();
    } catch (error) {
      if (allowOnce && error instanceof Error && !(error instanceof GoogleError)) {
        Object.assign(error, { nothingDone: true });
      }
      throw error;
    }
    const sending = sendOnce(
      new URL(this.#url),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'accept-language': 'en',
          'mcp-protocol-version': PROTOCOL,
          // From memory of the specification; Google's pages do not name these two.
          'mcp-method': 'tools/call',
          'mcp-name': params.name,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }),
        timeoutMs: this.#timeoutMs,
      },
      this.#open,
    );

    let response: Awaited<typeof sending>;
    try {
      response = await sending;
    } catch (maybeSent) {
      throw new GoogleError(writes && maybeSent !== false ? 'unknown_result' : 'unreachable');
    }
    const status = response.statusCode!;
    if (status !== 200) {
      response.destroy();
      // The next call gets a new token. This one is not sent again.
      if (status === 401) this.#signIn.forget();
      throw new GoogleError(REFUSALS.get(status) ?? (writes ? 'unknown_result' : 'unreachable'));
    }
    let body: string;
    try {
      body = await textOf(response, this.#maxBytes);
    } catch (error) {
      if (writes) throw new GoogleError('unknown_result');
      throw new GoogleError(error instanceof GoogleError ? 'too_large' : 'unreachable');
    }
    await nextTurn();
    try {
      return readReply(response.headers['content-type'] ?? '', body, id, this.#maxMarks);
    } catch (error) {
      // No error is passed on: it can quote the reply.
      if (writes) throw new GoogleError('unknown_result');
      throw new GoogleError(error instanceof GoogleError ? 'too_large' : 'tool_failed');
    }
  }
}
