// Requests to Google with `node:https`, each written to the network once.
//
// Not `fetch`: Node's sends a request again by itself after a 421, and "stop" may have arrived in
// between. `http.request` writes a request once, on a connection opened for it alone, and follows
// no redirect, answers no challenge and speaks no HTTP/2. It uses no proxy of the environment.

import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';

export type GoogleErrorKind =
  | 'unreachable'
  | 'auth_expired'
  | 'try_again'
  | 'turned_down'
  | 'too_large'
  | 'needs_approval'
  | 'tool_failed'
  | 'unknown_result';

/** Holds its kind only: never a credential, a URL, a reply or a cause. */
export class GoogleError extends Error {
  readonly kind: GoogleErrorKind;

  constructor(kind: GoogleErrorKind) {
    super(kind);
    this.name = 'GoogleError';
    this.kind = kind;
  }
}

type Outgoing = {
  method: string;
  headers: Record<string, string>;
  body?: string;
  /** The time limit of the whole exchange, the reply's body included. */
  timeoutMs: number;
};

/**
 * Sends one request, at once, and gives the reply when its head is there. It is never sent again.
 * Rejects with `false` only if it cannot have left this computer: there was no connection yet.
 * Until the exchange has ended the request is in `open`, so that its owner can destroy it.
 */
export function sendOnce(
  url: URL,
  { method, headers, body, timeoutMs }: Outgoing,
  open: Set<http.ClientRequest>,
): Promise<IncomingMessage> {
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    let connected = false;
    const failed = () => reject(connected);
    const length = body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) };
    const request = (secure ? https : http).request(url, {
      method,
      headers: { ...headers, ...length },
      // A new connection, so that none that the server has closed meanwhile is ever written to.
      agent: false,
      // Whatever the environment says.
      rejectUnauthorized: true,
      signal,
    });
    request.on('socket', (socket) => {
      socket.once(secure ? 'secureConnect' : 'connect', () => (connected = true));
    });
    open.add(request);
    request.on('close', () => open.delete(request));
    request.on('response', resolve);
    request.on('error', failed);
    // Some endings, such as an unasked-for change of protocol, come without an error.
    request.on('close', failed);
    request.end(body);
  });
}

/** The bytes of a reply as text. Throws if it is cut off, too long or too slow. */
export async function textOf(response: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  // Leaving the loop early drops the connection, and with it the rest of the body.
  for await (const chunk of response as AsyncIterable<Buffer>) {
    length += chunk.byteLength;
    if (length > maxBytes) throw new GoogleError('too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Only https, or plain http to this computer itself, and nothing hidden in the address. */
export function safeAddress(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  const loopback = url && (url.hostname === '[::1]' || /^127(\.\d+){3}$/.test(url.hostname));
  const safe = url && (url.protocol === 'https:' || (url.protocol === 'http:' && loopback));
  if (!safe || url.username || url.password || url.search || url.hash) {
    // Without the address: it might hold a secret.
    throw new Error('the address must be https, or http to a loopback address');
  }
  return url.href;
}
