// MCP over the Unix socket, the only way the assistant reaches the gate (plan sections 2.2 and 3.4).
// Everything that arrives here is untrusted. It sees the gate as `GateApi` and nothing more.
//
// What protects the gate from a flood: input is limited before it is parsed, and the SDK only ever
// gets messages built here from the few fields Inky uses, so that it never validates, copies or
// repeats at length what a client wrote. Over all connections together, one line is handled per turn of the event loop, so that the user's chat is read in
// between, whatever the lines hold. A connection with a line waiting is not read from. Lines have a
// bounded size, and there is a bounded number of connections, of unfinished requests and of lines
// that are no message.
//
// A message that is turned down here is answered with a short error if it has a usable ID. Any that
// is turned down counts towards closing the connection, and goes to the gate to be logged, up to a
// limit for all connections together.
//
// A client that closes its input still gets what it had sent handled, and the replies.

import { randomUUID } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';
import type { GateApi, GateResponse } from '../types.ts';

/** Above the largest valid request, also with every character written as an escape. */
export const MAX_MESSAGE_BYTES = 64 * 1024;
/** Characters of a request ID, which a reply repeats, and of a method name. */
export const MAX_WORD_LENGTH = 128;
/**
 * Commas and opening brackets of one message, inside strings too. It bounds what parsing can build,
 * however the message is shaped, and is above what any valid request holds.
 */
export const MAX_MARKS = 8192;
export const MAX_CONNECTIONS = 16;
/** Of one connection. Beyond it, nothing more is read from it until some have finished. */
export const MAX_PENDING = 32;
/** Lines of one connection that are no message. Beyond it, the connection is closed. */
export const MAX_INVALID_LINES = 10;
/** The gate logs a call of this name as a refused message. It has the same word. */
const REFUSED_MESSAGE = 'refused_message';
/** Of the messages turned down here, over all connections. The rest are only counted. */
export const MAX_LOGGED_REFUSALS = 20;
export const REFUSALS_WINDOW_MS = 60_000;
/** Replies a client leaves unread. Beyond it, its connection is closed. */
export const MAX_UNREAD_BYTES = 32 * 1024 * 1024;

export type AssistantServer = { close(): Promise<void> };

/** Takes one step per turn of the event loop. A step that waits already is not added again. */
function turns() {
  const waiting = new Set<() => void>();
  let running = false;
  const next = () => {
    const [step] = waiting;
    if (step) {
      waiting.delete(step);
      step();
    }
    running = waiting.size > 0;
    if (running) setImmediate(next);
  };
  return (step: () => void): void => {
    waiting.add(step);
    if (running) return;
    running = true;
    setImmediate(next);
  };
}

/** True for as many messages as may be logged in the present window. */
function refusalCap() {
  let since = -Infinity;
  let logged = 0;
  return (): boolean => {
    const now = performance.now();
    if (now - since >= REFUSALS_WINDOW_MS) [since, logged] = [now, 0];
    return logged++ < MAX_LOGGED_REFUSALS;
  };
}

/**
 * The bytes received and not yet handled. A line is only looked for when the one before is taken,
 * so what a chunk holds costs nothing until its turn.
 */
function lineBuffer() {
  let buffer = Buffer.alloc(0);
  let start = 0;
  let end = 0;
  let newline = -1;
  return {
    /** A whole line waits. */
    get ready() {
      return newline >= 0;
    },
    /** A line, whole or not, that is already longer than a message may be. */
    get tooLong() {
      return (newline >= 0 ? newline : end) - start > MAX_MESSAGE_BYTES;
    },
    add(chunk: Buffer): void {
      if (end + chunk.length > buffer.length) {
        // Twice what is needed, so that a line sent in small pieces is not copied for each.
        const larger = Buffer.allocUnsafe(2 * (end - start + chunk.length));
        buffer.copy(larger, 0, start, end);
        if (newline >= 0) newline -= start;
        end -= start;
        start = 0;
        buffer = larger;
      }
      chunk.copy(buffer, end);
      if (newline < 0) {
        const found = chunk.indexOf(10);
        if (found >= 0) newline = end + found;
      }
      end += chunk.length;
    },
    /** The waiting line, without its end. */
    take(): string {
      const line = buffer.toString('utf8', start, newline).replace(/\r$/, '');
      start = newline + 1;
      newline = buffer.subarray(0, end).indexOf(10, start);
      if (start === end) {
        buffer = Buffer.alloc(0);
        start = end = 0;
      }
      return line;
    },
  };
}

function toResult(response: GateResponse) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(response) }],
    isError: response.status === 'refused' || response.status === 'failed',
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isWord = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= MAX_WORD_LENGTH;
const isId = (value: unknown): value is string | number =>
  isWord(value) || Number.isSafeInteger(value);

/** Looked at before parsing: many thousand keys or values take long to build and to collect. */
function hasTooManyValues(line: string): boolean {
  let marks = 0;
  for (let at = 0; at < line.length; at++) {
    const code = line.charCodeAt(at);
    // `,`, `[` and `{`.
    if ((code === 44 || code === 91 || code === 123) && ++marks > MAX_MARKS) return true;
  }
  return false;
}

const MESSAGE_KEYS = new Set(['jsonrpc', 'id', 'method', 'params']);

/** A line that is no message. `id` is set if an error reply can name the request. */
class NotAMessage extends Error {
  readonly id?: string | number;

  constructor(message?: unknown) {
    super('not a message');
    // A request has a method: without one it is a response, which is never answered.
    if (isObject(message) && typeof message['method'] === 'string' && isId(message['id'])) {
      this.id = message['id'];
    }
  }
}

/**
 * What the SDK is given for one line, or nothing if there is nothing for it to do. Throws if the
 * line is no message. Only the arguments of a tool call are passed on as written, to the gate.
 */
function readMessage(line: string): JSONRPCMessage | undefined {
  if (hasTooManyValues(line)) throw new NotAMessage();
  const message: unknown = JSON.parse(line);
  if (!isObject(message) || !Object.keys(message).every((key) => MESSAGE_KEYS.has(key))) {
    throw new NotAMessage(message);
  }
  const { jsonrpc, id, method, params = {} } = message;
  // Nothing is ever asked of the client, so a response from it is not a message here.
  if (jsonrpc !== '2.0' || !isWord(method) || !isObject(params)) {
    throw new NotAMessage(message);
  }

  if (id === undefined) {
    // A call that could never be answered, so it is not run either.
    if (method === 'tools/call') throw new NotAMessage();
    // The only notification that does anything here.
    if (method !== 'notifications/cancelled') return undefined;
    const { requestId } = params;
    return { jsonrpc, method, params: isId(requestId) ? { requestId } : {} };
  }
  if (!isId(id)) throw new NotAMessage();

  if (method === 'tools/call') {
    const { name, arguments: args, task } = params;
    // The SDK would refuse a request for a task by itself, unlogged. Given to the gate as an
    // argument no operation has, it is refused and logged like any other unknown field.
    const passed = task === undefined ? args : { task };
    return { jsonrpc, id, method, params: { name, arguments: passed } };
  }
  if (method === 'initialize') {
    const { protocolVersion, capabilities, clientInfo } = params;
    if (!isWord(protocolVersion) || !isObject(capabilities) || !isObject(clientInfo)) {
      throw new NotAMessage(message);
    }
    // The gate has no use for what a client says about itself.
    const unused = { capabilities: {}, clientInfo: { name: 'assistant', version: '0' } };
    return { jsonrpc, id, method, params: { protocolVersion, ...unused } };
  }
  return { jsonrpc, id, method };
}

type Tools = { name: string; description: string; inputSchema: { type: 'object' } }[];

function connection(
  api: GateApi,
  tools: () => Tools,
  socket: Socket,
  turn: ReturnType<typeof turns>,
  mayLog: ReturnType<typeof refusalCap>,
): void {
  // Chosen here: nothing the assistant writes can set it (R11.3).
  const conversation = randomUUID();
  const lines = lineBuffer();
  let pending = 0;
  let invalid = 0;
  /** The client has closed its input. */
  let ended = false;

  const transport: Transport = {
    start: async () => {},
    send: async (message) => {
      if (socket.destroyed || socket.writableEnded) return;
      socket.write(serializeMessage(message));
      if (socket.writableLength > MAX_UNREAD_BYTES) socket.destroy();
    },
    close: async () => {
      socket.destroy();
      transport.onclose?.();
    },
  };

  /** Made for the first message, so that a connection that sends none costs nearly nothing. */
  function connected(): Server {
    const server = new Server({ name: 'inky', version: '0.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools() }));
    // Not a handler for "tools/call": the SDK would answer some bad requests itself, and every name
    // and every argument must reach the gate, to be refused and logged there.
    server.fallbackRequestHandler = async ({ method, params }) => {
      if (method !== 'tools/call') throw new McpError(ErrorCode.MethodNotFound, 'Method not found');
      pending++;
      try {
        const name = params?.['name'] as string;
        const args = params?.['arguments'];
        return toResult(await api.handle(name, args === undefined ? {} : args, { conversation }));
      } finally {
        pending--;
        schedule();
      }
    };
    // Input that the SDK cannot use is dropped. It is outside text, so it is not printed.
    server.onerror = () => {};
    // It sets the transport's callbacks before it first waits, so a message can be given at once.
    void server.connect(transport).catch(() => socket.destroy());
    socket.on('close', () => void server.close().catch(() => {}));
    return server;
  }
  let server: Server | undefined;

  function handleLine(line: string): void {
    try {
      const message = readMessage(line);
      if (!message) return;
      server ??= connected();
      transport.onmessage!(message);
    } catch (error) {
      turnDown(error instanceof NotAMessage ? error.id : undefined);
    }
  }

  function turnDown(id: string | number | undefined): void {
    // The gate writes the entry. Nothing of the message goes with it, and it never throws.
    if (mayLog()) void api.handle(REFUSED_MESSAGE, {}, { conversation });
    if (++invalid > MAX_INVALID_LINES) {
      socket.destroy();
    } else if (id !== undefined) {
      const error = { code: ErrorCode.InvalidRequest, message: 'Invalid request' };
      void transport.send({ jsonrpc: '2.0', id, error });
    }
  }

  const step = () => {
    // A client that is known to have left gets nothing more done for it.
    if (socket.destroyed) return;
    handleLine(lines.take());
    schedule();
  };

  /** Closes our side once everything the client sent has been handled and answered. */
  function finish(): void {
    // Nothing was given to the SDK, so no reply is on its way: its place is free at once.
    if (!server) {
      socket.destroy();
      return;
    }
    // In a later turn: replies are written, and a call is counted, only after this one.
    setImmediate(() => {
      if (pending === 0 && !lines.ready && !socket.writableEnded) socket.end();
    });
  }

  /** Reads on if no line waits. Else stops reading, and asks for a turn if a line may be handled. */
  function schedule(): void {
    if (socket.destroyed) return;
    if (lines.tooLong) socket.destroy();
    else if (!lines.ready) {
      socket.resume();
      if (ended && pending === 0) finish();
    } else {
      socket.pause();
      if (pending < MAX_PENDING && !socket.writableNeedDrain) turn(step);
    }
  }

  // Kept for the whole life of the socket: an unhandled error would end the gate.
  socket.on('error', () => socket.destroy());
  socket.on('drain', schedule);
  socket.on('end', () => {
    ended = true;
    schedule();
  });
  socket.on('data', (chunk) => {
    lines.add(chunk);
    schedule();
  });
}

/**
 * Listens on `socketPath`, which must be free, with access for its owner only. `connected` is
 * told of each new connection.
 */
export async function serveAssistant(
  api: GateApi,
  socketPath: string,
  connected?: () => void,
): Promise<AssistantServer> {
  const sockets = new Set<Socket>();
  const turn = turns();
  const mayLog = refusalCap();
  let listed: Tools | undefined;
  // They do not change while the gate runs, so they are built once.
  const tools = () =>
    (listed ??= api.listOperations().map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema: inputSchema as { type: 'object' },
    })));
  // Half open: a client that has closed its input still reads the replies to what it sent.
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    connected?.();
    connection(api, tools, socket, turn, mayLog);
  });
  server.maxConnections = MAX_CONNECTIONS;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  // A failure to accept one connection must not end the gate.
  server.on('error', () => {});
  chmodSync(socketPath, 0o600);
  return {
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
