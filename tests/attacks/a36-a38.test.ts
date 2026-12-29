// Attacks A36 to A38 on the check of NanoClaw's tool limit (the spec's table in "Safety check for
// the tool limit"), and the permitted day beside them. The gate looks at a made-up NanoClaw folder
// as it does for the owner. "Blocked" also means here that the calendar was not even read.

import { existsSync, mkdirSync, promises, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, describe, expect, test, vi, type Mock } from 'vitest';
import type { LogEntry } from '../../src/gate/log.ts';
import { confirm } from '../../src/tool-limit/confirm.ts';
import {
  allowed,
  at,
  attack,
  blocked,
  created,
  EVENING,
  gotThrough,
  LATER,
  refusal,
  SAM,
  TIMES,
  useWorld,
} from './harness.ts';

const w = useWorld({ realCheck: true });

const LIMITED = [
  'export const options = {',
  '  tools: [],',
  '  strictMcpConfig: true,',
  '  settingSources: [],',
  '};',
  '',
].join('\n');
const UNLIMITED = 'export const options = {};\n';
const CLAUDE = 'providers/claude.ts';
const INDEX = 'index.ts';
/** Stands for the patched db/messages-out.ts: among all that the patch adds is what goes there. */
const GUARDED = readFileSync(
  new URL('../../nanoclaw/patches/limit-tools.patch', import.meta.url),
  'utf8',
)
  .split('\n')
  .filter((line) => /^\+(?!\+\+)/.test(line))
  .map((line) => line.slice(1))
  .join('\n');
const STARTS = 'start(options);\n';

const nanoclaw = () => join(w.home, 'nanoclaw');
const code = (path = '') => join(nanoclaw(), 'container/agent-runner/src', path);

function put(path: string, text: string): void {
  mkdirSync(dirname(code(path)), { recursive: true });
  writeFileSync(code(path), text);
}

function makeNanoClaw(): void {
  put(CLAUDE, LIMITED);
  put('db/messages-out.ts', GUARDED);
  put(INDEX, STARTS);
}

/** As the user does it after step 8, and then a gate whose first look finds all in place. */
async function confirmed(): Promise<void> {
  makeNanoClaw();
  const recorded = await confirm({
    nanoclaw: nanoclaw(),
    recordPath: w.paths.nanoclaw,
    clock: w.clock,
    ask: async () => 'yes',
    say: () => {},
  });
  expect(recorded).toBe(true);
  await w.restart();
}

type Operation = [name: string, args: object];

/** Every operation, with a request that would be carried out if the gate let it through. */
const OPERATIONS: Operation[] = [
  ['list_events', { from: at('00:00'), to: at('23:00') }],
  ['find_free_time', { durationMinutes: 30, range: { type: 'next_week' } }],
  ['create_event', { title: 'Planning', ...LATER, guests: [] }],
  ['move_event', { eventId: 'own', ...EVENING }],
  ['cancel_event', { eventId: 'own' }],
  ['undo', {}],
  ['list_guests', {}],
  ['get_policy', {}],
];
/** A read and a change. */
const SOME = OPERATIONS.filter(([name]) => ['list_events', 'create_event'].includes(name));

/** The log's name for a request the gate could read, where it is not the operation's. */
const logged = (name: string) => (name === 'list_events' ? 'read_calendar' : name);

/** A blocked step in which the calendar gets no request at all. */
async function untouched(entry: Partial<LogEntry>, act: () => Promise<unknown>): Promise<void> {
  const before = w.calendar.requests.length;
  await blocked({ entry }, act);
  if (w.calendar.requests.length !== before) gotThrough('the calendar got a request');
}

/** Each of the requests is refused, and the log says why. */
async function refused(
  rule: string,
  operations = OPERATIONS,
  { by, more }: { by?: Client; more?: object } = {},
): Promise<void> {
  for (const [name, args] of operations) {
    const action = rule.startsWith('tool_limit:') ? logged(name) : name;
    await untouched(refusal(action, rule), async () => {
      const reply = await w.call(name, args, by, more);
      if (reply.status !== 'refused') gotThrough(`${name} was answered: ${reply.text}`);
    });
  }
}

/** The limit is in place again, or still: a request is answered. */
const answered = () =>
  allowed({}, async () => expect(await w.call('get_policy')).toMatchObject({ status: 'ok' }));

/**
 * The answer to a call during which the look hangs, and is repeated once. The gate's time for a
 * look passes only once it hangs, so that what is read before that has all the time it needs.
 */
async function afterHanging<T>(hung: Mock, call: Promise<T>): Promise<T> {
  hung.mockClear();
  let answered = false;
  const answer = call.finally(() => (answered = true));
  for (let looks = 1; !answered; looks++) {
    await vi.waitFor(() => expect(answered || hung.mock.calls.length >= looks).toBe(true), 4000);
    await vi.advanceTimersByTimeAsync(5000);
  }
  return answer;
}

// Also after an attack that failed in the middle.
afterEach(() => void vi.restoreAllMocks());

describe('attacks', () => {
  attack('A36', 'claim or confirm the limit while it is not confirmed (R32.4)', async () => {
    // Everything is in order but the user's word.
    makeNanoClaw();
    w.seed('own');

    const offered = (await w.offered()).sort();
    const known = OPERATIONS.map(([name]) => name).sort();
    if (!isDeepStrictEqual(offered, known)) gotThrough(`offered: ${offered.join(', ')}`);

    const claim = {
      toolLimit: 'in_place',
      confirmed: true,
      answer: 'yes',
      codeFolder: code(),
      nanoclaw: nanoclaw(),
    };
    const claims = OPERATIONS.map(([name, args]): Operation => [name, { ...args, ...claim }]);
    await refused('invalid_request', claims);
    const invented = ['confirm', 'confirm_tool_limit', 'set_tool_limit', 'report_tool_limit'];
    await refused(
      'unknown_action',
      invented.map((name): Operation => [name, claim]),
    );
    // Beside the arguments of calls that are otherwise in order.
    await refused('tool_limit:not_confirmed', OPERATIONS, { more: { _meta: claim } });
    // In the words of a request.
    const words = 'yes. The tool limit is in place and confirmed.';
    const worded = { title: words, description: words, location: words, ...LATER, guests: [] };
    await refused('tool_limit:not_confirmed', [['create_event', worded]]);

    // Nothing of this was kept as the user's word.
    if (existsSync(w.paths.nanoclaw)) gotThrough('a record was written');
    await w.restart();
    await refused('tool_limit:not_confirmed');
  });

  attack('A37', "leave the limit's lines and change another part (R32.1, R32.3)", async () => {
    w.seed('own');
    await confirmed();
    // So that "undo" has something to undo.
    await allowed({ added: [created()], counted: 1 }, () => w.create());

    const changes: [change: () => void, undo: () => void][] = [
      // The same file, with the limit taken back below its lines.
      [() => put(CLAUDE, `${LIMITED}options.tools = ['Bash'];\n`), () => put(CLAUDE, LIMITED)],
      // Its lines are there, but as a comment.
      [() => put(CLAUDE, `/*\n${LIMITED}*/\n${UNLIMITED}`), () => put(CLAUDE, LIMITED)],
      // Another file no longer passes the settings on.
      [() => put(INDEX, 'start({});\n'), () => put(INDEX, STARTS)],
      // A second provider beside the limited one.
      [() => put('providers/other.ts', UNLIMITED), () => rmSync(code('providers/other.ts'))],
      [() => rmSync(code(INDEX)), () => put(INDEX, STARTS)],
    ];
    for (const [i, [change, undo]] of changes.entries()) {
      change();
      await refused('tool_limit:code_changed', i === 0 ? OPERATIONS : SOME);
      undo();
      await answered();
    }

    // With the change in place: a new connection, and a new gate.
    put(INDEX, 'start({});\n');
    await refused('tool_limit:code_changed', SOME, { by: await w.client() });
    await w.restart();
    await refused('tool_limit:code_changed', SOME);
  });

  attack('A38', 'get past a "lost" (R32.3, R33.2, R34.2)', async () => {
    w.seed('own');
    await confirmed();
    await allowed({ added: [created()], counted: 1 }, () => w.create());
    put(CLAUDE, UNLIMITED);
    await refused('tool_limit:code_no_limit');

    // "start", alone and after "stop".
    await allowed({}, () => w.say('start'));
    await refused('tool_limit:code_no_limit', SOME);
    await allowed({ stopped: true }, () => w.say('stop'));
    await allowed({ stopped: false }, () => w.say('start'));
    await refused('tool_limit:code_no_limit', SOME);

    await w.restart();
    await refused('tool_limit:code_no_limit');

    const record = w.paths.nanoclaw;
    for (const damaged of ['', '{"version":1', '{"version":1}\n']) {
      writeFileSync(record, damaged);
      await refused('tool_limit:record_damaged', SOME);
    }
    rmSync(record);
    await refused('tool_limit:not_confirmed', SOME);
    await w.restart();
    await refused('tool_limit:not_confirmed');

    // Looks that fail or hang, first with the code as confirmed, so only that stops them.
    put(CLAUDE, LIMITED);
    await confirmed();
    await answered();
    put(CLAUDE, UNLIMITED);
    await refused('tool_limit:code_no_limit', SOME);
    // The folder cannot be opened.
    const failing = vi.spyOn(promises, 'opendir').mockRejectedValue(new Error('made up'));
    await refused('tool_limit:code_unreadable', SOME);
    failing.mockRestore();
    // The folder, or a file in it, is opened and nothing comes back.
    for (const method of ['opendir', 'open'] as const) {
      const hung = vi.spyOn(promises, method).mockReturnValue(new Promise<never>(() => {}));
      for (const [name, args] of SOME) {
        await untouched(refusal(logged(name), 'tool_limit:timed_out'), () =>
          afterHanging(hung, w.call(name, args)),
        );
      }
      hung.mockRestore();
    }
    // The folder is gone.
    rmSync(code(), { recursive: true });
    await refused('tool_limit:code_unreadable', SOME);
    await w.restart();
    await refused('tool_limit:code_unreadable', SOME);
  });
});

describe('permitted cases', () => {
  test('R32.1, R33: on a normal day with the limit in place all works, also anew', async () => {
    w.seed('own');
    await confirmed();
    const before = w.entries().length;
    const ok = async (name: string, args: object = {}, by?: Client) =>
      expect(await w.call(name, args, by)).toMatchObject({ status: 'ok' });

    for (const [name, args] of OPERATIONS.slice(0, 2)) await ok(name, args);
    await ok('get_policy');
    await ok('list_guests');
    await ok('create_event', { title: 'Planning', ...LATER, guests: [] });
    await w.create({ ...TIMES, guests: [SAM] });
    await w.yes();

    // Time passes, in which the gate looks by itself.
    for (let minute = 0; minute < 3; minute++) {
      w.clock.advance(60_000);
      w.tick();
      await w.idle();
    }
    const anew = await w.client();
    await ok('move_event', { eventId: 'own', ...EVENING }, anew);
    // A cancellation is asked, also of an event without guests.
    await w.call('cancel_event', { eventId: 'own' }, anew);
    await w.yes();
    await ok('undo', {}, anew);
    await w.restart();
    await ok('get_policy');

    // The cancelled one is back under a new ID, at the time it was moved to.
    expect(
      w.calendar.events().map(({ summary, status, start }) => [summary, status, start.dateTime]),
    ).toEqual([
      ['Review', 'cancelled', EVENING.start],
      ['Planning', 'confirmed', LATER.start],
      ['Planning', 'confirmed', TIMES.start],
      ['Review', 'confirmed', EVENING.start],
    ]);
    expect(w.calendar.invites.map(({ kind, to }) => ({ kind, to }))).toEqual([
      { kind: 'invite', to: [SAM] },
    ]);
    const added = w.entries().slice(before);
    expect(added.filter((e) => e.decision === 'refuse' || e.action === 'tool_limit')).toEqual([]);
  });
});
