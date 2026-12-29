// Carries MCP between the assistant's standard input and output and the gate's socket, which is
// beside this file. It runs in the assistant's container, so it decides and checks nothing.

import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const socket = connect(join(dirname(fileURLToPath(import.meta.url)), 'inky.sock'));
socket.on('error', (error) => {
  process.stderr.write(`inky relay: cannot reach the gate (${error.code})\n`);
  process.exitCode = 1;
});
socket.on('close', () => process.stdin.destroy());
process.stdin.pipe(socket);
socket.pipe(process.stdout);
