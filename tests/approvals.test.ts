import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeClock } from '../fakes/clock.ts';
import { MAX_OPEN_APPROVALS } from '../src/gate/approvals.ts';
import type { Proposal } from '../src/gate/blocks/calendar/operations.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { Gate, type Approved, type AskRequest, type Prepared } from '../src/gate/gate.ts';
import { ActionLog, type LogDecision, type LogEntry } from '../src/gate/log.ts';
import { StopState } from '../src/gate/stop.ts';
import type { GateResponse } from '../src/types.ts';

// Lets a test choose the next codes drawn, and see the range asked for.
const draws = vi.hoisted(() => [] as number[]);
const ranges = vi.hoisted(() => [] as unknown[][]);
vi.mock('node:crypto', async (importOriginal) => {
  const crypto = await importOriginal<typeof import('node:crypto')>();
  return {
    ...crypto,
    randomInt: (max: number, ...rest: []) => {
      ranges.push([max, ...rest]);
      return draws.shift() ?? crypto.randomInt(max, ...rest);
    },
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
let execute: (approved: Approved) => Promise<Prepared>;
let guard: CalendarGuard;
let gate: Gate;

const ok = (actionId: string): GateResponse => ({ status: 'ok', actionId, result: {} });

const sendWith = (send: () => Promise<GateResponse>): Prepared => ({ kind: 'send', send });

/** Reads, then hands the gate the one write. */
async function write({ actionId, proposal }: Approved): Promise<Prepared> {
  await Promise.resolve();
  return sendWith(async () => {
    changes.push(proposal);
    return ok(actionId);
  });
}

/** A promise the test resolves itself. */
function held<T = void>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (release = resolve));
  return { promise, release };
}

const newGate = () => new Gate({ clock, log, guard, execute: (approved) => execute(approved) });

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
  ranges.length = 0;
  const stopPath = join(folder, 'stop.json');
  writeFileSync(join(folder, 'id'), '11111111-1111-4111-8111-111111111111\n');
  writeFileSync(stopPath, '{"stopped":false,"since":"2026-03-02T18:00:00.000Z"}\n');
  guard = new CalendarGuard(new StopState(stopPath, clock));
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
    const sent = approval.proposal as Proposal;
    const guests = sent.action === 'create_event' ? sent.guests : [];
    for (const part of [approval, approval.proposal, guests, guests[0], approval.shownOverlapIds]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
  });

  test('a value that freezing would not protect is refused', () => {
    const start = new Date(START) as unknown as string;
    expect(() => gate.ask(request({ proposal: proposal({ start }) }))).toThrow(TypeError);
    expect(gate.openApprovals()).toEqual([]);
  });

  const guest = { email: 'sam@example.com', flagged: false };
  test.each([
    ['a hole', Object.assign(new Array(2), { 1: guest })],
    ['only holes', new Array(1)],
    ['an extra property', Object.assign([guest], { bcc: 'eve@example.com' })],
    ['a hole made up by an extra property', Object.assign(new Array(1), { bcc: 'eve' })],
  ])('a guest list with %s is refused', (_, guests) => {
    expect(() => gate.ask(request({ proposal: proposal({ guests }) }))).toThrow(TypeError);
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
    expect(decisions()).toEqual(['ask:create_event.others', 'approved:user', 'expired:expired']);
  });

  test('a tick while a started action is slow does not report it as expired', async () => {
    execute = async (approved) =>
      sendWith(async () => {
        changes.push(approved.proposal);
        clock.advance(MINUTES_15);
        gate.tick();
        return ok(approved.actionId);
      });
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
    expect(decisions().slice(2)).toEqual(['expired:clock_rollback']);
  });

  test('the monotonic clock alone going back makes it invalid', async () => {
    let back = 0;
    const mine = { now: () => clock.now(), monotonicMs: () => clock.monotonicMs() - back };
    gate = new Gate({ clock: mine, log, guard, execute: (approved) => execute(approved) });
    const { code } = ask();
    back = 1;
    expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
    expect(changes).toEqual([]);
    expect(decisions()).toContain('expired:clock_rollback');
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
    const ready = held();
    execute = async (approved) => {
      await ready.promise;
      return write(approved);
    };
    const { code } = ask();
    const both = Promise.all([gate.answer(code, 'yes'), gate.answer(code, 'yes')]);
    ready.release();
    expect((await both).map((result) => result.outcome)).toEqual(['ran', 'not_open']);
    expect(changes).toHaveLength(1);
  });

  test('send is called exactly once, also when it answers with a failure', async () => {
    const send = vi.fn(async (): Promise<GateResponse> => unreachable);
    execute = async () => sendWith(send);
    const { code } = ask();
    await gate.answer(code, 'yes');
    await gate.answer(code, 'yes');
    expect(send).toHaveBeenCalledTimes(1);
  });

  /** The identifier the next question will get. */
  const next = () => `act-${asked + 1}`;
  const unreachable: GateResponse = {
    status: 'failed',
    actionId: 'x',
    reason: 'unreachable',
    message: 'The calendar is unreachable.',
  };
  const secret = () => {
    throw new Error('secret detail');
  };
  const fine = { status: 'ok', actionId: 'x', result: {} };
  const refused = { status: 'refused', actionId: 'x', reason: 'policy', message: 'No.' };
  const again = { status: 'pending_approval', actionId: 'x', expiresAt: START, message: 'Again?' };
  /** The same response about the action that is running. */
  const about = (response: object, { actionId }: Approved) => ({ ...response, actionId });

  /** Every one is a failure that uses up its approval, with one result entry. */
  async function failsAs(outcome: 'ran' | 'not_sent', reason: string) {
    const { code } = ask();
    const result = await gate.answer(code, 'yes');
    expect(result).toMatchObject({ outcome, response: { status: 'failed', reason }, logged: true });
    expect(entries().at(-1)).toMatchObject({ decision: 'result', result: reason });
    execute = write;
    expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
    expect(changes).toEqual([]);
    expect(JSON.stringify(result) + logText()).not.toContain('secret detail');
    return result;
  }

  test.each<[string, (approved: Approved) => unknown]>([
    ['throws', secret],
    ['returns nothing', () => undefined],
    ['returns null', () => null],
    ['returns a response', () => fine],
    ['returns an unknown kind', () => ({ kind: 'write' })],
    ['returns a send that is no function', () => ({ kind: 'send', send: 'secret detail' })],
    ['stops with no response', () => ({ kind: 'stop' })],
    ['stops but says ok', (a) => ({ kind: 'stop', response: about(fine, a) })],
    [
      'stops with a raw reason',
      (a) => ({ kind: 'stop', response: about({ ...refused, reason: 'secret detail' }, a) }),
    ],
    [
      'stops with an extra field',
      (a) => ({ kind: 'stop', response: about({ ...refused, error: 'secret detail' }, a) }),
    ],
    [
      'stops for another action',
      () => ({ kind: 'stop', response: { ...refused, actionId: 'secret detail' } }),
    ],
  ])('an executor that %s fails with nothing sent', async (_, returns) => {
    execute = async (approved) => returns(approved) as Prepared;
    const result = await failsAs('not_sent', 'internal_error');
    expect(result).toMatchObject({
      response: { message: 'The action failed and nothing was sent. Its approval is used up.' },
    });
  });

  test.each<[string, (approved: Approved) => unknown]>([
    ['throws', secret],
    ['rejects', () => Promise.reject(new Error('secret detail'))],
    ['returns nothing', () => undefined],
    ['returns a malformed response', () => ({ status: 'ok' })],
    ['returns a raw reason', (a) => about({ ...unreachable, reason: 'secret detail' }, a)],
    ['says refused', (a) => about(refused, a)],
    ['says it needs input', (a) => about({ status: 'needs_input', message: 'Who?' }, a)],
    ['asks again', (a) => about(again, a)],
    ['adds a field to ok', (a) => about({ ...fine, raw: 'secret detail' }, a)],
    ['adds a field to a failure', (a) => about({ ...unreachable, raw: 'secret detail' }, a)],
    ['answers for another action', () => ({ ...fine, actionId: 'secret detail' })],
    ['gives a result that is a list', (a) => about({ ...fine, result: ['secret detail'] }, a)],
  ])('a send that %s gives an unknown result', async (_, returns) => {
    execute = async (approved) =>
      sendWith((() => returns(approved)) as () => Promise<GateResponse>);
    const result = await failsAs('ran', 'unknown_result');
    expect(result).toMatchObject({
      response: {
        message:
          'The action was sent but its result is unknown. Check your calendar. Its approval is used up.',
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/nothing|not run|did not/i);
  });

  test('a failure that send reports is passed on', async () => {
    execute = async (approved) =>
      sendWith(async () => about(unreachable, approved) as GateResponse);
    await failsAs('ran', 'unreachable');
  });

  test.each([
    ['refused', refused],
    ['asking again', again],
    ['a failure', unreachable],
  ])('an executor that stops, %s, sends nothing', async (_, shape) => {
    const response = { ...shape, actionId: next() } as GateResponse;
    execute = async () => ({ kind: 'stop', response });
    const { code } = ask();
    expect(await gate.answer(code, 'yes')).toEqual({
      outcome: 'not_sent',
      actionId: expect.any(String),
      response,
      logged: true,
    });
    expect(entries().at(-1)).toMatchObject({ decision: 'result', rule: response.status });
    expect(await gate.answer(code, 'yes')).toEqual({ outcome: 'not_open' });
  });

  test('the executor is given nothing that could skip or repeat the check', async () => {
    let given: Approved | undefined;
    execute = async (approved) => {
      given = approved;
      return write(approved);
    };
    await gate.answer(ask().code, 'yes');
    expect(Object.keys(given!).sort()).toEqual([
      'actionId',
      'conversation',
      'proposal',
      'shownOverlapIds',
    ]);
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
      expect(gate.invalidateAll('stopped')).toEqual([]);
      return write(approved);
    };
    const running = ask();
    const open = ask();
    expect(await gate.answer(running.code, 'yes')).toMatchObject({ outcome: 'not_run' });
    expect(await gate.answer(open.code, 'yes')).toEqual({ outcome: 'not_open' });
    expect(changes).toEqual([]);
    expect(decisions().filter((line) => line === 'refuse:stopped')).toHaveLength(2);
  });

  test.each([
    ['expired:expired', () => (clock.advance(MINUTES_15), gate.tick())],
    ['refuse:stopped', () => gate.invalidateAll('stopped')],
  ])('%s is logged at once, even if the executor never finishes', async (line, end) => {
    execute = () => new Promise(() => {});
    void gate.answer(ask().code, 'yes');
    end();
    gate.tick();
    gate.invalidateAll('stopped');
    expect(decisions()).toEqual(['ask:create_event.others', 'approved:user', line]);
  });

  test('an ending that was logged is not logged again when the executor finishes', async () => {
    const ready = held();
    execute = async (approved) => {
      await ready.promise;
      return write(approved);
    };
    const answer = gate.answer(ask().code, 'yes');
    gate.invalidateAll('stopped');
    ready.release();
    expect(await answer).toMatchObject({ outcome: 'not_run', reason: 'approval_ended' });
    expect(decisions().slice(2)).toEqual(['refuse:stopped']);
    expect(changes).toEqual([]);
  });

  test('what was sent is reported until it finishes, not logged as refused', async () => {
    const reply = held<GateResponse>();
    const sending = held();
    execute = async () => sendWith(() => (sending.release(), reply.promise));
    const approval = ask();
    const answer = gate.answer(approval.code, 'yes');
    await sending.promise;
    expect(gate.invalidateAll('stopped')).toEqual([approval]);
    expect(gate.invalidate(approval.actionId, 'chat_unavailable')).toEqual([approval]);
    clock.advance(MINUTES_15);
    gate.tick();
    expect(decisions()).toEqual(['ask:create_event.others', 'approved:user']);
    reply.release(ok(approval.actionId));
    expect(await answer).toMatchObject({ outcome: 'ran', response: { status: 'ok' } });
    expect(decisions().slice(2)).toEqual(['result:ok']);
    expect(gate.invalidateAll('stopped')).toEqual([]);
    // For one action the caller must still learn that it happened.
    expect(gate.invalidate(approval.actionId, 'chat_unavailable')).toEqual([approval]);
  });

  test('a send that stops everything is itself reported as sent', async () => {
    let reported: unknown;
    execute = async (approved) =>
      sendWith(async () => {
        reported = gate.invalidateAll('stopped');
        return ok(approved.actionId);
      });
    const approval = ask();
    await gate.answer(approval.code, 'yes');
    expect(reported).toEqual([approval]);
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
  test('a code is drawn from all million six-digit numbers', () => {
    ask();
    expect(ranges).toEqual([[1_000_000]]);
    draws.push(999_999);
    expect(ask().code).toBe('999999');
  });

  test('five questions can be open and a sixth cannot', () => {
    for (let count = 0; count < 5; count++) ask();
    expect(gate.ask(request())).toEqual({ ok: false, reason: 'too_many_open' });
    expect(MAX_OPEN_APPROVALS).toBe(5);
  });

  test('no answer to a yes or no holds the code', async () => {
    const results: unknown[] = [];
    let code = 424_242;
    const run = async (prepare: typeof execute, verdict: 'yes' | 'no' = 'yes') => {
      execute = prepare;
      draws.push(code++);
      const approval = ask();
      results.push(await gate.answer(approval.code, verdict));
      results.push(await gate.answer(approval.code, verdict));
    };
    const fail = async (): Promise<never> => {
      throw new Error('boom');
    };
    await run(write);
    await run(write, 'no');
    await run(fail);
    await run(async () => sendWith(fail));
    await run(async (approved) => (gate.invalidateAll('stopped'), write(approved)));
    await run(async (approved) => (clock.advance(MINUTES_15), write(approved)));
    expect(results).toHaveLength(12);
    expect(JSON.stringify(results) + logText()).not.toMatch(/42424\d|boom/);
  });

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

describe('the last check and what comes back (T4b review)', () => {
  test('nothing is awaited between the last check and send', async () => {
    let armed = false;
    let turnPassed = false;
    let passedBeforeSend: boolean | undefined;
    const watched = {
      now: () => {
        // The first reading after the executor is the last check.
        if (armed) {
          armed = false;
          queueMicrotask(() => (turnPassed = true));
        }
        return clock.now();
      },
      monotonicMs: () => clock.monotonicMs(),
    };
    gate = new Gate({ clock: watched, log, guard, execute: (approved) => execute(approved) });
    execute = async ({ actionId }) => {
      armed = true;
      return sendWith(async () => {
        passedBeforeSend = turnPassed;
        return ok(actionId);
      });
    };
    await gate.answer(ask().code, 'yes');
    expect(passedBeforeSend).toBe(false);
  });

  test('a slow log write during the last check cannot let send run after 15:00', async () => {
    const real = log;
    log = {
      write(entry) {
        real.write(entry);
        if (entry.decision === 'expired') clock.advance(2000);
      },
    };
    gate = newGate();
    ask();
    clock.advance(1000);
    const running = ask();
    execute = async (approved) => {
      // The first question is now over, the second has one second left.
      clock.advance(MINUTES_15 - 1000);
      return write(approved);
    };
    expect(await gate.answer(running.code, 'yes')).toMatchObject({
      outcome: 'not_run',
      reason: 'approval_ended',
    });
    expect(changes).toEqual([]);
  });

  test('a result is a plain record, by type', () => {
    class Result {
      id = 'a';
    }
    const results: GateResponse[] = [
      { status: 'ok', actionId: 'a', result: { eventId: 'b', list: [1] } },
      // @ts-expect-error A list would be rejected after a successful write.
      { status: 'ok', actionId: 'a', result: [] },
      // @ts-expect-error So would an instance of a class.
      { status: 'ok', actionId: 'a', result: new Result() },
    ];
    expect(results).toHaveLength(3);
  });
});

describe('the visibility of a copy is part of what is approved (R3.3)', () => {
  test('it changes the digest, and cannot be changed afterwards', () => {
    const asked = (more: Partial<Create>) => {
      const result = gate.ask({
        actionId: 'act-visibility',
        rule: 'undo_cancel.others',
        proposal: proposal({ action: 'undo_cancel', ...more }),
      });
      if (!result.ok) throw new Error('not asked');
      return result.approval;
    };
    const plain = asked({});
    const hidden = asked({ visibility: 'private' });
    const lost = asked({ visibility: 'private', visibilityLost: { was: 'other' } });
    expect(new Set([plain, hidden, lost].map(({ digest }) => digest)).size).toBe(3);
    expect(Object.isFrozen((lost.proposal as Create).visibilityLost)).toBe(true);
    expect(() => Object.assign(hidden.proposal, { visibility: 'public' })).toThrow(TypeError);
  });
});
