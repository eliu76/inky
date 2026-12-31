// The places in the gate where reading email fits in, tried with made-up blocks: what the user types,
// a draft handed from one block to another, the start and the open page. Each test tries to get a
// write, a question or a call that must not be.

import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { BlockContext, Draft, Opened } from '../src/gate/block.ts';
import type { AnyBlock } from '../src/gate/blocks/index.ts';
import { CalendarGuard, StoppedError } from '../src/gate/calendar-guard.ts';
import { Gate } from '../src/gate/gate.ts';
import { pageApi } from '../src/gate/page.ts';
import { StopState } from '../src/gate/stop.ts';
import type { GateResponse } from '../src/types.ts';
import { mailGate, shipped } from './support/mail-gate.ts';

const DRAFT: Draft = {
  title: 'Bill',
  start: '2026-03-09T09:00:00-07:00',
  end: '2026-03-09T09:15:00-07:00',
  assumedEnd: false,
};

let w: ReturnType<typeof mailGate>;
/** What the two made-up blocks were called with. */
let calls: unknown[][];
let contexts: BlockContext<any, any>[];
/** What the adding block answers after "yes". */
let sent: 'ok' | 'unknown' | 'failed' | 'stop';
let response: GateResponse | undefined;

const words = {
  details: () => ['Action: add'],
  askedAgain: () => undefined,
  summary: () => 'Add',
  tooLong: () => 'Too long.',
};

function block(name: string, action: string, opened: Partial<Opened<never, never>>): AnyBlock {
  return {
    name,
    noun: `your ${name}`,
    operations: new Map(),
    actions: [action],
    outsideText: [],
    data: { reads: 'Nothing.', keeps: 'Nothing.', wants: [] },
    words,
    open: () => ({
      run: async () => {
        throw new Error('no operation');
      },
      approved: async ({ actionId }) => {
        if (sent === 'stop') {
          return { kind: 'stop', response: { status: 'needs_input', actionId, message: 'no' } };
        }
        const answers = {
          ok: { status: 'ok' as const, actionId, result: {} },
          unknown: { status: 'failed' as const, actionId, reason: 'unknown_result', message: 'u' },
          failed: { status: 'failed' as const, actionId, reason: 'unreachable', message: 'f' },
        };
        const answer = answers[sent];
        return { kind: 'send', send: async () => answer as GateResponse };
      },
      typed: () => undefined,
      ...opened,
    }),
  };
}

/** Gives the draft for "add N", as the mail block is to. */
const source = block('post', 'post_line', {
  typed: (text) => {
    calls.push(['typed', text]);
    const found = /^add (\d+)$/.exec(text.trim());
    return found ? { draft: DRAFT, ref: Number(found[1]) } : undefined;
  },
  settled: (ref, how) => void calls.push(['settled', ref, how]),
  begin: (context) => {
    contexts.push(context);
    calls.push(['begin']);
  },
  look: async (opened, context) => {
    contexts.push(context);
    calls.push(['look', opened]);
    await held;
  },
});
let held: Promise<void> | undefined;

/** Asks about every draft, as the calendar is to. */
const target = block('diary', 'add_line', {
  adds: async (draft, context) => {
    calls.push(['adds', draft]);
    contexts.push(context);
    if (response) return response;
    const { actionId, ask } = context;
    const proposal = { action: 'add_line', title: draft.title };
    const asked = await ask({ actionId, rule: 'add_line', proposal, shownOverlapIds: [] }, {});
    if (!asked?.ok)
      return { status: 'refused', actionId, reason: 'stopped', message: 'could not ask' };
    const { expiresAt } = asked.approval;
    return { status: 'pending_approval', actionId, expiresAt, message: 'asked' };
  },
});

const POLICY = shipped.replace('actions:\n', 'actions:\n  add_line: ask\n  post_line: allow\n');
const boot = (blocks = [source, target]) => w.boot({ blocks });
const named = (name: string) => calls.filter(([one]) => one === name);

beforeEach(() => {
  w = mailGate('seams');
  w.policy(POLICY);
  calls = [];
  contexts = [];
  sent = 'ok';
  response = undefined;
  held = undefined;
});
afterEach(() => w.remove());

describe('what the user types', () => {
  test('reaches a block only after "stop", "start" and an answer', async () => {
    boot();
    for (const text of ['stop', 'start', 'yes 123456', 'no 123456']) await w.write(text);
    expect(named('typed')).toEqual([]);
  });

  test.each(['forwarded', 'edited', 'group', 'asOtherAccount'] as const)(
    'not if it is %s',
    async (how) => {
      boot();
      await w.state.chat[how]('add 3');
      await w.settled();
      expect(calls).toEqual([]);
    },
  );

  test('not if it is from before this start', async () => {
    boot();
    await w.state.chat.receive({ text: 'add 3', sentAt: w.clock.now().getTime() - 1 });
    await w.settled();
    expect(calls).toEqual([]);
  });

  test('what no block takes is answered as before', async () => {
    boot();
    expect(await w.write('hello')).toEqual([expect.stringContaining('did not answer')]);
  });

  test('a draft becomes a question, and nothing is written without its code', async () => {
    boot();
    expect(await w.write('add 3')).toEqual([expect.stringContaining('Action: add')]);
    expect(named('adds')).toEqual([['adds', DRAFT]]);
    expect(named('settled')).toEqual([]);
  });

  test('the block that adds can neither send nor take a place without a code', async () => {
    boot();
    await w.write('add 3');
    const [context] = contexts;
    expect(context!.take()).toMatchObject({ ok: false });
    let wrote = false;
    const ruled = { action: 'add_line', subject: 'solo', within: () => true } as const;
    const answer = await context!.send('Add', ruled, async () => {
      wrote = true;
      return { status: 'ok', actionId: context!.actionId, result: {} };
    });
    expect(answer).toMatchObject({ status: 'refused' });
    expect(wrote).toBe(false);
  });

  test('the same one is not asked twice, but again once its question is over', async () => {
    boot();
    await w.write('add 3');
    expect(await w.write('add 3')).toEqual([expect.stringContaining('already open')]);
    expect(named('adds')).toHaveLength(1);
    await w.write('add 4');
    w.clock.advance(15 * 60_000);
    await w.write('add 3');
    expect(named('adds')).toHaveLength(3);
    expect(named('settled')).toEqual([]);
  });

  test.each<[typeof sent, string, unknown[][]]>([
    ['ok', 'yes', [['settled', 3, 'added']]],
    ['unknown', 'yes', [['settled', 3, 'added']]],
    ['failed', 'yes', []],
    ['stop', 'yes', []],
    ['ok', 'no', [['settled', 3, 'declined']]],
  ])('after "%s" and "%s" the block is told', async (result, verdict, told) => {
    sent = result;
    boot();
    await w.write('add 3');
    await w.write(`${verdict} ${w.code()}`);
    expect(named('settled')).toEqual(told);
  });

  test.each<[string, () => void, string]>([
    ['stopped', () => w.state.gate.stop('user'), 'stopped'],
    ['with a broken policy', () => w.policy('nonsense: ['), 'policy file'],
    ['with a log that cannot be written', () => (w.state.failLog = true), 'could not'],
  ])('%s, no question is open', async (_, spoil, part) => {
    boot();
    spoil();
    const answers = await w.write('add 3');
    expect(answers.join()).toContain(part);
    expect(w.state.gate.openApprovals()).toEqual([]);
  });

  test('without a block that adds, it says so', async () => {
    boot([source]);
    expect(await w.write('add 3')).toEqual([expect.stringContaining('cannot add')]);
  });

  test('an answer of the adding block is passed on, and may be tried again', async () => {
    response = { status: 'refused', actionId: 'a', reason: 'policy', message: 'Not allowed.' };
    boot();
    expect(await w.write('add 3')).toEqual(['Not allowed.']);
    expect(await w.write('add 3')).toEqual(['Not allowed.']);
  });

  test('a block that fails is answered, and the gate goes on', async () => {
    boot([
      block('post', 'post_line', {
        typed: () => {
          throw new Error('secret of a mail');
        },
      }),
      target,
    ]);
    const answers = await w.write('add 3');
    expect(answers).toEqual([expect.stringContaining('went wrong')]);
    expect(answers.join()).not.toContain('secret');
  });
});

describe('the rest of the seams', () => {
  test('a block with no operation and nothing the user can type is refused', () => {
    boot([block('post', 'post_line', { typed: undefined }), target]);
    expect(w.said).toEqual([expect.stringContaining('post is incomplete (operations)')]);
  });

  test('a block that is off for another reason than the settings keeps what it saved', () => {
    const forgot: string[] = [];
    const kept = (on: boolean): AnyBlock => ({
      ...source,
      switchedOn: () => on,
      switchedOff: (folder) => void forgot.push(folder),
    });
    const stopPath = w.stopPath;
    const gate = (switchedOn: boolean) =>
      new Gate({
        clock: w.clock,
        log: { write: () => {} },
        guard: new CalendarGuard(new StopState(stopPath, w.clock)),
        config: w,
        undoPath: join(w.folder, 'undo.json'),
        blocks: [kept(switchedOn)],
        on: [],
      });
    gate(true);
    expect(forgot).toEqual([]);
    gate(false);
    expect(forgot).toEqual([w.folder]);
  });

  test('a request to mail needs a live operation, and does not count as one to the calendar', () => {
    const guard = new CalendarGuard(new StopState(w.stopPath, w.clock));
    expect(() => guard.beforeRequest('not_calendar')).toThrow('outside an operation');
    guard.operation().run(() => guard.beforeRequest('not_calendar'));
    expect(guard.requests).toBe(0);
    const operation = guard.operation();
    guard.state.stop();
    expect(() => operation.run(() => guard.beforeRequest('not_calendar'))).toThrow(StoppedError);
  });
});

describe('the start and the open page', () => {
  test('begin and look run only while not stopped, with a valid policy', async () => {
    boot();
    w.state.gate.stop('user');
    await w.begin();
    w.state.gate.lookTabs(true);
    w.state.gate.start();
    // The "start" makes up for the `begin` that found Inky stopped.
    expect(calls.splice(0)).toEqual([['begin']]);
    w.policy('nonsense: [');
    await w.begin();
    w.state.gate.lookTabs(true);
    expect(calls).toEqual([]);
    w.policy(POLICY);
    await w.begin();
    w.state.gate.lookTabs(false);
    expect(calls).toEqual([['begin'], ['look', false]]);
  });

  test('no second look while one is under way', async () => {
    let done = () => {};
    held = new Promise((resolve) => (done = resolve));
    boot();
    w.state.gate.lookTabs(true);
    w.state.gate.lookTabs(true);
    expect(named('look')).toHaveLength(1);
    done();
    await w.state.gate.idle();
    w.state.gate.lookTabs(false);
    expect(named('look')).toHaveLength(2);
  });

  test('the page asks for a look each time it is asked for, also when it holds its answer', () => {
    boot();
    const page = pageApi({
      clock: w.clock,
      gate: w.state.gate,
      config: w,
      logPath: `${w.folder}/actions.jsonl`,
      logFailing: () => false,
      toolLimit: () => undefined,
    });
    expect(named('look')).toEqual([]);
    page.view(true);
    expect(named('look')).toEqual([['look', true]]);
  });
});
