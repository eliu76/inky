// What the imitations of outside services share: a server on this computer only, and the ways a
// reply can go wrong.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Answers one request in place of the imitation; `right` gives the imitation's own answer. */
export type Answer<R> = (response: ServerResponse, request: R, right?: () => void) => void;

export type Loopback = { origin: string; close(): Promise<void> };

export async function listen(
  serve: (incoming: IncomingMessage, response: ServerResponse) => Promise<void>,
): Promise<Loopback> {
  const server = createServer((incoming, response) => void serve(incoming, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function bodyOf(incoming: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export function send(response: ServerResponse, type: string, text: string, status = 200): void {
  response.writeHead(status, { 'content-type': type });
  response.end(text);
}

export const json = (response: ServerResponse, body: unknown, status = 200): void =>
  send(response, 'application/json', JSON.stringify(body), status);

/** The connection ends without a reply. */
export const drop = (response: ServerResponse): void => void response.socket?.destroy();

/** A slow service: the test learns that the request is there, and says when it is answered. */
export function held<R>(answer: Answer<R> = (_response, _request, right) => right?.()) {
  let release!: () => void;
  let arrive!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const slow: Answer<R> = (response, request, right) => {
    arrive();
    void released.then(() => answer(response, request, right));
  };
  return { answer: slow, arrived, release };
}
