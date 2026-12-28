// Speed (R26.1 to R26.3), with the gate started as `main.ts` starts it, a fake calendar that answers
// at once and a fake chat. The model's time is not in here: only the user can measure that (U8).

import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { init, layout, startGate, type RunningGate } from '../src/main.ts';

const at = (time: string, day = 9) => `2026-03-${String(day).padStart(2, '0')}T${time}:00-07:00`;
const slot = (start: string, end: string, day?: number) => ({
  start: at(start, day),
  end: at(end, day),
});
const WEEK = { from: at('00:00'), to: at('00:00', 14) };

let home: string;
let calendar: FakeCalendar;
let chat: FakeChat;
let gate: RunningGate;
let socket: Socket;
let client: Client;

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-speed-')));
  const clock = new FakeClock();
  init(home, clock);
  const { settings } = layout(home);
  writeFileSync(
    settings,
    readFileSync(settings, 'utf8').replace('provider: none', 'provider: google'),
  );
  calendar = new FakeCalendar();
  chat = new FakeChat({ clock });
  const connector = (_: unknown, beforeRequest: () => void) => {
    calendar.beforeRequest = beforeRequest;
    return calendar;
  };
  gate = await startGate({ home, clock, chat, say: () => {}, connector });
  socket = connect(gate.socketPath);
  client = new Client({ name: 'assistant', version: '1' });
  await client.connect(new StdioServerTransport(socket, socket));
  // 200 events, 40 on each day of next week, from 09:00 to 15:40. Later in the day is free.
  for (let n = 0; n < 200; n++) {
    const day = 9 + Math.floor(n / 40);
    const start = Date.parse(at('09:00', day)) + (n % 40) * 600_000;
    calendar.seed({
      id: `busy${n}`,
      start: { dateTime: new Date(start).toISOString() },
      end: { dateTime: new Date(start + 600_000).toISOString() },
    });
  }
});

afterEach(async () => {
  await client.close();
  socket.destroy();
  await gate.close();
  rmSync(home, { recursive: true, force: true });
});

async function ask(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return JSON.parse((result.content as { text: string }[])[0]!.text);
}

const create = (start: string, end: string, guests: string[] = [], day?: number) =>
  ask('create_event', { title: 'Call', ...slot(start, end, day), guests });

// R26.3: the move and the invite take two requests each, the question and the change. One request is
// enough for a question, free time and a new solo event: read, free-time and write.test.ts.
test('R26.1, R26.3: each kind of request takes the gate at most 0.5 s', async () => {
  const times: Record<string, number[]> = {};
  async function timed<T>(kind: string, work: () => Promise<T>): Promise<T> {
    const before = performance.now();
    const answer = await work();
    (times[kind] ??= []).push(performance.now() - before);
    return answer;
  }
  // The best of three counts, so that one slow moment of a busy computer fails nothing.
  for (const [n, day] of [9, 10, 11].entries()) {
    const listed = await timed('question', () => ask('list_events', WEEK));
    expect(listed.result.events.length).toBeGreaterThanOrEqual(200);
    const range = { type: 'next_week' };
    const free = await timed('free time', () =>
      ask('find_free_time', { durationMinutes: 30, range }),
    );
    expect(free.result.slots).not.toEqual([]);
    const made = await timed('new solo event', () => create('15:45', '16:00', [], day));
    // The event to move is the one the question's answer named.
    const { eventId } = listed.result.events[n];
    const moved = await timed('move', () =>
      ask('move_event', { eventId, ...slot('16:00', '16:15', day) }),
    );
    const invite = await timed('invite, to the question', () =>
      create('16:30', '17:00', ['Sam Rivera'], day),
    );
    expect([made.status, moved.status, invite.status]).toEqual(['ok', 'ok', 'pending_approval']);
    const code = /"yes (\d{6})"/.exec(chat.sent.at(-1)!)![1]!;
    await timed('after "yes"', async () => {
      await chat.asUser(`yes ${code}`);
      await gate.idle();
    });
    expect(chat.sent.at(-1)).toMatch(/^Done: /);
  }
  for (const [kind, three] of Object.entries(times)) {
    expect(Math.min(...three), kind).toBeLessThan(500);
  }
}, 30_000);

// No clock is needed: a "stop" recorded while every reply is still held back waited for none.
test.each(['the gate chat', 'the assistant chat'])(
  'R26.2: "stop" from %s is recorded while 8 requests are running',
  async (from) => {
    const held = Array.from({ length: 8 }, () => calendar.holdReply());
    const running = Array.from({ length: 8 }, (_, n) =>
      n % 2 ? create('16:00', '16:15') : ask('list_events', WEEK),
    );
    await Promise.all(held.map((hold) => hold.received));
    const stopped = () => JSON.parse(readFileSync(layout(home).stop, 'utf8')).stopped;
    expect(stopped()).toBe(false);
    if (from === 'the gate chat') {
      // Not awaited: it is in force before anything else gets a turn.
      void chat.asUser('stop');
    } else {
      const relay = connect(layout(home).stopSocket, () => relay.write('stop'));
      await new Promise((resolve) => relay.once('data', resolve));
      relay.destroy();
    }
    expect(stopped()).toBe(true);
    held.forEach((hold) => hold.release());
    await Promise.all(running);
  },
);
