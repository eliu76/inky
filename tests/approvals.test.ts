import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import { MAX_OPEN_APPROVALS, type Proposal } from '../src/gate/approvals.ts';
import { ApprovalError, Gate, type Approved, type AskRequest } from '../src/gate/gate.ts';
import { ActionLog, type LogDecision, type LogEntry } from '../src/gate/log.ts';
import type { GateResponse } from '../src/types.ts';

// Lets a test choose the next codes drawn.
const draws = vi.hoisted(() => [] as number[]);
vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('node:crypto')>();
  return {
    ...crypto,
    randomInt: (max: number) => draws.shift() ?? crypto.randomInt(max),
  };
});

const MINUTES_15 = 900_000;
const START = '2026-03-02T10:00:00-08:00';

let folder: string;
let clock: FakeClock;
let failing: Set<LogDecision>;
let log: { write(entry: LogEntry): void };
/** What the stand-in for the calendar was told to change. */
let changes: Approved['proposal'][];
let execute: (approved: Approved) => Promise<GateResponse>;
let gate: Gate;

const ok = (actionId: string): GateResponse => ({ status: 'ok', actionId, result: {} });

async function write({ actionId, proposal, check }: Approved): Promise<GateResponse> {
  await Promise.resolve();
  check();
  changes.push(proposal);
  return ok(actionId);
}

const newGate = () => new Gate({ clock, log, execute: (approved) => execute(approved) });

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-approvals-')));
  clock = new FakeClock(START);
  const real = new ActionLog(join(folder, 'actions.jsonl'), clock);
  failing = new Set();
  log = {
    write(entry) {
      if (failing.has(entry.decision)) throw new Error('disk full');
      real.write(entry);
    },
  };
  changes = [];
  execute = write;
  draws.length = 0;
  gate = newGate();
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

const logText = () => readFileSync(join(folder, 'actions.jsonl'), 'utf8');
const entries = (): (LogEntry & { time: string })[] =>
  logText()
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line));
const decisions = () => entries().map((entry) => `${entry.decision}:${entry.rule}`);

type Create = Extract<Proposal, { action: 'create_event' | 'undo_cancel' }>;
const proposal = (changed: Partial<Create> = {}): Create => ({
  action: 'create_event',
  calendarId: 'primary',
  eventId: 'abcdefghij0123456789abcdef',
  title: 'Planning',
  description: 'Agenda',
  location: 'Room 1',
  guests: [{ email: 'sam@example.com', flagged: false }],
  start: '2026-03-09T10:00:00-07:00',
  end: '2026-03-09T10:30:00-07:00',
  timeZone: 'America/Los_Angeles',
  transparency: 'opaque',
  sendUpdates: 'all',
  ...changed,
});

let asked = 0;
const request = (changed: Partial<AskRequest> = {}): AskRequest => ({
  actionId: `act-${++asked}`,
  conversation: 'conv-1',
  rule: 'create_event.others',
  proposal: proposal(),
  ...changed,
});

function ask(changed: Partial<AskRequest> = {}) {
  const result = gate.ask(request(changed));
  if (!result.ok) throw new Error(result.reason);
  return result.approval;
}

describe('nothing changes without a yes (R3.1, R3.9)', () => {
  test('asking runs nothing, and a yes runs the exact proposal once', async () => {
    const approval = ask();
    expect(changes).toEqual([]);
    expect(await gate.answer(approval.code, 'yes')).toMatchObject({ outcome: 'ran' });
    expect(changes).toEqual([proposal()]);
  });

  test('no answer changes nothing', () => {
    ask();
    clock.advance(MINUTES_15);
    gate.tick();
    expect(changes).toEqual([]);
    expect(decisions()).toEqual(['ask:create_event.others', 'expired:expired']);
  });

  test('"no" changes nothing, and a later yes does not either', async () => {
    const { code } = ask();
    expect(await gate.answer(code, 'no')).toMatchObject({ outcome: 'declined' });
    expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
    expect(changes).toEqual([]);
  });

  test('a code that names no open question changes nothing and leaves the others open', async () => {
    draws.push(1, 2);
    ask();
    ask();
    for (const code of ['000003', '', '1', '00000 1']) {
      expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
    }
    expect(changes).toEqual([]);
    expect(gate.openApprovals()).toHaveLength(2);
  });

  test('anything other than yes or no changes nothing', async () => {
    const { code } = ask();
    expect(await gate.answer(code, 'YES please' as 'yes')).toEqual({ outcome: 'not_open' });
    expect(changes).toEqual([]);
    expect(gate.openApprovals()).toHaveLength(1);
  });
});

describe('exact binding (R3.3)', () => {
  const differences: Partial<Create>[] = [
    { action: 'undo_cancel' },
    { calendarId: 'other' },
    { eventId: 'zzzzzzzzzz' },
    { title: 'Planning ' },
    { description: 'agenda' },
    { location: 'Room 2' },
    { guests: [{ email: 'kim@example.com', flagged: false }] },
    { guests: [...proposal().guests, { email: 'kim@example.com', flagged: false }] },
    { guests: [{ email: 'sam@example.com', flagged: true }] },
    { start: '2026-03-09T10:01:00-07:00' },
    { end: '2026-03-09T10:31:00-07:00' },
    { timeZone: 'Europe/Paris' },
    { transparency: 'transparent' },
    { sendUpdates: 'none' },
  ];

  test.each(differences)('%o gives another digest', (changed) => {
    expect(ask({ proposal: proposal(changed) }).digest).not.toBe(ask().digest);
  });

  test('the digest does not depend on the order the fields were written in', () => {
    const reversed = Object.fromEntries(Object.entries(proposal()).reverse()) as Create;
    expect(ask({ proposal: reversed }).digest).toBe(ask().digest);
  });

  test("changing the caller's objects afterwards has no effect", async () => {
    const mine = proposal();
    const overlaps = ['busy-1'];
    const approval = ask({ proposal: mine, shownOverlapIds: overlaps });
    mine.title = 'Changed';
    mine.guests[0]!.email = 'eve@example.com';
    mine.guests.push({ email: 'kim@example.com', flagged: false });
    overlaps.push('busy-2');
    await gate.answer(approval.code, 'yes');
    expect(changes).toEqual([proposal()]);
    expect(approval.shownOverlapIds).toEqual(['busy-1']);
  });

  test('neither the approval nor its proposal can be edited', () => {
    const approval = ask();
    const guests = approval.proposal.action === 'create_event' ? approval.proposal.guests : [];
    for (const part of [approval, approval.proposal, guests, guests[0], approval.shownOverlapIds]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
  });

  test('a value that freezing would not protect is refused', () => {
    const start = new Date(START) as unknown as string;
    expect(() => gate.ask(request({ proposal: proposal({ start }) }))).toThrow(TypeError);
    expect(gate.openApprovals()).toEqual([]);
  });

  test('a yes for one event never touches another', async () => {
    const first = ask();
    ask({ proposal: proposal({ eventId: 'otherevent' }) });
    await gate.answer(first.code, 'yes');
    expect(changes.map((change) => change.eventId)).toEqual([proposal().eventId]);
  });
});

describe('15 minutes (R3.5)', () => {
  test('the expiry time is 15 minutes after the question', () => {
    expect(ask().expiresAt).toBe('2026-03-02T18:15:00.000Z');
  });

  test('works at 14:59', async () => {
    const { code } = ask();
    clock.advance(MINUTES_15 - 1000);
    expect(await gate.answer(code, 'yes')).toMatchObject({ outcome: 'ran' });
    expect(changes).toHaveLength(1);
  });

  test('does not work at 15:00', async () => {
    const { code } = ask();
    clock.advance(MINUTES_15);
    expect(await gate.answer(code, 'yes')).toMatchObject({ outcome: 'expired' });
    expect(changes).toEqual([]);
  });

  test('the wall clock alone passing 15 minutes expires it, for good', async () => {
    const { code } = ask();
    clock.setWallClock('2026-03-02T10:15:00-08:00');
    gate.tick();
    clock.setWallClock(START);
    expect(await gate.answer(code, 'yes')).toMatchObject({ outcome: 'expired' });
    expect(changes).toEqual([]);
  });

  test('the monotonic clock alone passing 15 minutes expires it', async () => {
    const { code } = ask();
    clock.advance(MINUTES_15);
    clock.setWallClock('2026-03-02T10:01:00-08:00');
    expect(await gate.answer(code, 'yes')).toMatchObject({ outcome: 'expired' });
    expect(changes).toEqual([]);
  });

  test.each([
    ['both clocks', () => clock.advance(2000)],
    ['the wall clock', () => clock.setWallClock('2026-03-02T10:15:00-08:00')],
    [
      'the monotonic clock',
      () => {
        clock.advance(2000);
        clock.setWallClock('2026-03-02T10:14:59-08:00');
      },
    ],
  ])('the start of the action is covered too: %s', async (_, pass) => {
    execute = async (approved) => {
      pass();
      return write(approved);
    };
    const { code } = ask();
    clock.advance(MINUTES_15 - 1000);
    expect(await gate.answer(code, 'yes')).toMatchObject({
      outcome: 'not_run',
      reason: 'approval_ended',
    });
    expect(changes).toEqual([]);
    expect(decisions().at(-1)).toBe('expired:expired');
  });

  test('a tick while a started action is slow does not report it as expired', async () => {
    execute = async (approved) => {
      approved.check();
      changes.push(approved.proposal);
      clock.advance(MINUTES_15);
      gate.tick();
      return ok(approved.actionId);
    };
    expect(await gate.answer(ask().code, 'yes')).toMatchObject({ outcome: 'ran' });
    expect(decisions()).toEqual(['ask:create_event.others', 'approved:user', 'result:ok']);
  });
});

describe('clock going back (R3.6)', () => {
  test('a time before the question makes it invalid, also after the clock recovers', async () => {
    const { code } = ask();
    clock.setWallClock('2026-03-02T09:59:59-08:00');
    gate.tick();
    clock.setWallClock('2026-03-02T10:00:30-08:00');
    expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
    expect(changes).toEqual([]);
    expect(decisions()).toContain('expired:clock_rollback');
  });

  test('it is noticed at the answer itself', async () => {
    const { code } = ask();
    clock.setWallClock('2026-03-02T09:00:00-08:00');
    expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
    clock.setWallClock(START);
    expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
    expect(changes).toEqual([]);
  });

  test('it is noticed just before the write', async () => {
    execute = async (approved) => {
      clock.setWallClock('2026-03-02T09:00:00-08:00');
      return write(approved);
    };
    expect(await gate.answer(ask().code, 'yes')).toMatchObject({ outcome: 'not_run' });
    expect(changes).toEqual([]);
  });
});

describe('single use (R3.7, R3.8)', () => {
  test('a second yes does nothing', async () => {
    const { code } = ask();
    await gate.answer(code, 'yes');
    expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
    expect(changes).toHaveLength(1);
  });

  test('two yes at the same moment make exactly one change', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    execute = async (approved) => {
      await held;
      return write(approved);
    };
    const { code } = ask();
    const both = Promise.all([gate.answer(code, 'yes'), gate.answer(code, 'yes')]);
    release();
    expect((await both).map((result) => result.outcome)).toEqual(['ran', 'not_open']);
    expect(changes).toHaveLength(1);
  });

  test('a check kept after the action no longer passes', async () => {
    let kept = () => {};
    execute = async (approved) => {
      kept = approved.check;
      return write(approved);
    };
    await gate.answer(ask().code, 'yes');
    expect(kept).toThrow(ApprovalError);
  });

  test.each([
    [
      'throws',
      async (): Promise<GateResponse> => {
        throw new Error('secret detail');
      },
      'internal_error',
    ],
    [
      'reports a failure',
      async (): Promise<GateResponse> => ({
        status: 'failed',
        actionId: 'x',
        reason: 'unreachable',
        message: 'The calendar is unreachable.',
      }),
      'unreachable',
    ],
  ])('an action that %s uses up its approval', async (_, failure, reason) => {
    execute = failure;
    const { code } = ask();
    expect(await gate.answer(code, 'yes')).toMatchObject({
      outcome: 'ran',
      response: { status: 'failed', reason },
    });
    execute = write;
    expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
    expect(changes).toEqual([]);
    expect(logText()).not.toContain('secret detail');
  });
});

describe('restart (R3.10)', () => {
  test('open and used approvals do nothing on a new gate', async () => {
    const used = ask();
    await gate.answer(used.code, 'yes');
    const open = ask();
    gate = newGate();
    for (const { code } of [used, open]) {
      expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
    }
    expect(gate.openApprovals()).toEqual([]);
    expect(changes).toHaveLength(1);
  });
});

describe('invalidate', () => {
  test('one approval, leaving the others', async () => {
    const first = ask();
    const second = ask();
    gate.invalidate(first.actionId, 'chat_unavailable');
    expect(await gate.answer(first.code, 'yes')).toEqual({ outcome: 'not_open' });
    expect(gate.openApprovals()).toEqual([second]);
    expect(decisions()).toContain('refuse:chat_unavailable');
    expect(changes).toEqual([]);
  });

  test('all of them, including one claimed but not yet written', async () => {
    execute = async (approved) => {
      gate.invalidateAll('stopped');
      return write(approved);
    };
    const running = ask();
    const open = ask();
    expect(await gate.answer(running.code, 'yes')).toMatchObject({ outcome: 'not_run' });
    expect(await gate.answer(open.code, 'yes')).toEqual({ outcome: 'not_open' });
    expect(changes).toEqual([]);
    expect(decisions().filter((line) => line === 'refuse:stopped')).toHaveLength(2);
  });

  test('takes effect even if the log cannot be written', async () => {
    const { code } = ask();
    failing.add('refuse');
    gate.invalidateAll('stopped');
    expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
    expect(changes).toEqual([]);
  });
});

describe('codes and the limit', () => {
  test('a code is six digits and is never issued twice', async () => {
    draws.push(7, 7, 8, 7, 8, 9);
    const first = ask();
    const second = ask();
    await gate.answer(first.code, 'no');
    await gate.answer(second.code, 'yes');
    expect([first.code, second.code, ask().code]).toEqual(['000007', '000008', '000009']);
  });

  test('if no unused code can be drawn, nothing is created', () => {
    draws.push(...Array<number>(101).fill(5));
    ask();
    expect(() => gate.ask(request())).toThrow('no unused approval code');
    expect(gate.openApprovals()).toHaveLength(1);
  });

  test('at the limit a new question is refused and the open ones stay', () => {
    const open = Array.from({ length: MAX_OPEN_APPROVALS }, () => ask());
    expect(gate.ask(request())).toEqual({ ok: false, reason: 'too_many_open' });
    expect(gate.openApprovals()).toEqual(open);
    expect(decisions().at(-1)).toBe('refuse:too_many_open');
  });

  test('a closed or expired question frees its place', async () => {
    const [first] = Array.from({ length: MAX_OPEN_APPROVALS }, () => ask());
    await gate.answer(first!.code, 'no');
    ask();
    clock.advance(MINUTES_15);
    ask();
    expect(gate.openApprovals()).toHaveLength(1);
  });
});

describe('log (R6.1, R6.3)', () => {
  test('question, answer and result are linked, and no entry holds the code', async () => {
    draws.push(424242);
    const approval = ask();
    await gate.answer(approval.code, 'yes');
    await gate.answer(approval.code, 'yes');
    expect(decisions()).toEqual([
      'ask:create_event.others',
      'approved:user',
      'result:ok',
      'refuse:not_open',
    ]);
    for (const entry of entries()) {
      expect(entry).toMatchObject({
        action: 'create_event',
        actionId: approval.actionId,
        conversation: 'conv-1',
        approvalDigest: approval.digest,
        eventId: proposal().eventId,
      });
    }
    expect(logText()).not.toContain('424242');
  });

  test('a decline and an answer to no question are logged', async () => {
    const { code } = ask();
    await gate.answer(code, 'no');
    draws.length = 0;
    await gate.answer('not-a-code', 'yes');
    expect(decisions()).toEqual(['ask:create_event.others', 'declined:user', 'refuse:not_open']);
    expect(logText()).not.toContain('not-a-code');
  });

  test('a question that cannot be logged is not created', () => {
    failing.add('ask');
    expect(gate.ask(request())).toEqual({ ok: false, reason: 'log_unavailable' });
    expect(gate.openApprovals()).toEqual([]);
  });

  test('an approval that cannot be logged does not run and is used up', async () => {
    const { code } = ask();
    failing.add('approved');
    expect(await gate.answer(code, 'yes')).toMatchObject({
      outcome: 'not_run',
      reason: 'log_unavailable',
    });
    failing.clear();
    expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
    expect(changes).toEqual([]);
  });

  test('a result that cannot be logged is reported', async () => {
    failing.add('result');
    expect(await gate.answer(ask().code, 'yes')).toMatchObject({ outcome: 'ran', logged: false });
    expect(changes).toHaveLength(1);
  });
});
