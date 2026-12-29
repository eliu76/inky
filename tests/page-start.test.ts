// The page on the whole gate, as `startGate` joins them: the view a browser gets is the gate's own.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, appendFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { init, layout, startGate, type RunningGate } from '../src/main.ts';
import { newLink } from '../src/page-link.ts';
import type { Look } from '../src/tool-limit/types.ts';
import type { View } from '../src/web/types.ts';
import { askOnce, turnOnCalendar } from './support/running-gate.ts';
import { inPlace } from './support/tool-limit.ts';

let home: string;
let clock: FakeClock;
let chat: FakeChat;
let calendar: FakeCalendar;
let gate: RunningGate | undefined;
let address: string;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-start-')));
  clock = new FakeClock('2026-03-02T10:00:00-08:00');
  chat = new FakeChat({ clock });
  init(home, clock);
  turnOnCalendar(home);
  const port = await new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
  appendFileSync(layout(home).settings, `webPage: { port: ${port} }\n`);
  address = `http://127.0.0.1:${port}`;
});
afterEach(async () => {
  await gate?.close();
  gate = undefined;
  rmSync(home, { recursive: true, force: true });
});

/** Starts the gate and signs in; gives what asks for the view. */
async function start(toolLimit: Look = inPlace) {
  gate = await startGate({
    home,
    clock,
    chat,
    say: () => {},
    toolLimit,
    connector: (_, beforeRequest) => (calendar = new FakeCalendar({ beforeRequest })),
  });
  const token = newLink(layout(home), clock).split('#k=')[1];
  const signedIn = await fetch(`${address}/signin`, {
    method: 'POST',
    headers: { authorization: `Link ${token}` },
  });
  const { key } = (await signedIn.json()) as { key: string };
  return async (path = '/view'): Promise<View> => {
    // Past the time one answer serves.
    clock.advance(1000);
    const headers = { authorization: `Bearer ${key}` };
    return (await (await fetch(address + path, { headers })).json()) as View;
  };
}

test('the warnings of the gate are those of this process', async () => {
  const view = await start(async () => ({ result: 'unknown', reason: 'timed_out' }));
  expect((await view()).state.warnings).toEqual(["The assistant's tool limit is not confirmed."]);
  rmSync(layout(home).log, { force: true });
  mkdirSync(layout(home).log);
  await askOnce(gate!.socketPath, 'get_policy');
  expect((await view()).state.warnings).toContain(
    'The action log cannot be written, so actions are refused.',
  );
});

test('a reading ended by "stop" and "start" between two polls is made again after a minute', async () => {
  const view = await start();
  const held = calendar.holdReply('listEvents');
  expect((await view('/view?opened=1')).day.kind).toBe('loading');
  await held.received;
  await chat.asUser('stop');
  clock.advance(1000);
  await chat.asUser('start');
  held.release();
  await vi.waitFor(async () => expect((await view()).day.kind).toBe('none'));
  clock.advance(60_000);
  await view();
  await vi.waitFor(async () => expect((await view()).day.kind).toBe('read'));
});
