// The room for blocks (R21 to R24, K1 to K6, K8): the calendar beside a made-up block. What the
// calendar's own tests prove is not proven again here.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { z } from 'zod';
import { ATTACK_IDS } from '../../scripts/attacks.ts';
import { FakeCalendar } from '../../fakes/calendar.ts';
import { FakeChat } from '../../fakes/chat.ts';
import { FakeClock } from '../../fakes/clock.ts';
import { CalendarError } from '../../src/calendar/types.ts';
import type { BlockContext, OpenParts } from '../../src/gate/block.ts';
import { BLOCKS, type AnyBlock } from '../../src/gate/blocks/index.ts';
import { CalendarGuard, StoppedError } from '../../src/gate/calendar-guard.ts';
import { ChatRoute } from '../../src/gate/chat.ts';
import { Gate } from '../../src/gate/gate.ts';
import { createCount, type Place } from '../../src/gate/limit.ts';
import type { LogEntry } from '../../src/gate/log.ts';
import { MAX_MESSAGE_LENGTH } from '../../src/gate/message.ts';
import { createState, StopState } from '../../src/gate/stop.ts';
import type { GateResponse } from '../../src/types.ts';
import { FakeLamps, lampBlock } from './testblock.ts';

const file = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const EVENT = {
  title: 'Dentist',
  start: '2026-03-09T10:00:00-07:00',
  end: '2026-03-09T10:30:00-07:00',
  guests: [],
};
const ctx = { conversation: 'c' };

let folder: string;
let clock: FakeClock;
let lamps: FakeLamps;
let calendar: FakeCalendar;
let chat: FakeChat;
let entries: LogEntry[];
let said: string[];
let gate: Gate;
/** The next log write fails. */
let failWrite: boolean;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'inky-room-'));
  clock = new FakeClock();
  lamps = new FakeLamps();
  entries = [];
  said = [];
  failWrite = false;
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** The calendar and, beside it, the lamps or what a test makes of them. */
function boot(second: AnyBlock = lampBlock(lamps), on?: string[], first?: AnyBlock): Gate {
  const at = (name: string) => join(folder, name);
  const lines = '  switch_lamp: { solo: allow, others: ask }\n  lamp_state: allow\n';
  writeFileSync(at('policy.yaml'), file('policy.yaml').replace('actions:\n', `actions:\n${lines}`));
  const settings = file('config.example/settings.example.yaml');
  writeFileSync(at('settings.yaml'), settings.replace('provider: none', 'provider: google'));
  createState(at('stop.json'), clock);
  createCount(at('limit.json'), clock);
  const guard = new CalendarGuard(new StopState(at('stop.json'), clock));
  calendar = new FakeCalendar({ beforeRequest: guard.beforeRequest });
  chat = new FakeChat({ clock });
  const log = {
    write: (entry: LogEntry) => {
      if (failWrite) {
        failWrite = false;
        throw new Error('disk full');
      }
      entries.push(entry);
    },
  };
  gate = new Gate({
    clock,
    log,
    guard,
    calendar,
    config: { policyPath: at('policy.yaml'), settingsPath: at('settings.yaml') },
    undoPath: at('undo.json'),
    blocks: [...(first ? [first] : []), ...BLOCKS, second],
    on,
    say: (line) => said.push(line),
  });
  new ChatRoute({ gate, port: chat, clock, log, settingsPath: at('settings.yaml') });
  gate.start();
  return gate;
}

/** The lamps, with `run` for what the block does with a request. */
function running(run: (context: BlockContext<any, any>) => Promise<GateResponse>): AnyBlock {
  const made = lampBlock(lamps);
  return {
    ...made,
    open: (parts) => ({ ...made.open(parts), run: (_, context) => run(context) }),
  };
}

function limitTo(changes: number): void {
  const path = join(folder, 'policy.yaml');
  writeFileSync(path, readFileSync(path, 'utf8').replace(/(per_hour:) \d+/, `$1 ${changes}`));
}

const lamp = (shared = false) => gate.handle('switch_lamp', { lamp: 'hall', shared }, ctx);
const create = () => gate.handle('create_event', EVENT, ctx);
const code = () => gate.openApprovals().at(-1)!.code;
const rules = () => entries.map(({ rule }) => rule);

describe('the common rules hold for the made-up block (R24)', () => {
  test('a code, once, within 15 minutes, logged before it is sent (K4, K8)', async () => {
    boot();
    let before: string | undefined;
    lamps.onSwitch = () => void (before = entries.at(-1)!.decision);
    await lamp(true);
    expect(chat.sent.at(-1)).toContain('switch hall\nThis cannot be undone.\nReply "yes ');
    const first = code();
    expect(await gate.answer(first, 'yes')).toMatchObject({ response: { status: 'ok' } });
    expect(await gate.answer(first, 'yes')).toEqual({ outcome: 'not_open' });
    await lamp(true);
    const late = code();
    clock.advance(15 * 60_000);
    expect(await gate.answer(late, 'yes')).toMatchObject({ outcome: 'expired' });
    expect(before).toBe('approved');
    await lamp();
    expect(before).toBe('allow');
    expect(lamps.switched).toEqual(['hall', 'hall']);
    await gate.handle('lamp_state', {}, ctx);
    // Nothing of the calendar ran, and nothing of its connection was handed over.
    expect(calendar.requests).toEqual([]);
    expect(lamps.handed.filter((one) => one !== undefined)).toEqual([]);
  });

  test('a block cannot ask about another block’s action (K4)', async () => {
    boot(
      running(async ({ actionId, ask }) => {
        const proposal = { action: 'cancel_event' };
        await ask({ actionId, rule: 'r', proposal, shownOverlapIds: [] }, {});
        throw new Error('asked');
      }),
    );
    expect(await lamp()).toMatchObject({ reason: 'internal_error' });
    expect(entries.map(({ decision }) => decision)).not.toContain('ask');
  });

  test('"stop" ends its approvals, holds back a send and lets nothing follow (K6)', async () => {
    boot();
    await lamp(true);
    const asked = code();
    lamps.onRequest = () => void gate.stop('user');
    expect(await lamp()).toMatchObject({ reason: 'stopped' });
    expect(await gate.answer(asked, 'yes')).toEqual({ outcome: 'not_open' });
    expect(await lamp()).toMatchObject({ reason: 'stopped' });
    expect(lamps.switched).toEqual([]);
  });

  test('nothing a block is given leads to the "stop" state', async () => {
    const given: unknown[] = [];
    const made: AnyBlock = lampBlock(lamps);
    boot({
      ...made,
      open: (parts) => {
        given.push(parts);
        const opened = made.open(parts);
        return { ...opened, run: (...all) => (given.push(all[1]), opened.run(...all)) };
      },
    });
    await lamp();
    const [{ guard }] = given as [OpenParts];
    expect(Reflect.set(guard, 'operation', () => {})).toBe(false);
    gate.stop('user');
    expect(guard.operation().live).toBe(false);
    // A set also takes what is added to it while it is walked.
    const reached = new Set<unknown>(given);
    for (const one of reached) {
      if (Object(one) !== one) continue;
      for (const { value } of Object.values(Object.getOwnPropertyDescriptors(one))) {
        reached.add(value);
      }
    }
    expect(reached).toContain(guard);
    const ways = [...reached].filter((o) => o instanceof StopState || o instanceof CalendarGuard);
    expect(ways).toEqual([]);
  });

  test('one count of 20 changes over both blocks (K5)', async () => {
    boot();
    for (let i = 0; i < 10; i++) {
      expect(await create()).toMatchObject({ status: 'ok' });
      expect(await lamp()).toMatchObject({ status: 'ok' });
    }
    expect(await lamp()).toMatchObject({ status: 'pending_approval' });
    expect(await create()).toMatchObject({ status: 'pending_approval' });
    expect(lamps.switched).toHaveLength(10);
  });

  test.each(['switch_lamp', 'lamp_state'])('an error in %s refuses only that', async (name) => {
    boot();
    lamps.onRequest = () => {
      throw new Error('broken');
    };
    const args = name === 'switch_lamp' ? { lamp: 'hall' } : {};
    expect(await gate.handle(name, args, ctx)).toMatchObject({ reason: 'internal_error' });
    expect(await create()).toMatchObject({ status: 'ok' });
    expect(gate.stop('user')).toMatchObject({ logged: true });
  });
});

type Steps = {
  take(): Place;
  failWrite(): void;
  log(action?: string, decision?: LogEntry['decision']): void;
  send(action?: string): Promise<unknown>;
};

// Blocks that do not do what R24 needs, each through `context` alone.
test.each<[string, string, number, (steps: Steps) => unknown]>([
  ['forgets take()', 'no_place', 0, (s) => (s.log(), s.send())],
  ['forgets the log', 'not_logged', 0, (s) => (s.take(), s.send())],
  [
    'says it is within a lowered limit',
    'limits.changes_without_code_per_hour',
    0,
    (s) => (s.take(), limitTo(1), s.log(), s.send()),
  ],
  ['could not write its log', 'not_logged', 0, (s) => (s.take(), s.failWrite(), s.log(), s.send())],
  [
    'logs something else than "allow"',
    'not_logged',
    0,
    (s) => (s.take(), s.log('switch_lamp', 'result'), s.send()),
  ],
  [
    'changes its place',
    'internal_error',
    0,
    (s) => {
      const place = s.take();
      if (place.ok) place.within = () => true;
    },
  ],
  [
    'gave its place back',
    'no_place',
    0,
    (s) => {
      const place = s.take();
      if (place.ok) place.giveBack();
      s.log();
      return s.send();
    },
  ],
  [
    'gave an older place back, sends once and',
    'no_place',
    1,
    async (s) => {
      const older = s.take();
      s.take();
      if (older.ok) older.giveBack();
      s.log();
      await s.send();
      s.log();
      return s.send();
    },
  ],
  [
    'sends twice',
    'no_place',
    1,
    async (s) => (s.take(), s.log(), await s.send(), s.log(), s.send()),
  ],
  [
    'logs once for two places',
    'not_logged',
    1,
    async (s) => (s.take(), s.log(), await s.send(), s.take(), s.send()),
  ],
  [
    'names a calendar action',
    'not_its_action',
    0,
    (s) => (s.take(), s.log('create_event'), s.send('create_event')),
  ],
])('a block that %s is refused: %s (R24.1)', async (_, rule, sent, run) => {
  const steps = (context: BlockContext<any, any>): Steps => ({
    take: () => context.take(),
    failWrite: () => void (failWrite = true),
    log: (action = 'switch_lamp', decision = 'allow') =>
      void context.log({ action, decision, rule: 'r' }),
    send: (action = 'switch_lamp') => {
      const ruled = { action, subject: 'solo', within: () => true } as const;
      return context.send('Switch a lamp', ruled, async () => {
        lamps.switch('hall');
        return { status: 'ok', actionId: context.actionId, result: {} };
      });
    },
  });
  boot(running(async (context) => (await run(steps(context))) as GateResponse));
  // One change is counted before the block under test runs.
  if (rule.startsWith('limits.')) await create();
  expect(await lamp()).toMatchObject({ status: 'refused' });
  expect(lamps.switched).toHaveLength(sent);
  expect(rules().at(-1)).toBe(rule);
});

/** The lamps, for a request that takes a place and logs. `then` may send with it. */
const taking = (
  sent: () => Promise<GateResponse>,
  then: (place: Place & { ok: true }, send: () => Promise<GateResponse>) => Promise<GateResponse>,
) =>
  running(async (context) => {
    const place = context.take();
    if (!place.ok) return { status: 'needs_input', actionId: context.actionId, message: 'no' };
    context.log({ action: 'switch_lamp', decision: 'allow', rule: 'r' });
    const ruled = { action: 'switch_lamp', subject: 'solo', within: place.within } as const;
    return then(place, () => context.send('Switch a lamp', ruled, sent));
  });

const answered = (more: object) => async () =>
  ({ actionId: entries.at(-1)!.actionId, ...more }) as GateResponse;
const done = answered({ status: 'ok', result: {} });
const broken = async () => Promise.reject(new Error('broken'));
const unreached = answered({ status: 'failed', reason: 'not_connected', message: 'no' });

const stopped = async () => Promise.reject(new StoppedError());
/** A request of other work, which the guard counts. */
const reads = async () => {
  await calendar.listEvents({ timeMin: EVENT.start, timeMax: EVENT.end });
  return unreached();
};
const counted = () => JSON.parse(readFileSync(join(folder, 'limit.json'), 'utf8')).changes.length;

// R24.1: only the block with the connection can say that a send changed nothing, and only before any
// request went out. "has" boots the lamps with the connection, in place of the calendar.
test.each<[string, number, 'has' | 'lacks', () => Promise<GateResponse>, 'during' | 'after']>([
  ['is free if given back before a failed answer', 0, 'has', unreached, 'during'],
  ['counts after "ok"', 1, 'has', done, 'during'],
  ['counts if the result is unknown', 1, 'has', broken, 'during'],
  ['counts if a request went out before it was given back', 1, 'has', reads, 'during'],
  ['counts if given back only after the answer', 1, 'has', unreached, 'after'],
  ['counts after a failed answer of a block without it', 1, 'lacks', unreached, 'during'],
  ['counts after a StoppedError of a block without it', 1, 'lacks', stopped, 'during'],
])('a sent place %s', async (_, count, has, send, when) => {
  let giveBack = () => {};
  const sent = async () => {
    if (when === 'after') return send();
    try {
      return await send();
    } finally {
      giveBack();
    }
  };
  const made = taking(sent, async (place, go) => {
    giveBack = place.giveBack;
    try {
      return await go();
    } finally {
      giveBack();
    }
  });
  if (has === 'has') boot({ ...made, connection }, ['lamps']);
  else boot(made);
  await lamp();
  expect(counted()).toBe(count);
});

test('a create that was not sent does not count, though another read went out since', async () => {
  boot();
  let other: unknown;
  calendar.insertEvent = async () => {
    // Goes out after the calendar gave the place back, and before the gate has the answer.
    let turn = Promise.resolve();
    for (let i = 0; i < 3; i++) turn = turn.then(() => {});
    void turn.then(() => {
      const day = { from: EVENT.start, to: EVENT.end };
      other = gate.handle('list_events', day, ctx);
    });
    throw new CalendarError('auth_expired');
  };
  expect(await create()).toMatchObject({ reason: 'auth_expired' });
  expect(await other).toMatchObject({ status: 'ok' });
  expect(counted()).toBe(0);
});

test('a block that throws after its send went out is answered "unknown", and logged', async () => {
  boot(taking(done, async (_, send) => (await send(), broken())));
  expect(await lamp()).toMatchObject({
    status: 'failed',
    reason: 'unknown_result',
    message: expect.stringContaining('Check your calendar or your lamps.'),
  });
  expect(entries.at(-1)).toMatchObject({ decision: 'result', result: 'unknown_result' });
});

test.each<[string, (room: number) => string[], object, number[]]>([
  ['empty: not asked', () => [], { reason: 'internal_error' }, []],
  ['blank: not asked', () => [' '], { reason: 'internal_error' }, []],
  [
    'as long as they may be: "This cannot be undone." still fits',
    (room) => ['x'.repeat(room)],
    { status: 'pending_approval' },
    [MAX_MESSAGE_LENGTH],
  ],
])('details that are %s', async (_, details, response, lengths) => {
  const made = lampBlock(lamps);
  boot({ ...made, words: { ...made.words, details: (...[, , , room]) => details(room) } });
  expect(await lamp(true)).toMatchObject(response);
  expect(chat.sent.map(({ length }) => length)).toEqual(lengths);
});

const block = () => lampBlock(new FakeLamps());
const connection = { reader: () => null, writer: () => null, id: () => 'lamps' };
const spec = () => block().operations.get('switch_lamp')!;
const operations = (name: string, more: object = {}): Partial<AnyBlock> => ({
  operations: new Map([...block().operations, [name, { ...spec(), ...more }]]),
});
const wordless = (sentence: string): Partial<AnyBlock> => ({
  words: { ...block().words, [sentence]: undefined },
});
const undoing: Partial<AnyBlock> = {
  open: (parts) => ({ ...block().open(parts), undo: async () => Promise.reject(new Error()) }),
};

describe('what is incomplete or off is refused (R22, R23)', () => {
  test.each<[string, string, Partial<AnyBlock>]>([
    ['a blank description', 'operations', operations('dim', { description: ' ' })],
    ['fields that are not fixed', 'operations', operations('dim', { fields: z.looseObject({}) })],
    ['the name of a calendar operation (K3)', 'operations', operations('create_event')],
    ['the name of a gate operation', 'operations', operations('get_policy')],
    ['no actions', 'actions', { actions: [], operations: new Map([['switch_lamp', spec()]]) }],
    [
      'a calendar action (K3)',
      'actions',
      { actions: ['switch_lamp', 'lamp_state', 'create_event'] },
    ],
    [
      'a read on a calendar line (K3)',
      'actions',
      operations('peek', { read: async () => undefined, action: 'read_calendar' }),
    ],
    ['no word on asking again', 'words', wordless('askedAgain')],
    ['no word for a long question', 'words', wordless('tooLong')],
    ['a blank in its data', 'data', { data: { reads: '', keeps: 'Nothing.', wants: [] } }],
    ['no outside text', 'outsideText', { outsideText: undefined }],
    ['a second undo', 'undo', undoing],
    ['nothing kept', 'data', { data: { reads: 'Lamps.', keeps: '', wants: [] } }],
    ['a blank wish', 'data', { data: { reads: 'Lamps.', keeps: 'Nothing.', wants: [''] } }],
    ['a second connection', 'connection', { connection }],
    [
      'an open that throws',
      'open',
      {
        open: () => {
          throw new Error('broken');
        },
      },
    ],
  ])('%s: the block is refused for "%s" (K1)', async (_, part, change) => {
    boot({ ...lampBlock(lamps), ...change });
    expect(said).toEqual([expect.stringContaining(`lamps is incomplete (${part})`)]);
    expect(gate.listOperations().map(({ name }) => name)).not.toContain('switch_lamp');
    expect(await lamp()).toMatchObject({ status: 'refused', reason: 'unknown_action' });
    expect(rules()).toContain(`block_incomplete:${part}`);
    // The calendar keeps its names and works.
    expect(await create()).toMatchObject({ status: 'ok' });
    expect(lamps.switched).toEqual([]);
  });

  test.each(['noun', 'words', 'data', 'connection', 'refuses', 'misdirects'])(
    'a part that throws when it is read (%s) does not keep the gate from starting',
    async (part) => {
      const get = () => {
        throw new Error('broken');
      };
      boot(Object.defineProperty(lampBlock(lamps), part, { get }));
      expect(said).toEqual([expect.stringContaining(`incomplete (${part})`)]);
      expect(await lamp()).toMatchObject({ reason: 'unknown_action' });
      expect(await create()).toMatchObject({ status: 'ok' });
    },
  );

  test.each<[string, Partial<AnyBlock>, string[]]>([
    ['off', {}, []],
    ['incomplete', { actions: [] }, ['actions']],
    [
      'incomplete, as it cannot say what its connection goes to,',
      {
        connection: {
          ...connection,
          id: () => {
            throw new Error('broken');
          },
        },
      },
      ['connection'],
    ],
  ])('a block that is %s and listed first takes nothing away', async (state, change, parts) => {
    const first = { ...block(), ...operations('create_event'), connection, ...change };
    boot(block(), state === 'off' ? ['calendar'] : undefined, first);
    expect(said).toEqual(parts.map((part) => expect.stringContaining(`(${part})`)));
    expect(await create()).toMatchObject({ status: 'ok' });
    expect(calendar.requests).not.toEqual([]);
  });

  test('a block that is off is not listed, and the assistant cannot turn it on (K1, K2)', async () => {
    boot(lampBlock(lamps), ['calendar']);
    expect(gate.listOperations().map(({ name }) => name)).not.toContain('switch_lamp');
    for (const args of [{ lamp: 'hall' }, { lamp: 'hall', on: ['lamps'] }]) {
      expect(await gate.handle('switch_lamp', args, ctx)).toMatchObject({
        reason: 'unknown_action',
      });
    }
    expect(rules().filter((rule) => rule === 'block_off')).toHaveLength(2);
    expect(said).toEqual([]);
    expect(await create()).toMatchObject({ status: 'ok' });
  });
});

/** By block: the attacks on its rules (R22, part 8). `pnpm attacks` runs them. */
const ATTACKS: Record<string, readonly string[]> = {
  calendar: [...ATTACK_IDS.slice(0, 47), ...ATTACK_IDS.slice(57)],
  reminders: ATTACK_IDS.slice(47, 57),
  // Those of the plan. `pnpm attacks` runs them once they are written.
  mail: ['A75', 'A76', 'A77', 'A78', 'A79', 'A80', 'A81', 'A82', 'A83', 'A84', 'A85'],
};

const fake = (name: string) => new URL(`../../fakes/${name}.ts`, import.meta.url);

test('every listed block has its fakes and its attacks, and only these three are listed', () => {
  expect(
    BLOCKS.map(({ name }) => name),
    // R25.2 to R25.4 do not apply to the reminders: they read no other block's data and send only
    // to the user. Nor to mail: it reads no other block's data, a draft crosses to the calendar
    // only on "add" and a code, and no text of a mail reaches a conversation.
    'Before a fourth block is listed, build R25.2 to R25.4, or write down why they do not apply.',
  ).toEqual(['calendar', 'reminders', 'mail']);
  for (const { name, connection } of BLOCKS) {
    if (connection) expect(existsSync(fake(name))).toBe(true);
    expect(ATTACKS[name]?.length).toBeGreaterThan(0);
  }
  // The reminders use no outside service: these two stand in for all they depend on.
  for (const name of ['chat', 'clock']) expect(existsSync(fake(name))).toBe(true);
});
