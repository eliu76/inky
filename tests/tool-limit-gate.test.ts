// The gate and the look at NanoClaw's code (I2, R33, R34): nothing the assistant asks for is done
// unless a look begun after the request found the confirmed tool limit. The user's own ways keep
// working.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { init, layout, startGate, type GateOptions, type RunningGate } from '../src/main.ts';
import { codeFingerprint } from '../src/tool-limit/fingerprint.ts';
import { writeRecord } from '../src/tool-limit/record.ts';
import type { Look, Verdict } from '../src/tool-limit/types.ts';
import { Watch } from '../src/tool-limit/watch.ts';
import { readLog } from './support/gate-folder.ts';
import { connectAssistant, turnOnCalendar } from './support/running-gate.ts';

/** Stands for the patched db/messages-out.ts: among all that the patch adds is what goes there. */
const GUARDED = readFileSync(
  new URL('../nanoclaw/patches/limit-tools.patch', import.meta.url),
  'utf8',
)
  .split('\n')
  .filter((line) => /^\+(?!\+\+)/.test(line))
  .map((line) => line.slice(1))
  .join('\n');

const IN_PLACE: Verdict = { result: 'in_place' };
const LOST: Verdict = { result: 'lost', reason: 'code_no_limit' };
const UNREADABLE: Verdict = { result: 'unknown', reason: 'code_unreadable' };
const TIMED_OUT: Verdict = { result: 'unknown', reason: 'timed_out' };
const TOLD =
  "Inky cannot confirm the assistant's tool limit, so this is refused. Nothing was read or changed. The user can see why in the chat with Inky's own bot.";

const start = '2026-03-02T14:00:00-08:00';
const end = '2026-03-02T14:30:00-08:00';
const EVENT = { title: 'Lunch', start, end, guests: [] as string[] };
/** A valid request for each operation. */
const REQUESTS: Record<string, Record<string, unknown>> = {
  get_policy: {},
  list_guests: {},
  list_events: { from: start, to: end },
  find_free_time: { durationMinutes: 30, range: { type: 'next_week' } },
  create_event: EVENT,
  move_event: { eventId: 'abc123', start, end },
  cancel_event: { eventId: 'abc123' },
  undo: {},
};

let home: string;
let clock: FakeClock;
let chat: FakeChat;
let calendar: FakeCalendar;
let running: RunningGate | undefined;
let assistant: { client: Client; socket: Socket };
const sockets: Socket[] = [];

/** A look that finds what `found` says when it begins, and ends when the test lets it. */
function madeUpLook() {
  const made = {
    found: IN_PLACE,
    begun: 0,
    holding: false,
    held: [] as (() => void)[],
    look: (() => {
      made.begun++;
      const found = made.found;
      if (!made.holding) return Promise.resolve(found);
      return new Promise((resolve) => made.held.push(() => resolve(found)));
    }) as Look,
  };
  return made;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inky-limit-'));
  clock = new FakeClock();
  chat = new FakeChat({ clock });
  init(home, clock);
  turnOnCalendar(home);
  writeFileSync(
    layout(home).settings,
    `timezone: America/Los_Angeles
user: { senderId: '1000001', chatId: '1000001' }
calendar: { provider: google, id: primary }
workHours: { days: [mon], start: '09:00', end: '17:00' }
guests:
  - { name: Sam, email: sam@example.com }
summaryTime: '11:00'
`,
  );
  calendar = new FakeCalendar();
});

afterEach(async () => {
  vi.useRealTimers();
  sockets.splice(0).forEach((socket) => socket.destroy());
  await running?.close();
  running = undefined;
  rmSync(home, { recursive: true, force: true });
});

/** Without `toolLimit`, the gate looks as it does for the owner. */
async function gate(options: Partial<GateOptions> = {}): Promise<void> {
  running = await startGate({
    home,
    clock,
    chat,
    say: () => {},
    connector: (_, beforeRequest) => {
      calendar.beforeRequest = beforeRequest;
      return calendar;
    },
    ...options,
  });
}

async function connect(): Promise<void> {
  assistant = await connectAssistant(running!.socketPath);
  sockets.push(assistant.socket);
}

async function ask(name: string, args = REQUESTS[name]!) {
  const result = await assistant.client.callTool({ name, arguments: args });
  return JSON.parse((result.content as { text: string }[])[0]!.text);
}

const log = () => readLog(layout(home).folders.state);
/** What the looks found, as the log has it. */
const findings = () =>
  log()
    .filter(({ action }) => action === 'tool_limit')
    .map(({ decision, rule }) => `${decision} ${rule}`);
const until = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 5 });

describe('the refusal (R34)', () => {
  test('with nothing confirmed, all eight operations are refused and the calendar is untouched', async () => {
    await gate();
    await connect();
    const { tools } = await assistant.client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual(Object.keys(REQUESTS).sort());
    for (const name of Object.keys(REQUESTS)) {
      expect(await ask(name)).toMatchObject({
        status: 'refused',
        reason: 'tool_limit_unconfirmed',
        message: TOLD,
      });
      expect(log().at(-1)).toMatchObject({
        decision: 'refuse',
        rule: 'tool_limit:not_confirmed',
      });
    }
    expect(calendar.requests).toEqual([]);
  });

  test('the files decide, at once and without "start", and each change is logged (R34.6, R35.1)', async () => {
    const code = join(home, 'made-up-code');
    mkdirSync(join(code, 'providers'), { recursive: true });
    mkdirSync(join(code, 'db'), { recursive: true });
    writeFileSync(join(code, 'db/messages-out.ts'), GUARDED);
    const source = (lines: string) => writeFileSync(join(code, 'providers/claude.ts'), lines);
    const limited = 'tools: [],\nstrictMcpConfig: true,\nsettingSources: [],\n';
    source(limited);
    writeRecord(layout(home).nanoclaw, {
      version: 1,
      codeFolder: code,
      code: (await codeFingerprint(code))!.code,
      confirmedAt: clock.now().toISOString(),
    });
    await gate();
    await connect();
    expect(await ask('get_policy')).toMatchObject({ status: 'ok' });
    // A first "in place" is not a change.
    expect(findings()).toEqual([]);
    source('nothing\n');
    expect(await ask('get_policy')).toMatchObject({ reason: 'tool_limit_unconfirmed' });
    expect(log().at(-1)).toMatchObject({ rule: 'tool_limit:code_no_limit' });
    await ask('get_policy');
    source(limited);
    expect(await ask('get_policy')).toMatchObject({ status: 'ok' });
    expect(findings()).toEqual(['refuse lost:code_no_limit', 'allow in_place']);
  });
});

describe('the user keeps their own ways (R33.3, R34.2)', () => {
  test('"stop", "start", an open approval and the summary never wait, and nothing lifts the refusal', async () => {
    const made = madeUpLook();
    await gate({ toolLimit: made.look });
    await connect();
    await ask('create_event', { ...EVENT, guests: ['Sam'] });
    const code = /"yes (\d{6})"/.exec(chat.sent.at(-1)!)![1];

    // From here on no look ends.
    made.holding = true;
    await chat.asUser('stop');
    expect(chat.sent.at(-1)).toContain('Stopped.');
    await chat.asUser('start');
    expect(chat.sent.at(-1)).toContain('Started.');
    // "stop" ended that question.
    await chat.asUser(`yes ${code}`);
    expect(calendar.events()).toEqual([]);

    made.holding = false;
    made.held.splice(0).forEach((end) => end());
    await ask('create_event', { ...EVENT, guests: ['Sam'] });
    const open = /"yes (\d{6})"/.exec(chat.sent.findLast((text) => text.includes('"yes '))!)![1];
    made.holding = true;
    await chat.asUser(`yes ${open}`);
    await running!.idle();
    expect(calendar.events()).toHaveLength(1);
    // The summary is due at 11:00.
    clock.advance(60 * 60_000);
    running!.tick();
    await running!.idle();
    expect(chat.sent.at(-1)).toContain('Lunch');
    made.holding = false;
    made.held.splice(0).forEach((end) => end());

    made.found = LOST;
    await running!.close();
    await gate({ toolLimit: made.look });
    await chat.asUser('start');
    await connect();
    expect(await ask('get_policy')).toMatchObject({ reason: 'tool_limit_unconfirmed' });
  });

  test('a refusal carries no notice about the calendar; it comes once confirmed again (R34.1)', async () => {
    const made = madeUpLook();
    await gate({ toolLimit: made.look });
    await connect();
    await ask('create_event', { ...EVENT, guests: ['Sam'] });
    const code = /"yes (\d{6})"/.exec(chat.sent.at(-1)!)![1];
    calendar.seed({
      id: 'dentist',
      summary: 'Dentist',
      start: { dateTime: start },
      end: { dateTime: end },
    });
    made.found = LOST;
    await chat.asUser(`yes ${code}`);
    await running!.idle();

    const refused = await ask('get_policy');
    expect(refused.message).toBe(TOLD);
    expect(refused).not.toHaveProperty('note');
    // Also what is turned down before any look.
    for (const [name, args] of [
      ['no_such_operation', {}],
      ['get_policy', { more: 1 }],
    ] as const) {
      expect(JSON.stringify(await ask(name, args))).not.toContain('another event');
    }
    made.found = IN_PLACE;
    expect((await ask('get_policy')).note).toContain('another event now takes that time');
  });

  test('a "stop" during the look ends the request, also with a "start" right after it', async () => {
    const made = madeUpLook();
    await gate({ toolLimit: made.look });
    await connect();
    made.holding = true;
    const answer = ask('create_event');
    await until(() => expect(made.held).toHaveLength(1));
    await chat.asUser('stop');
    await chat.asUser('start');
    made.holding = false;
    made.held.splice(0).forEach((end) => end());
    expect(await answer).toMatchObject({ status: 'refused', reason: 'stopped' });
    expect(calendar.requests).toEqual([]);
  });
});

const LOST_MESSAGE = `Warning: NanoClaw's code no longer holds the assistant's tool limit.
The assistant may be able to run commands and use the web. Inky cannot prevent that.
Inky now refuses everything the assistant asks for. "start" does not change this.
Do not write to the assistant. On the computer, follow "When the tool limit is lost" in docs/setup.md.`;
const cannotTell = (reason: string) =>
  `I cannot tell whether the assistant still has its tool limit: ${reason}
Nothing may be wrong, but until it is clear I refuse everything the assistant asks for.
On the computer, follow "When the tool limit is not confirmed" in docs/setup.md.`;
const ALL_CLEAR =
  "NanoClaw's code holds the confirmed tool limit again. Inky takes the assistant's requests again. If you have not restarted the assistant since the repair, do it now.";
const STILL_REFUSED =
  'Requests from the assistant are still refused, because its tool limit is not confirmed.';

describe('what the user is told (R34, R35.1)', () => {
  /** A tick, and all that it started. */
  const tick = async () => {
    running!.tick();
    await running!.idle();
  };
  /** A look 55 seconds after the last one, and what it leads to. */
  const lookAgain = async (made: ReturnType<typeof madeUpLook>) => {
    const { begun } = made;
    clock.advance(55_000);
    running!.tick();
    await until(() => expect(made.begun).toBeGreaterThan(begun));
    await running!.idle();
  };

  test('a loss at once, also while stopped, until delivered, and again after a restart', async () => {
    const made = madeUpLook();
    made.found = LOST;
    chat.offline = true;
    const window: string[] = [];
    await gate({ toolLimit: made.look, say: (line) => window.push(line) });
    await chat.asUser('stop');
    await running!.idle();
    expect(window).toContain(LOST_MESSAGE);
    chat.offline = false;
    await tick();
    expect(chat.sent).toEqual([]);
    clock.advance(30_000);
    await tick();
    expect(chat.sent).toEqual([LOST_MESSAGE]);
    await lookAgain(made);
    await connect();
    await ask('get_policy');
    await running!.idle();
    expect(chat.sent).toEqual([LOST_MESSAGE]);

    await running!.close();
    await gate({ toolLimit: made.look });
    await until(() => expect(chat.sent).toEqual([LOST_MESSAGE, LOST_MESSAGE]));
  });

  test('"cannot tell" at the first refusal for each reason, and the all-clear only after a warning', async () => {
    const made = madeUpLook();
    await gate({ toolLimit: made.look });
    await connect();
    // Nobody was warned, so nothing is taken back.
    made.found = UNREADABLE;
    await lookAgain(made);
    made.found = IN_PLACE;
    await lookAgain(made);
    expect(chat.sent).toEqual([]);

    made.found = UNREADABLE;
    await lookAgain(made);
    expect(chat.sent).toEqual([]);
    await ask('get_policy');
    await ask('get_policy');
    await running!.idle();
    const unreadable = cannotTell("NanoClaw's code cannot be read in full.");
    expect(chat.sent).toEqual([unreadable]);

    made.found = TIMED_OUT;
    await ask('get_policy');
    await running!.idle();
    const slow = cannotTell("The look at NanoClaw's code took too long.");
    expect(chat.sent).toEqual([unreadable, slow]);

    made.found = IN_PLACE;
    await ask('get_policy');
    await running!.idle();
    expect(chat.sent).toEqual([unreadable, slow, ALL_CLEAR]);
  });

  test('the answer to "start" says that requests are still refused, only while they are', async () => {
    const made = madeUpLook();
    made.found = LOST;
    await gate({ toolLimit: made.look });
    await running!.idle();
    await chat.asUser('start');
    await running!.idle();
    expect(chat.sent.at(-1)).toBe(`Inky was not stopped. Nothing changed.\n${STILL_REFUSED}`);
    made.found = IN_PLACE;
    await lookAgain(made);
    await chat.asUser('start');
    await running!.idle();
    expect(chat.sent.at(-1)).toBe('Inky was not stopped. Nothing changed.');
  });

  test('without a chat, the window says at the start what to do', async () => {
    const window: string[] = [];
    await gate({ chat: undefined, say: (line) => window.push(line) });
    await until(() =>
      expect(window).toContain(
        "NanoClaw is not confirmed, so the assistant's requests are refused. Do step 8 of docs/setup.md, then run: pnpm run confirm",
      ),
    );
  });

  test('a message holds nothing of a file, a path or an error', async () => {
    writeRecord(layout(home).nanoclaw, {
      version: 1,
      codeFolder: join(home, 'made-up-code'),
      code: '0'.repeat(64),
      confirmedAt: clock.now().toISOString(),
    });
    mkdirSync(join(home, 'made-up-code/providers'), { recursive: true });
    mkdirSync(join(home, 'made-up-code/db'), { recursive: true });
    writeFileSync(join(home, 'made-up-code/db/messages-out.ts'), GUARDED);
    writeFileSync(
      join(home, 'made-up-code/providers/claude.ts'),
      'tools: [],\nstrictMcpConfig: true,\nsettingSources: [],\nmarker\n',
    );
    await gate();
    await connect();
    await ask('get_policy');
    await running!.idle();
    expect(chat.sent).toEqual([cannotTell("NanoClaw's code has changed since it was confirmed.")]);

    await running!.close();
    await gate({ toolLimit: () => Promise.reject(new Error(`marker in ${home}`)) });
    await connect();
    await ask('get_policy');
    await running!.idle();
    expect(chat.sent.at(-1)).toBe(cannotTell("NanoClaw's code cannot be read in full."));
  });
});

describe('when the gate looks (R33)', () => {
  test('at its start, at each connection, and again before 60 seconds pass', async () => {
    const made = madeUpLook();
    await gate({ toolLimit: made.look });
    // Without waiting, so that no tick can have looked.
    expect(made.begun).toBe(1);
    await connect();
    await until(() => expect(made.begun).toBe(2));
    clock.advance(54_000);
    running!.tick();
    await running!.idle();
    expect(made.begun).toBe(2);
    clock.advance(1000);
    running!.tick();
    await until(() => expect(made.begun).toBe(3));
  });

  test('a request that waits for a look is refused when the gate closes', async () => {
    const made = madeUpLook();
    await gate({ toolLimit: made.look });
    await connect();
    await until(() => expect(made.begun).toBe(2));
    made.holding = true;
    // No reply can arrive: the gate ends the connection.
    void ask('get_policy').catch(() => {});
    await until(() => expect(made.held).toHaveLength(1));
    await running!.close();
    expect(log().at(-1)).toMatchObject({ action: 'get_policy', rule: 'tool_limit:timed_out' });
  });

  const watching = (look: Look) => {
    const changes: Verdict[] = [];
    const watch = new Watch({ look, clock, changed: (found) => changes.push(found) });
    return { watch, changes };
  };

  test('each caller gets a look begun after its call, and those that wait share it', async () => {
    const made = madeUpLook();
    made.holding = true;
    const { watch } = watching(made.look);
    const first = watch.check();
    await until(() => expect(made.held).toHaveLength(1));
    made.found = LOST;
    const later = [watch.check(), watch.check()];
    made.holding = false;
    made.held.splice(0).forEach((end) => end());
    expect(await first).toEqual(IN_PLACE);
    expect(await Promise.all(later)).toEqual([LOST, LOST]);
    expect(made.begun).toBe(2);
  });

  test.each([
    ['does not end in 5 seconds', () => new Promise<Verdict>(() => {}), TIMED_OUT],
    ['fails', () => Promise.reject(new Error('made up')), UNREADABLE],
    [
      'throws at once',
      (): Promise<Verdict> => {
        throw new Error('made up');
      },
      UNREADABLE,
    ],
    ['cannot read the code', () => Promise.resolve(UNREADABLE), UNREADABLE],
  ])('a look that %s is repeated once', async (_, bad, verdict) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const good of [1, 2]) {
      const look = vi.fn<Look>(bad);
      if (good === 2) look.mockImplementationOnce(bad).mockResolvedValue(IN_PLACE);
      else look.mockImplementationOnce(bad);
      const answer = watching(look).watch.check();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await answer).toEqual(good === 2 ? IN_PLACE : verdict);
      expect(look).toHaveBeenCalledTimes(2);
    }
  });
});
