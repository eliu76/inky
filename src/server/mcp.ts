// MCP over the Unix socket, the only way the assistant reaches the gate (plan sections 2.2 and 3.4).
// Everything that arrives here is untrusted. It sees the gate as `GateApi` and nothing more.
//
// What protects the gate from a flood: input is limited before it is parsed. Over all connections
// together, one line is handled per turn of the event loop, so that the user's chat is read in
// between, whatever the lines hold. A connection with a line waiting is not read from. Lines have a
// bounded size, and there is a bounded number of connections, of unfinished requests and of lines
// that are no message.

import { randomUUID } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { GateApi, GateResponse } from '../types.ts';

/** Far more than the largest valid request. */
export const MAX_MESSAGE_BYTES = 256 * 1024;
export const MAX_CONNECTIONS = 16;
/** Of one connection. Beyond it, nothing more is read from it until some have finished. */
export const MAX_PENDING = 32;
/** Lines of one connection that are no message. Beyond it, the connection is closed. */
export const MAX_INVALID_LINES = 10;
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

type Tools = { name: string; description: string; inputSchema: { type: 'object' } }[];

function connection(
  api: GateApi,
  tools: () => Tools,
  socket: Socket,
  turn: ReturnType<typeof turns>,
): void {
  // Chosen here: nothing the assistant writes can set it (R11.3).
  const conversation = randomUUID();
  const lines = lineBuffer();
  let pending = 0;
  let invalid = 0;

  const transport: Transport = {
    start: async () => {},
    send: async (message) => {
      if (socket.destroyed) return;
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
      const message = deserializeMessage(line);
      // Nothing is ever asked of the client, so a response from it is not a message here.
      if (!('method' in message)) throw new Error('not asked for');
      // The SDK would refuse a request for a task by itself, unlogged. Given to the gate as an
      // argument no operation has, it is refused and logged like any other unknown field.
      if (message.method === 'tools/call' && message.params?.['task'] !== undefined) {
        const { name, task } = message.params;
        message.params = { name, arguments: { task } };
      }
      server ??= connected();
      transport.onmessage!(message);
    } catch {
      if (++invalid > MAX_INVALID_LINES) socket.destroy();
    }
  }

  const step = () => {
    // A client that is known to have left gets nothing more done for it.
    if (socket.destroyed) return;
    handleLine(lines.take());
    schedule();
  };

  /** Reads on if no line waits. Else stops reading, and asks for a turn if a line may be handled. */
  function schedule(): void {
    if (socket.destroyed) return;
    if (lines.tooLong) socket.destroy();
    else if (!lines.ready) socket.resume();
    else {
      socket.pause();
      if (pending < MAX_PENDING && !socket.writableNeedDrain) turn(step);
    }
  }

  // Kept for the whole life of the socket: an unhandled error would end the gate.
  socket.on('error', () => socket.destroy());
  socket.on('drain', schedule);
  socket.on('data', (chunk) => {
    lines.add(chunk);
    schedule();
  });
}

/** Listens on `socketPath`, which must be free, with access for its owner only. */
export async function serveAssistant(api: GateApi, socketPath: string): Promise<AssistantServer> {
  const sockets = new Set<Socket>();
  const turn = turns();
  let listed: Tools | undefined;
  // They do not change while the gate runs, so they are built once.
  const tools = () =>
    (listed ??= api.listOperations().map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema: inputSchema as { type: 'object' },
    })));
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    connection(api, tools, socket, turn);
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
