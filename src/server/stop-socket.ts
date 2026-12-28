// "stop" from the assistant chat (plan section 2.2, R4.1, R5.1): the socket control/stop.sock, which
// the NanoClaw host writes to and no container gets. Any bytes mean "stop". Nothing that arrives is
// read further, kept or shown, so nothing sent here can start, approve or ask. One fixed word is
// answered once the "stop" holds; without it, the sender is to take it that "stop" did not work.

import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';

export const STOPPED = 'stopped\n';
/** One more closes the oldest, so that connections held open cannot keep a "stop" out. */
export const MAX_STOP_CONNECTIONS = 16;
/** How long a connection may stay open. */
export const STOP_CONNECTION_MS = 5_000;

export type StopServer = { close(): Promise<void> };

/** `stop` puts "stop" in force before it returns, and says false if that may not last. */
export async function serveStop(socketPath: string, stop: () => boolean): Promise<StopServer> {
  /** Oldest first. */
  const open = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    open.add(socket);
    if (open.size > MAX_STOP_CONNECTIONS) {
      const [oldest] = open;
      open.delete(oldest!);
      oldest!.destroy();
    }
    const tooLong = setTimeout(() => socket.destroy(), STOP_CONNECTION_MS);
    socket.on('close', () => {
      clearTimeout(tooLong);
      open.delete(socket);
    });
    socket.on('error', () => {});
    socket.on('end', () => socket.destroy());
    socket.once('data', () => {
      // Once for each connection: the rest is not read.
      socket.pause();
      if (stop()) socket.end(STOPPED, () => socket.destroy());
      else socket.destroy();
    });
  });
  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      for (const socket of open) socket.destroy();
    });

  // Left by a gate that did not end cleanly. The lock says that no other gate is using it.
  if (lstatSync(socketPath, { throwIfNoEntry: false })) unlinkSync(socketPath);
  await new Promise<void>((resolve, reject) => {
    // Stays, so that a later error of the server ends nothing.
    server.on('error', reject);
    server.listen(socketPath, resolve);
  });
  try {
    chmodSync(socketPath, 0o600);
  } catch (error) {
    await close();
    throw error;
  }
  return { close };
}
