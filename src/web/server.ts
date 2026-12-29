// Serves the web page on this computer only (plan section 14.3). It shows what `page.view` gives
// and signs browsers in. Every other request is refused with nothing in the answer and nothing
// logged, and no body of a request is read.

import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { PageApi } from './types.ts';

const HOST = '127.0.0.1';
const KEY_MS = 7 * 24 * 60 * 60 * 1000;
/** One more signs out the browser that signed in first. */
const MAX_KEYS = 8;
const MAX_CONNECTIONS = 64;
/** So that hanging connections leave: how long for a request, and how often that is looked at. */
const TIMES = {
  headersTimeout: 5000,
  requestTimeout: 5000,
  keepAliveTimeout: 5000,
  connectionsCheckingInterval: 1000,
};
const HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

export const pageAddress = (port: number): string => `http://${HOST}:${port}`;
/** For a link or a key: 256 random bits. */
export const newSecret = (): string => randomBytes(32).toString('base64url');
/** What is kept of a link or a key in place of it. */
export const hashOf = (secret: string): string => createHash('sha256').update(secret).digest('hex');

export type PageFiles = ReadonlyMap<string, { type: string; body: Buffer }>;

type Answer = { status: number; type?: string; body?: Buffer };

const json = (value: unknown): Answer => ({
  status: 200,
  type: 'application/json; charset=utf-8',
  body: Buffer.from(JSON.stringify(value)),
});

/**
 * Listens on `port` of this computer, and rejects if it cannot. `claim` says yes once to the token
 * of a link. `failed` is told once if something goes wrong later.
 */
export async function serveWeb(parts: {
  port: number;
  page: PageApi;
  claim(token: string): boolean;
  files: PageFiles;
  clock: { now(): Date; monotonicMs(): number };
  failed(): void;
}): Promise<{ close(): Promise<void> }> {
  const { port, page, files, clock } = parts;
  /** By hash, the oldest first. A key ends by whichever clock gets there first. */
  const keys = new Map<string, { at: number; monotonic: number }>();

  const newKey = (): string => {
    const key = newSecret();
    keys.set(hashOf(key), {
      at: clock.now().getTime() + KEY_MS,
      monotonic: clock.monotonicMs() + KEY_MS,
    });
    if (keys.size > MAX_KEYS) keys.delete(keys.keys().next().value!);
    return key;
  };

  const signedIn = (key: string): boolean => {
    const hash = hashOf(key);
    const ends = keys.get(hash);
    if (!ends) return false;
    if (clock.now().getTime() < ends.at && clock.monotonicMs() < ends.monotonic) return true;
    keys.delete(hash);
    return false;
  };

  const answer = ({ method, url = '', headers }: IncomingMessage): Answer => {
    // First what tells another site, or another name for this computer, from the page itself.
    if (headers.host !== `${HOST}:${port}`) return { status: 403 };
    const { origin, authorization = '' } = headers;
    if (origin !== undefined && origin !== pageAddress(port)) return { status: 403 };
    const site = headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return { status: 403 };
    if (headers['transfer-encoding'] !== undefined || Number(headers['content-length'] ?? 0) > 0) {
      return { status: 400 };
    }
    const sent = (scheme: string) =>
      authorization.startsWith(`${scheme} `) ? authorization.slice(scheme.length + 1) : '';
    if (method === 'GET') {
      if (url === '/view' || url === '/view?opened=1') {
        return signedIn(sent('Bearer')) ? json(page.view(url !== '/view')) : { status: 401 };
      }
      const file = files.get(url);
      if (file) return { status: 200, ...file };
    } else if (method === 'POST' && url === '/signin') {
      return parts.claim(sent('Link')) ? json({ key: newKey() }) : { status: 401 };
    }
    return { status: 404 };
  };

  let told = false;
  const fail = () => {
    if (!told) parts.failed();
    told = true;
  };

  const handle = (request: IncomingMessage, response: ServerResponse) => {
    try {
      const { status, type, body } = answer(request);
      // A refused connection is not kept, so also a body that was announced is not waited for.
      if (status !== 200) response.shouldKeepAlive = false;
      response.statusCode = status;
      for (const [name, value] of Object.entries(HEADERS)) response.setHeader(name, value);
      if (type) response.setHeader('Content-Type', type);
      response.end(body);
    } catch {
      response.destroy();
      fail();
    }
  };

  const server = createServer({ maxHeaderSize: 8192, ...TIMES }, handle);
  server.maxConnections = MAX_CONNECTIONS;
  server.maxHeadersCount = 40;

  await new Promise<void>((resolve, reject) => {
    // Stays, so that a later error of the server ends nothing.
    server.on('error', (error) => (server.listening ? fail() : reject(error)));
    server.listen(port, HOST, resolve);
  });
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
