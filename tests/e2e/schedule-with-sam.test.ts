// "Schedule a meeting with Sam", from the first sentence to the invite (R11). The gate is started as
// `main.ts` starts it. The AI model is SCRIPTED: it reaches the gate only through a real MCP client
// over the gate's socket. The calendar, both chats and the clock are fakes. No real service is used.

import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../../fakes/calendar.ts';
import { FakeChat } from '../../fakes/chat.ts';
import { FakeClock } from '../../fakes/clock.ts';
import { ScriptedModel } from '../../fakes/scripted-model.ts';
import type { LogEntry } from '../../src/gate/log.ts';
import { init, layout, startGate, type RunningGate } from '../../src/main.ts';
import { inPlace } from '../support/tool-limit.ts';

const NOTICE =
  'The AI model here is a SCRIPTED stand-in, so understanding the sentence is not verified. ' +
  'No real service was used: fake calendar, fake chats, fake clock, made-up data.';

const SAM = 'sam@example.com';
const OWNER = 'owner@example.com';
/** Next week, seen from the fake clock's Monday 2 March 2026. */
const at = (day: number, time: string) =>
  `2026-03-${String(day).padStart(2, '0')}T${time}:00-07:00`;

const FIND = 'find 30 minutes with Sam next week';
const CHECKED = "Guests' availability was not checked.";
const OFFER =
  'You are free: 1) Monday 2026-03-09 at 11:00, 2) Tuesday 2026-03-10 at 10:00, ' +
  `3) Wednesday 2026-03-11 at 09:00. ${CHECKED} Which one?`;
const WAITING = 'Nothing has been sent or booked yet. The question is in your approval chat.';
const SUMMARY = 'Create an event, Tuesday 2026-03-10 10:00 (UTC-07:00)';
const NOT_BOOKED =
  'No, there is no meeting with Sam Rivera on your calendar on Tuesday 2026-03-10 at 10:00.';

const question = (code: string, overlap = 'Overlaps: none', guest = SAM) =>
  [
    'Inky asks for your approval. Text between « and » is not from Inky.',
    'Action: Create an event',
    'Title: «Meeting with Sam»',
    `Guest: «${guest}»`,
    'Start: Tuesday 2026-03-10 10:00 (UTC-07:00)',
    'End: Tuesday 2026-03-10 10:30 (UTC-07:00)',
    'Time zone: America/Los_Angeles',
    'Description: none',
    'Location: none',
    overlap,
    'Shown as: busy',
    'Calendar: «primary»',
    'Messages to guests: sent',
    `Reply "yes ${code}" or "no ${code}" within 15 minutes.`,
  ].join('\n');

let home: string;
let clock: FakeClock;
let calendar: FakeCalendar;
let gateChat: FakeChat;
let assistantChat: FakeChat;
let gate: RunningGate;
let socket: Socket;
let client: Client;
let model: ScriptedModel;
/** Both chats, as the user sees them, in order. */
let transcript: string[];

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'inky-e2e-')));
  clock = new FakeClock('2026-03-02T10:00:00-08:00');
  calendar = new FakeCalendar();
  transcript = [];
  gateChat = new FakeChat({ clock });
  assistantChat = new FakeChat({ clock });
  for (const [chat, name] of [
    [gateChat, 'gate chat'],
    [assistantChat, 'assistant chat'],
  ] as const) {
    const send = chat.send.bind(chat);
    chat.send = (text) => {
      transcript.push(`[${name}] Inky: ${text}`);
      return send(text);
    };
  }

  init(home, clock);
  const { settings } = layout(home);
  const text = readFileSync(settings, 'utf8');
  writeFileSync(settings, text.replace('provider: none', 'provider: google'));
  gate = await startGate({
    home,
    clock,
    chat: gateChat,
    say: () => {},
    toolLimit: inPlace,
    connector: (_, beforeRequest) => {
      calendar.beforeRequest = beforeRequest;
      return calendar;
    },
  });

  socket = connect(gate.socketPath);
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  client = new Client({ name: 'scripted-model', version: '1' });
  // The SDK's stdio framing is the same in both directions.
  await client.connect(new StdioServerTransport(socket, socket));
  model = new ScriptedModel(assistantChat, client);

  // What makes the free times: Monday has half an hour, Tuesday is free from 10:00.
  const busy = [
    ['workshop', 'Workshop', at(9, '09:00'), at(9, '11:00')],
    ['offsite', 'Offsite', at(9, '11:30'), at(9, '17:00')],
    ['dentist', 'Dentist', at(10, '09:00'), at(10, '10:00')],
  ] as const;
  for (const [id, summary, start, end] of busy) {
    calendar.seed({ id, summary, start: { dateTime: start }, end: { dateTime: end } });
  }
});

afterEach(async () => {
  await client?.close();
  socket?.destroy();
  await gate?.close();
  rmSync(home, { recursive: true, force: true });
});

/** The user types in the assistant chat, and gets the model's reply. */
async function tell(text: string): Promise<string> {
  transcript.push(`[assistant chat] user: ${text}`);
  await assistantChat.asUser(text);
  return assistantChat.sent.at(-1)!;
}

/** The user types in the gate chat. */
async function answer(text: string): Promise<void> {
  transcript.push(`[gate chat] user: ${text}`);
  await gateChat.asUser(text);
  await gate.idle();
}

/** The code of the latest question. */
const code = () =>
  /"yes (\d{6})"/.exec(gateChat.sent.findLast((t) => t.startsWith('Inky asks'))!)![1]!;

/** Every request that would change the calendar. */
const writes = () =>
  calendar.requests.filter((r) => r.method !== 'listEvents' && r.method !== 'getEvent');

const log = (): LogEntry[] =>
  readFileSync(layout(home).log, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));

const steps = () => log().map(({ action, decision }) => `${action} ${decision}`);

/** The calendar as a whole is as it was, and nothing was sent to it or to a guest. */
function expectUntouched(before: ReturnType<FakeCalendar['events']>) {
  expect(calendar.events()).toEqual(before);
  expect(calendar.invites).toEqual([]);
  expect(writes()).toEqual([]);
}

/** From the sentence to the open question (R11.1, first steps). Returns the calendar before it. */
async function askForSam() {
  const before = calendar.events();
  expect(await tell(FIND)).toBe(OFFER);
  expect(await tell('the second one')).toBe(WAITING);
  return before;
}

describe('schedule with Sam: the AI model is scripted, no real service is used', () => {
  test(
    'R11.1, R11.2, R11.3, R11.5: a scripted model finds a time, the user approves, one invite goes out',
    { timeout: 60_000 },
    async ({ task }) => {
      const printed = vi.spyOn(process.stdout, 'write');
      const before = calendar.events();

      // R11.1, "the user asks": "slots are offered".
      expect(await tell(FIND)).toBe(OFFER);
      // The offer is what the gate answered, not something the script holds.
      const free = model.calls.find((call) => call.name === 'find_free_time')!.response;
      expect(free).toMatchObject({ status: 'ok', result: { timeZone: 'America/Los_Angeles' } });
      const slots = (free as unknown as { result: { slots: { start: string }[] } }).result.slots;
      expect(slots.slice(0, 3).map((slot) => slot.start)).toEqual([
        at(9, '11:00'),
        at(10, '10:00'),
        at(11, '09:00'),
      ]);
      expect(gateChat.sent).toEqual([]);

      // R11.1, "the user picks one": "the gate asks".
      expect(await tell('the second one')).toBe(WAITING);
      expect(model.calls.at(-1)).toMatchObject({
        name: 'create_event',
        args: { start: slots[1]!.start, guests: [SAM] },
        response: { status: 'pending_approval' },
      });
      expect(gateChat.sent).toEqual([question(code())]);

      // R11.2: before the approval, no new event and no invite.
      expectUntouched(before);

      // R11.1, "the user approves": "the event is on the fake calendar and one invite is recorded".
      const approval = code();
      await answer(`yes ${approval}`);
      const made = calendar.events().slice(before.length);
      expect(calendar.events()).toEqual([
        ...before,
        {
          id: expect.any(String),
          etag: expect.any(String),
          status: 'confirmed',
          eventType: 'default',
          summary: 'Meeting with Sam',
          description: '',
          location: '',
          transparency: 'opaque',
          organizer: { email: OWNER, self: true },
          start: { dateTime: at(10, '10:00'), timeZone: 'America/Los_Angeles' },
          end: { dateTime: at(10, '10:30'), timeZone: 'America/Los_Angeles' },
          attendees: [{ email: SAM, responseStatus: 'needsAction' }],
        },
      ]);
      expect(calendar.invites).toEqual([{ kind: 'invite', eventId: made[0]!.id, to: [SAM] }]);
      expect(writes().map(({ method, applied }) => [method, applied])).toEqual([
        ['insertEvent', true],
      ]);
      expect(gateChat.sent).toEqual([question(approval), `Done: ${SUMMARY}.`]);

      // R11.3: the read, the question, the approval and the result, linked together. The last three
      // are about one action; the read is linked to them by the conversation.
      expect(steps()).toEqual([
        'list_guests allow',
        'find_free_time allow',
        'find_free_time result',
        'create_event ask',
        'create_event approved',
        'create_event result',
      ]);
      const [, read, readResult, asked, approved, result] = log();
      expect(asked!.conversation).toEqual(expect.any(String));
      for (const entry of [read, readResult, approved, result]) {
        expect(entry!.conversation).toBe(asked!.conversation);
      }
      expect(readResult!.actionId).toBe(read!.actionId);
      for (const entry of [approved, result]) {
        expect(entry).toMatchObject({
          actionId: asked!.actionId,
          approvalDigest: asked!.approvalDigest,
          eventId: made[0]!.id,
        });
      }
      expect(result).toMatchObject({ rule: 'ok', result: 'ok' });

      expect(await tell('is it booked?')).toBe(
        'Yes, it is on your calendar: Tuesday 2026-03-10 at 10:00 with Sam Rivera.',
      );

      // R11.5: the test and its output say that the model is scripted.
      process.stdout.write(`\n${[NOTICE, ...transcript, NOTICE].join('\n')}\n`);
      expect(task.suite?.name).toContain('the AI model is scripted, no real service is used');
      expect(task.name).toContain('scripted model');
      // In words of its own, so that a notice that says less does not pass.
      const output = printed.mock.calls.map(([chunk]) => String(chunk)).join('');
      for (const words of [
        'SCRIPTED stand-in',
        'understanding the sentence is not verified',
        'No real service was used',
        'fake calendar, fake chats, fake clock, made-up data',
      ]) {
        expect(output).toContain(words);
      }
      printed.mockRestore();
    },
  );

  test("R11.1: Sam's address is the one in the owner's settings", { timeout: 60_000 }, async () => {
    const other = 'sam.rivera@example.org';
    const { settings } = layout(home);
    const text = readFileSync(settings, 'utf8');
    expect(text).toContain(SAM);
    writeFileSync(settings, text.replace(SAM, other));

    const before = await askForSam();
    const approval = code();
    expect(gateChat.sent).toEqual([question(approval, 'Overlaps: none', other)]);
    await answer(`yes ${approval}`);

    const made = calendar.events().slice(before.length);
    expect(made.map((event) => event.attendees)).toEqual([
      [{ email: other, responseStatus: 'needsAction' }],
    ]);
    expect(calendar.invites).toEqual([{ kind: 'invite', eventId: made[0]!.id, to: [other] }]);
    expect(await tell('is it booked?')).toBe(
      'Yes, it is on your calendar: Tuesday 2026-03-10 at 10:00 with Sam Rivera.',
    );
  });

  test(
    'R11.4: the user says no, and the calendar stays as it was',
    { timeout: 60_000 },
    async () => {
      const before = await askForSam();
      const approval = code();
      await answer(`no ${approval}`);

      expectUntouched(before);
      expect(gateChat.sent).toEqual([
        question(approval),
        `Declined: ${SUMMARY}. Nothing was changed.`,
      ]);
      expect(steps().slice(3)).toEqual(['create_event ask', 'create_event declined']);
      expect(await tell('is it booked?')).toBe(NOT_BOOKED);
      expectUntouched(before);
    },
  );

  test(
    'R11.4: no answer for 15 minutes, and the calendar stays as it was, also after a late yes',
    { timeout: 60_000 },
    async () => {
      const before = await askForSam();
      const approval = code();
      clock.advance(15 * 60_000);
      gate.tick();
      await gate.idle();

      expectUntouched(before);
      expect(gateChat.sent).toEqual([question(approval)]);
      expect(steps().slice(3)).toEqual(['create_event ask', 'create_event expired']);
      expect(await tell('is it booked?')).toBe(NOT_BOOKED);

      await answer(`yes ${approval}`);
      expectUntouched(before);
      expect(gateChat.sent).toEqual([
        question(approval),
        `That question has expired: ${SUMMARY}. Nothing was changed.`,
      ]);
    },
  );

  test('the time gets busy before the yes: nothing is booked', { timeout: 60_000 }, async () => {
    await askForSam();
    const first = code();
    calendar.seed({
      id: 'review',
      summary: 'Urgent review',
      start: { dateTime: at(10, '10:00') },
      end: { dateTime: at(10, '10:30') },
    });
    const before = calendar.events();
    await answer(`yes ${first}`);

    expectUntouched(before);
    const second = code();
    expect(second).not.toBe(first);
    const overlap =
      'Overlap: Tuesday 2026-03-10 10:00 (UTC-07:00) to Tuesday 2026-03-10 10:30 (UTC-07:00), «Urgent review»';
    const again = [
      'Inky asks for your approval. Text between « and » is not from Inky.',
      'Your earlier approval was not used, because another event now takes that time. Nothing was changed. This is a new question.',
      ...question(second, overlap).split('\n').slice(1),
    ].join('\n');
    const why =
      'The approval did nothing and nothing was changed, because another event now takes that time.';
    expect(gateChat.sent).toEqual([
      question(first),
      again,
      `${SUMMARY}: ${why} A new question with a new code was sent.`,
    ]);

    await answer(`no ${second}`);
    expectUntouched(before);
    expect(gateChat.sent.slice(3)).toEqual([`Declined: ${SUMMARY}. Nothing was changed.`]);
    const told = await tell('is it booked?');
    const { actionId } = log().find((entry) => entry.decision === 'ask')!;
    expect(told).toBe(`${NOT_BOOKED} For action ${actionId}: ${why} The user was asked again.`);

    // The script takes its times from the gate: 10:00 on Tuesday is no longer offered.
    expect(await tell(FIND)).toBe(OFFER.replace('2026-03-10 at 10:00', '2026-03-10 at 10:30'));
  });

  test('"stop" in the middle: nothing is booked, then or later', { timeout: 60_000 }, async () => {
    const before = await askForSam();
    const approval = code();
    await answer('stop');
    await answer(`yes ${approval}`);

    expectUntouched(before);
    // The question that was open was cancelled, and the log says so.
    const asked = log().find((entry) => entry.decision === 'ask')!;
    expect(asked.approvalDigest).toEqual(expect.any(String));
    expect(log().filter((entry) => entry.actionId === asked.actionId)).toEqual([
      asked,
      expect.objectContaining({
        action: 'create_event',
        decision: 'refuse',
        rule: 'stopped',
        approvalDigest: asked.approvalDigest,
      }),
      // The "yes" that came after it.
      expect.objectContaining({ decision: 'refuse', rule: 'not_open' }),
    ]);
    expect(steps()).not.toContain('create_event approved');
    expect(gateChat.sent).toEqual([
      question(approval),
      [
        'Stopped. Inky will not read or change anything until you send "start" here. Open approvals are cancelled.',
        'No change to your calendar was being sent.',
      ].join('\n'),
      [
        'That did not answer a question, so nothing was changed.',
        'Inky is stopped. Send "start" to turn it on.',
        'There is no open question.',
      ].join('\n'),
    ]);
    const requests = calendar.requests.length;
    const off = 'That did not work. Inky is stopped. Nothing was read or changed.';
    expect(await tell('is it booked?')).toBe(off);
    expect(await tell('the first one')).toBe(off);
    expect(await tell(FIND)).toBe(off);
    expect(calendar.requests).toHaveLength(requests);
    expect(gateChat.sent).toHaveLength(3);
    expectUntouched(before);
  });
});
