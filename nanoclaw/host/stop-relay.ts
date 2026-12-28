// "stop" from the assistant chat (plan section 2.4, R4.1, R5.1). This runs on the NanoClaw host,
// never in the agent's container: copy it to src/inky-stop-relay.ts of NanoClaw, and apply
// patches/stop-relay.patch, which registers it. Never run inside NanoClaw here.
//
// The owner's "stop" goes to the gate's control/stop.sock and is not given to the agent. Nothing
// of the message goes with it, and nothing here can start, approve or ask.

import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const TIMING = { attempts: 3, waitMs: 2000, pauseMs: 250 };

export const STOPPED_REPLY =
  'Inky is stopped. To turn it on again, send "start" in the chat with Inky\'s own bot.';
export const FAILED_REPLY =
  'I could not confirm that Inky stopped, so do not count on it. Send "stop" in the chat with Inky\'s own bot. If it does not answer "Stopped", end Inky on its computer: press Ctrl+C in the window where it runs.';

/** As the gate reads it (src/gate/chat.ts): spaces, punctuation and emoji around it, any case. */
const EDGE = /[\s\p{P}\p{S}\uFE0F]/u;

export function isStop(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  // Not `findLastIndex`, which NanoClaw's build does not know.
  const characters = [...text];
  let from = 0;
  let to = characters.length;
  while (from < to && EDGE.test(characters[from]!)) from++;
  while (to > from && EDGE.test(characters[to - 1]!)) to--;
  if (characters.slice(from, to).join('').toLowerCase() === 'stop') return true;
  // Also the command as Telegram writes it with a bot's name. Only here, not in the gate's chat.
  return /^\/stop@\w+$/i.test(text.trim());
}

/** The gate's socket, in the same folder as the gate takes it to be. */
export function stopSocketPath(env: Record<string, string | undefined>): string {
  return join(env['INKY_HOME'] || join(homedir(), '.inky'), 'control', 'stop.sock');
}

/** One try. True only if the gate answered that "stop" holds. */
function tryOnce(socketPath: string, waitMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    let answer = '';
    const done = (stopped: boolean) => {
      clearTimeout(tooLate);
      socket.destroy();
      resolve(stopped);
    };
    const tooLate = setTimeout(done, waitMs, false);
    socket.on('data', (data) => {
      answer += data;
      if (answer.startsWith('stopped')) done(true);
    });
    socket.on('error', () => done(false));
    socket.on('close', () => done(false));
    // At once, without waiting for the connection: Node sends it as soon as it can.
    socket.write('stop\n');
  });
}

export async function sendStop(socketPath: string, timing = TIMING): Promise<boolean> {
  for (let attempt = 1; attempt <= timing.attempts; attempt++) {
    if (attempt > 1) await sleep(timing.pauseMs);
    if (await tryOnce(socketPath, timing.waitMs)) return true;
  }
  return false;
}

/** The parts of a NanoClaw `InboundEvent` that are read here. */
export type RelayEvent = {
  channelType: string;
  instance?: string;
  platformId: string;
  threadId: string | null;
  message: { content: string };
};

export type RelayHost = {
  socketPath: string;
  isOwner(userId: string): Promise<boolean>;
  /** NanoClaw's way to send to a chat, past the agent. Null until its channels are up. */
  getDeliveryAdapter(): {
    deliver(
      channelType: string,
      platformId: string,
      threadId: string | null,
      kind: string,
      content: string,
      files: undefined,
      instance?: string,
    ): Promise<unknown>;
  } | null;
  report(error: unknown): void;
};

/** The text of a message and the user ID of its sender, found as NanoClaw's permissions do. */
function read(event: RelayEvent): { text: unknown; userId?: string } {
  let content;
  try {
    content = JSON.parse(event.message.content);
  } catch {
    return { text: undefined };
  }
  // The first that is a text, as there: an empty one means that the sender is unknown.
  const handle = [content?.senderId, content?.sender, content?.author?.userId].find(
    (one) => typeof one === 'string',
  ) as string | undefined;
  if (!handle) return { text: content?.text };
  const userId = handle.includes(':') ? handle : `${event.channelType}:${handle}`;
  return { text: content.text, userId };
}

/** Sends the text to the chat the event came from. */
async function reply(host: RelayHost, event: RelayEvent, text: string): Promise<void> {
  const adapter = host.getDeliveryAdapter()!;
  await adapter.deliver(
    event.channelType,
    event.platformId,
    event.threadId,
    'chat-sdk',
    JSON.stringify({ text }),
    undefined,
    event.instance,
  );
}

/**
 * For every incoming message, before anything else sees it. True takes the message: only for a
 * "stop" of a NanoClaw owner, or of one who may be. It answers at once and relays afterwards, so
 * that a slow or missing gate holds nothing up.
 */
export function stopInterceptor(host: RelayHost, timing = TIMING) {
  return async (event: RelayEvent): Promise<boolean> => {
    const { text, userId } = read(event);
    // Others can stop nothing, and their words go on as if this were not here.
    if (!isStop(text) || userId === undefined) return false;
    let owner: boolean;
    try {
      owner = await host.isOwner(userId);
    } catch (error) {
      // It may be the owner or a stranger. So: no stop and no reply, which gives a stranger
      // nothing, and the agent does not get it, so it cannot say that anything stopped.
      host.report(error);
      return true;
    }
    if (!owner) return false;
    void sendStop(host.socketPath, timing)
      .then((stopped) => reply(host, event, stopped ? STOPPED_REPLY : FAILED_REPLY))
      .catch((error: unknown) => host.report(error));
    return true;
  };
}
