// One call of the check to Google, and what its reply shows. The request is that of
// `src/google/mcp.ts`; the reply is read here for its form, not only for its output.

import { GoogleError, sendOnce, textOf } from '../src/google/http.ts';
import type { GoogleSignIn } from '../src/google/signin.ts';

export const PROTOCOL = '2026-07-28';

export type Json = Record<string, any>;

/** Ends the check. Its message is this program's own words: it is shown as it is. */
export class Ended extends Error {}

/** Google's fixed words only, so that nothing else of a reply is ever shown. */
export const word = (value: unknown): string => {
  if (value === undefined) return 'none';
  return typeof value === 'string' && /^[A-Za-z_]{1,40}$/.test(value) ? value : 'unexpected';
};

export type Reply = {
  http: number;
  /** A JSON-RPC error. */
  code?: number;
  resultType?: unknown;
  isError: boolean;
  /** `_meta["google.com/error"]`. */
  error?: Json;
  /** What the tool gave, if it gave an object and no error. */
  output?: Json;
  /** The reply asks for something. `choices` is empty if it is not the known approval form. */
  form?: { choices: string[]; state?: string };
  /** The user said no to Google's confirmation. */
  refused?: boolean;
  /** No reply came: whether the call was carried out is not known. */
  lost?: boolean;
  events: number;
  stream: boolean;
  blocks: number;
  structured: boolean;
};

export const number = (value: unknown): number => (typeof value === 'number' ? value : NaN);

/** The words of an error: numbers and fixed names, never its text. */
export function errorWords(reply: Reply): string {
  if (reply.refused) return 'you said no';
  if (reply.lost) return 'no answer';
  const parts = [`HTTP ${reply.http}`];
  if (reply.code !== undefined) parts.push(`error code ${number(reply.code)}`);
  if (reply.isError) parts.push('tool error');
  if (reply.error) {
    const reasons = [reply.error.details].flat().map((one) => word(one?.reason));
    parts.push(`code ${number(reply.error.code)}`, `status ${word(reply.error.status)}`);
    parts.push(`reason ${reasons.join('+')}`);
  } else if (reply.isError) parts.push('no error details');
  if (reply.form) parts.push('asked for confirmation');
  return parts.join(', ');
}

function read(http: number, type: string, body: string): Reply {
  const reply: Reply = {
    http,
    isError: false,
    events: 0,
    blocks: 0,
    structured: false,
    stream: type.includes('text/event-stream'),
  };
  let message: Json | undefined;
  try {
    const texts = reply.stream
      ? body.split(/\r?\n\r?\n/).map((event) =>
          event
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5))
            .join('\n'),
        )
      : [body];
    const messages = texts.filter((text) => text.trim() !== '').map((text) => JSON.parse(text));
    reply.events = messages.length;
    message = messages.find((one) => one?.result !== undefined || one?.error !== undefined);
  } catch {
    return reply;
  }
  if (message?.error) reply.code = message.error.code;
  const result: Json | undefined = message?.result;
  if (!result) return reply;
  reply.resultType = result.resultType;
  reply.isError = result.isError === true;
  reply.error = result._meta?.['google.com/error'];
  reply.blocks = Array.isArray(result.content) ? result.content.length : 0;
  reply.structured = result.structuredContent !== undefined;
  if (result.resultType === 'input_required' || result.inputRequests) {
    const asked = result.inputRequests?.approval_choice;
    const choices = asked?.params?.requestedSchema?.properties?.approval_choice?.enum;
    const known =
      Object.keys(result.inputRequests ?? {}).length === 1 &&
      asked?.method === 'elicitation/create' &&
      asked.params.mode === 'form' &&
      Array.isArray(choices);
    reply.form = { choices: known ? choices : [], state: result.requestState };
    return reply;
  }
  if (http !== 200 || reply.isError) return reply;
  try {
    const text = result.content?.find((block: Json) => block?.type === 'text')?.text;
    const output = result.structuredContent ?? JSON.parse(text);
    if (typeof output === 'object' && output !== null) reply.output = output;
  } catch {
    // No output: the step that asked says so.
  }
  return reply;
}

export async function send(
  signIn: GoogleSignIn,
  url: string,
  id: number,
  params: Json & { name: string },
): Promise<Reply> {
  let token: string;
  try {
    token = await signIn.token();
  } catch (error) {
    const kind = error instanceof GoogleError ? error.kind : 'unreachable';
    throw new Ended(
      kind === 'auth_expired'
        ? 'Google did not accept the three values (client ID, client secret, refresh token).'
        : 'Google could not be reached to sign in.',
    );
  }
  try {
    const response = await sendOnce(
      new URL(url),
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'accept-language': 'en',
          'mcp-protocol-version': PROTOCOL,
          'mcp-method': 'tools/call',
          'mcp-name': params.name,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }),
        timeoutMs: 30_000,
      },
      new Set(),
    );
    const body = await textOf(response, 16 * 1024 * 1024);
    return read(response.statusCode!, response.headers['content-type'] ?? '', body);
  } catch {
    return { ...read(0, '', ''), lost: true };
  }
}
