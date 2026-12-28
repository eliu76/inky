// For tests that run the whole gate process: its settings, and an assistant on its socket.

import { readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { layout } from '../../src/main.ts';

/** Turns the calendar on in the settings of a home that was just set up. */
export function turnOnCalendar(home: string): void {
  const { settings } = layout(home);
  writeFileSync(
    settings,
    readFileSync(settings, 'utf8').replace('provider: none', 'provider: google'),
  );
}

/** A real MCP client over the socket. The SDK's stdio framing is the same in both directions. */
export async function connectAssistant(socketPath: string) {
  const socket = connect(socketPath);
  const client = new Client({ name: 'assistant', version: '1' });
  await client.connect(new StdioServerTransport(socket, socket));
  return { socket, client };
}

/** One call by an assistant with a connection of its own. Gives the text of the answer. */
export async function askOnce(
  socketPath: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const { socket, client } = await connectAssistant(socketPath);
  const result = await client.callTool({ name, arguments: args });
  socket.destroy();
  return (result.content as { text: string }[])[0]!.text;
}
