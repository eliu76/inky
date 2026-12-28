import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import type { Proposal } from '../src/gate/approvals.ts';
import { CalendarGuard, StoppedError } from '../src/gate/calendar-guard.ts';
import { ChatRoute, CLOCK_DOUBT_MS } from '../src/gate/chat.ts';
import { Gate, type AskRequest, type Executor, type Prepared } from '../src/gate/gate.ts';
import { ActionLog, RuntimeLocationError, type LogEntry } from '../src/gate/log.ts';
import { loadSettings } from '../src/gate/settings.ts';
import { createState, StopState } from '../src/gate/stop.ts';
import type { GateResponse } from '../src/types.ts';

// Lets a test make single file operations fail. Running as root, permissions cannot.
const broken = vi.hoisted(() => new Set<string>());
// Lets a test make opening the files with these names fail with an error of the system.
const unopenable = vi.hoisted(() => new Map<string, string>());
// Lets a test change the folder while a file is being put in place.
const during = vi.hoisted(() => ({ rename: undefined as (() => void) | undefined }));
/** Each sync and rename, in order, by the path of the file. */
const steps = vi.hoisted(() => [] as string[]);
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const failing = <F extends (...args: never[]) => unknown>(name: string, real: F) =>
    ((...args: Parameters<F>) => {
      if (broken.has(name)) throw new Error(`injected: ${name}`);
      return real(...args);
    }) as F;
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const code = unopenable.get(String(args[0]).split('/').at(-1)!);
      if (code) throw Object.assign(new Error(`injected: ${code}`), { code });
      return fs.openSync(...args);
    },
    fsyncSync: (fd: number) => {
      steps.push(`sync ${fs.readlinkSync(`/proc/self/fd/${fd}`)}`);
      fs.fsyncSync(fd);
    },
    renameSync: failing('rename', (from: string, to: string) => {
      steps.push(`rename ${from}`);
      fs.renameSync(from, to);
      // Only for the file that holds the state, so that a test can move folders in the hook.
      if (to.endsWith('stop.json')) during.rename?.();
    }),
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      const isId = /^[0-9a-f-]{36}\n$/.test(String(args[1]));
      if (isId && broken.has('write id')) throw new Error('injected: write id');
      const isState = String(args[1]).startsWith('{"stopped"');
      if (isState && broken.has('write state')) throw new Error('injected: write state');
      return fs.writeFileSync(...args);
    },
    unlinkSync: failing('unlink', fs.unlinkSync),
    ftruncateSync: failing('truncate', fs.ftruncateSync),
  };
});

const example = readFileSync(
  new URL('../config.example/settings.example.yaml', import.meta.url),
  'utf8',
);
const RUNNING = '{"stopped":false,"since":"2026-03-02T18:00:00.000Z"}\n';
const ID = '11111111-1111-4111-8111-111111111111\n';
const OTHER_ID = '22222222-2222-4222-8222-222222222222\n';
const RANGE = { timeMin: '2026-03-09T00:00:00Z', timeMax: '2026-03-10T00:00:00Z' };
const STARTED = 'Started. Inky can act again. Earlier approvals stay cancelled.';
const STOPPED =
  'Stopped. Inky will not read or change anything until you send "start" here. Open approvals are cancelled.';
const NONE_SENT = 'No change to your calendar was being sent.';
const UNSENT = '"stop" ended this before it was sent. Nothing was changed.';
const BEFORE = 'That "start" was sent before the last "stop". Send it again.';
const DOUBT =
  'Not started: that "start" may have been sent before the last "stop". Send "start" again.';
const RESTARTED =
  'Not started: Inky was restarted while stopped, so it cannot tell whether that "start" is an old message. Send "start" again.';

let folder: string;
let stopPath: string;
let settingsPath: string;
let clock: FakeClock;
let chat: FakeChat;
let logFails: (entry: LogEntry) => boolean;
let log: { write(entry: LogEntry): void };
let state: StopState;
let guard: CalendarGuard;
let calendar: FakeCalendar;
let gate: Gate;
let route: ChatRoute;
let execute: Executor;

function held<T = void>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (release = resolve));
  return { promise, release };
}

/** As after a restart: everything but the files is new. */
function boot(): void {
  chat = new FakeChat({ clock });
  state = new StopState(stopPath, clock);
  guard = new CalendarGuard(state);
  calendar.beforeRequest = guard.beforeRequest;
  gate = new Gate({ clock, log, guard, execute: (approved, reads) => execute(approved, reads) });
  route = new ChatRoute({ gate, port: chat, clock, log, settingsPath });
}

const insert = (actionId: string) => async (): Promise<GateResponse> => {
  await calendar.insertEvent(
    {
      // At least five characters, whichever number the action has.
      id: `event${actionId.replace('-', '')}`,
      summary: 'Planning',
      description: '',
      location: '',
      transparency: 'opaque',
      start: { dateTime: '2026-03-09T10:00:00-07:00' },
      end: { dateTime: '2026-03-09T10:30:00-07:00' },
    },
    { sendUpdates: 'none' },
  );
  return { status: 'ok', actionId, result: {} };
};

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'inky-stop-')));
  stopPath = join(folder, 'stop.json');
  settingsPath = join(folder, 'settings.yaml');
  writeFileSync(settingsPath, example);
  writeFileSync(stopPath, RUNNING);
  writeFileSync(join(folder, 'id'), ID);
  clock = new FakeClock();
  const real = new ActionLog(join(folder, 'actions.jsonl'), clock);
  logFails = () => false;
  log = {
    write(entry) {
      if (logFails(entry)) throw new Error('disk full');
      real.write(entry);
    },
  };
  calendar = new FakeCalendar();
  execute = async ({ actionId }) => {
    await calendar.listEvents(RANGE);
    return { kind: 'send', send: insert(actionId) };
  };
  broken.clear();
  unopenable.clear();
  during.rename = undefined;
  steps.length = 0;
  boot();
});

afterEach(() => rmSync(folder, { recursive: true, force: true }));

const entries = (): LogEntry[] =>
  readFileSync(join(folder, 'actions.jsonl'), 'utf8')
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line));
const logged = () => entries().map((e) => `${e.action}:${e.decision}:${e.rule}`);
const sentMethods = () => calendar.requests.map((r) => r.method);

async function say(text: string): Promise<void> {
  await chat.asUser(text);
  await route.idle();
}

let count = 0;
const request = (): AskRequest => ({
  actionId: `act-${++count}`,
  rule: 'create_event.others',
  proposal: {
    action: 'create_event',
    calendarId: 'primary',
    eventId: 'abcdefghij0123456789abcdef',
    title: 'Secret words',
    description: '',
    location: '',
    guests: [{ email: 'sam@example.com', flagged: false }],
    start: '2026-03-09T10:00:00-07:00',
    end: '2026-03-09T10:30:00-07:00',
    timeZone: 'America/Los_Angeles',
    transparency: 'opaque',
    sendUpdates: 'all',
  } satisfies Proposal,
});
const SUMMARY = 'Create an event, Monday 2026-03-09 10:00 (UTC-07:00)';

/** As the user does after a restart that came up stopped: "start", and then once more. */
async function startTwice(): Promise<void> {
  await say('start');
  expect(chat.sent.at(-1)).toBe(RESTARTED);
  clock.advance(1_000);
  await say('start');
}

async function ask(): Promise<string> {
  const result = await route.ask(request(), { overlaps: [] });
  if (!result.ok) throw new Error(result.reason);
  return result.approval.code;
}

const read = () => {
  const operation = guard.operation();
  return operation.run(() => calendar.listEvents(RANGE));
};

describe('a gate cannot be built without "stop"', () => {
  test('leaving the guard out fails typecheck, and throws', () => {
    const parts = { clock, log, execute };
    // @ts-expect-error `guard` is required.
    expect(() => new Gate(parts)).toThrow('a gate needs a calendar guard');
  });

  test.each([undefined, null, {}])('nor is %o a guard', (other) => {
    const parts = { clock, log, execute, guard: other as unknown as CalendarGuard };
    expect(() => new Gate(parts)).toThrow('a gate needs a calendar guard');
  });
});

describe('what stops (R5.1, R5.2)', () => {
  test.each(['stop', 'STOP', '  Stop!! \n', '"stop."', '/stop', '¿stop?'])(
    '"%s" ends all calendar requests',
    async (text) => {
      await say(text);
      await expect(read()).rejects.toThrow(StoppedError);
      expect(calendar.requests).toEqual([]);
      expect(chat.sent).toEqual([`${STOPPED}\n${NONE_SENT}`]);
    },
  );

  test('every method of the connection is refused', async () => {
    gate.stop('user');
    const time = { start: RANGE.timeMin, end: RANGE.timeMax, timeZone: 'UTC' };
    const options = { ifMatch: '"1"', sendUpdates: 'none' } as const;
    const calls: (() => Promise<unknown>)[] = [
      () => calendar.listEvents(RANGE),
      () => calendar.getEvent('abc'),
      () => insert('act-9')(),
      () => calendar.patchEventTime('abc', time, options),
      () => calendar.deleteEvent('abc', options),
    ];
    for (const call of calls) {
      await expect(guard.operation().run(call)).rejects.toThrow(StoppedError);
    }
    expect(calendar.requests).toEqual([]);
  });

  test('a request outside an operation is refused, stopped or not', async () => {
    await expect(calendar.listEvents(RANGE)).rejects.toThrow('outside an operation');
    expect(calendar.requests).toEqual([]);
  });

  test('a running gate reads', async () => {
    await read();
    expect(sentMethods()).toEqual(['listEvents']);
  });

  test('it acts before anything can run', () => {
    void chat.asUser('stop');
    expect(state.stopped).toBe(true);
    expect(JSON.parse(readFileSync(stopPath, 'utf8')).stopped).toBe(true);
  });

  test('twice in a row', async () => {
    void chat.asUser('stop');
    void chat.asUser('stop');
    await route.idle();
    expect(chat.sent).toEqual([`${STOPPED}\n${NONE_SENT}`, `${STOPPED}\n${NONE_SENT}`]);
    expect(logged()).toEqual(['stop:stop:user', 'stop:stop:user']);
    expect(state.stopped).toBe(true);
    await say('start');
    expect(state.stopped).toBe(false);
  });

  test('while stopped nothing can be asked', async () => {
    await say('stop');
    expect(await route.ask(request(), { overlaps: [] })).toEqual({ ok: false, reason: 'stopped' });
    expect(chat.sent).toHaveLength(1);
    expect(logged().at(-1)).toBe('create_event:refuse:stopped');
  });
});

describe('the relay from the assistant chat (R4.1, R5.1)', () => {
  test('it stops, says so in the gate chat, and is logged as the relay', async () => {
    route.stopFromRelay();
    expect(state.stopped).toBe(true);
    await route.idle();
    expect(chat.sent).toEqual([`${STOPPED}\n${NONE_SENT}`]);
    expect(logged()).toEqual(['stop:stop:relay']);
  });

  test('it takes nothing and returns nothing, so it cannot start or approve', async () => {
    const code = await ask();
    expect(route.stopFromRelay).toHaveLength(0);
    (route.stopFromRelay as (text: string) => void).call(route, `yes ${code}`);
    (route.stopFromRelay as (text: string) => void).call(route, 'start');
    await route.idle();
    expect(state.stopped).toBe(true);
    expect(calendar.requests).toEqual([]);
  });

  test('it needs no settings', async () => {
    rmSync(settingsPath);
    boot();
    route.stopFromRelay();
    await route.idle();
    expect(state.stopped).toBe(true);
  });

  test('a "start" sent before it does not undo it', async () => {
    clock.advance(10_000);
    const sentAt = clock.now().getTime();
    clock.advance(5_000);
    route.stopFromRelay();
    await chat.receive({ text: 'start', sentAt });
    await route.idle();
    expect(state.stopped).toBe(true);
    expect(chat.sent.at(-1)).toBe(DOUBT);
    await say('start');
    expect(state.stopped).toBe(false);
  });

  test('nor does one sent before a "stop" in the gate chat', async () => {
    clock.advance(10_000);
    const now = clock.now().getTime();
    await chat.receive({ text: 'stop', sentAt: now });
    await chat.receive({ text: 'start', sentAt: now - 1_000 });
    await route.idle();
    expect(state.stopped).toBe(true);
    await chat.receive({ text: 'start', sentAt: now });
    await route.idle();
    expect(state.stopped).toBe(false);
  });
});

describe('approvals (R5.3)', () => {
  test.each(['yes', 'no'])('a "%s" after "stop" does nothing, also after "start"', async (word) => {
    const codes = [await ask(), await ask()];
    await say('stop');
    for (const code of codes) await say(`${word} ${code}`);
    expect(chat.sent.at(-1)).toContain('Inky is stopped. Send "start" to turn it on.');
    await say('start');
    expect(chat.sent.at(-1)).toBe(STARTED);
    for (const code of codes) await say(`yes ${code}`);
    expect(chat.sent.at(-1)).toContain('There is no open question.');
    expect(calendar.requests).toEqual([]);
    expect(logged().filter((line) => line.endsWith('refuse:stopped'))).toHaveLength(2);
  });

  test('a "stop" while the question is being delivered ends it', async () => {
    const sending = held();
    const deliver = chat.send.bind(chat);
    chat.send = async (text) => {
      chat.send = deliver;
      await deliver(text);
      await sending.promise;
    };
    const asking = route.ask(request(), { overlaps: [] });
    const code = /"yes (\d{6})"/.exec(chat.sent[0]!)![1]!;
    await say('stop');
    await say('start');
    await say('stop');
    sending.release();
    expect(await asking).toEqual({ ok: false, reason: 'approval_ended' });
    expect(chat.sent.at(-1)).toBe(
      'Inky is stopped, so the question just sent can no longer be answered.',
    );
    await say('start');
    await say(`yes ${code}`);
    expect(calendar.requests).toEqual([]);
  });

  test('a stop state that turns unreadable ends open approvals for good', async () => {
    const code = await ask();
    writeFileSync(stopPath, 'x');
    await say(`yes ${code}`);
    expect(calendar.requests).toEqual([]);
    expect(gate.openApprovals()).toEqual([]);
  });

  test('"start" ends what was open while the state could not be read', async () => {
    const code = await ask();
    rmSync(stopPath);
    await say('start');
    await say(`yes ${code}`);
    expect(calendar.requests).toEqual([]);
  });
});

describe('an operation that began before "stop" (R5.4)', () => {
  test('sends no second page, even after "start"', async () => {
    const operation = guard.operation();
    const reply = calendar.holdReply('listEvents');
    const first = operation.run(async () => {
      await calendar.listEvents(RANGE);
      return calendar.listEvents(RANGE);
    });
    await reply.received;
    await say('stop');
    await say('start');
    reply.release();
    await expect(first).rejects.toThrow(StoppedError);
    expect(sentMethods()).toEqual(['listEvents']);
    expect(() => operation.assertLive()).toThrow(StoppedError);
    await read();
  });

  test('one begun while stopped stays dead after "start"', async () => {
    await say('stop');
    const operation = guard.operation();
    await say('start');
    expect(operation.live).toBe(false);
  });

  test('a held read during an approved action: nothing is written', async () => {
    const code = await ask();
    const reply = calendar.holdReply('listEvents');
    await chat.asUser(`yes ${code}`);
    await reply.received;
    await chat.asUser('stop');
    await chat.asUser('start');
    reply.release();
    await route.idle();
    expect(sentMethods()).toEqual(['listEvents']);
    expect(chat.sent).toContain(`${STOPPED}\n${NONE_SENT}`);
    expect(chat.sent.at(-1)).toBe(
      `Not done: ${SUMMARY}. The approval ended before the action could start. Nothing was changed.`,
    );
  });

  test('"stop" between the re-check and send: send is not called', async () => {
    const code = await ask();
    const send = vi.fn();
    const checked = held<Prepared>();
    execute = () => checked.promise;
    const answering = gate.answer(code, 'yes');
    checked.release({ kind: 'send', send });
    gate.stop('user');
    expect(await answering).toMatchObject({ outcome: 'not_run', reason: 'approval_ended' });
    expect(send).not.toHaveBeenCalled();
  });

  test('a state file gone just before send stops it', async () => {
    const code = await ask();
    const send = vi.fn();
    execute = async () => {
      rmSync(stopPath);
      return { kind: 'send', send };
    };
    expect(await gate.answer(code, 'yes')).toMatchObject({ outcome: 'not_run' });
    expect(send).not.toHaveBeenCalled();
  });

  test('an approval both stopped and expired at the last check is logged as stopped', async () => {
    const code = await ask();
    execute = async () => {
      rmSync(stopPath);
      clock.advance(15 * 60_000);
      return { kind: 'send', send: vi.fn() };
    };
    expect(await gate.answer(code, 'yes')).toMatchObject({ outcome: 'not_run' });
    expect(logged()).toContain('create_event:refuse:stopped');
  });

  test.each(['user', 'relay'] as const)(
    '"stop" (%s) inside send, before the write: failed "stopped"',
    async (source) => {
      const code = await ask();
      const refresh = held();
      const sending = held();
      execute = async ({ actionId }) => ({
        kind: 'send',
        send: async () => {
          guard.beforeRequest('token_refresh');
          sending.release();
          await refresh.promise;
          return insert(actionId)();
        },
      });
      const answering = gate.answer(code, 'yes');
      await sending.promise;
      gate.stop(source);
      gate.start();
      refresh.release();
      expect(await answering).toMatchObject({
        outcome: 'not_sent',
        response: {
          status: 'failed',
          reason: 'stopped',
          message: `${UNSENT} Its approval is used up.`,
        },
      });
      expect(calendar.requests).toEqual([]);
      expect(entries().at(-1)).toMatchObject({ decision: 'result', result: 'stopped' });
    },
  );

  test('a "stopped" reported by send itself is passed on', async () => {
    const code = await ask();
    execute = async ({ actionId }) => ({
      kind: 'send',
      send: async () => ({ status: 'failed', actionId, reason: 'stopped', message: 'm' }),
    });
    expect(await gate.answer(code, 'yes')).toMatchObject({ response: { reason: 'stopped' } });
  });
});

describe('what was already sent is named (R5.5)', () => {
  test('an approved write, and its result still arrives', async () => {
    const code = await ask();
    const reply = calendar.holdReply('insertEvent');
    await chat.asUser(`yes ${code}`);
    await reply.received;
    await say1('stop');
    await say1('stop');
    const expected = [
      STOPPED,
      'Already being sent, and may not be recalled. Check your calendar:',
      SUMMARY,
    ].join('\n');
    expect(chat.sent.slice(1)).toEqual([expected, expected]);
    reply.release();
    await route.idle();
    expect(chat.sent.at(-1)).toBe(`Done: ${SUMMARY}.`);
    await say('stop');
    expect(chat.sent.at(-1)).toBe(`${STOPPED}\n${NONE_SENT}`);
  });

  test('a write that needed no approval, and its result still arrives', async () => {
    const operation = guard.operation();
    const reply = calendar.holdReply('insertEvent');
    const write = { actionId: 'act-solo', what: 'Create a solo event' };
    const writing = gate.sendDirect(operation, write, insert('act-solo'));
    await reply.received;
    await say1('stop');
    expect(chat.sent.at(-1)).toMatch(/Check your calendar:\nCreate a solo event$/);
    reply.release();
    expect(await writing).toMatchObject({ status: 'ok' });
    await route.idle();
    expect(chat.sent.at(-1)).toBe('Sent before "stop": Create a solo event. Done.');
    await say('stop');
    expect(chat.sent.at(-1)).toBe(`${STOPPED}\n${NONE_SENT}`);
  });

  test('a direct write with a lost reply is reported as unknown', async () => {
    calendar.lostReply();
    const reply = calendar.holdReply('insertEvent');
    const write = { actionId: 'act-lost', what: 'Create a solo event' };
    const writing = gate.sendDirect(guard.operation(), write, insert('act-lost'));
    await reply.received;
    await say1('stop');
    reply.release();
    expect(await writing).toMatchObject({ reason: 'unknown_result' });
    await route.idle();
    expect(chat.sent.at(-1)).toContain('its result is unknown');
  });

  test('a direct write that begins after "stop" is not sent', async () => {
    const operation = guard.operation();
    await say('stop');
    await say('start');
    const send = vi.fn();
    const write = { actionId: 'act-late', what: 'Create a solo event' };
    expect(await gate.sendDirect(operation, write, send)).toEqual({
      status: 'failed',
      actionId: 'act-late',
      reason: 'stopped',
      message: UNSENT,
    });
    expect(send).not.toHaveBeenCalled();
  });

  test('a direct write with no "stop" reports nothing to the chat', async () => {
    const write = { actionId: 'act-ok', what: 'Create a solo event' };
    await gate.sendDirect(guard.operation(), write, insert('act-ok'));
    await route.idle();
    expect(chat.sent).toEqual([]);
  });
});

/** Says something while another reply is still held, so without waiting for everything. */
async function say1(text: string): Promise<void> {
  await chat.asUser(text);
  await new Promise((resolve) => setImmediate(resolve));
}

describe('restart and the state file (R5.6)', () => {
  const stoppedAfterBoot = async () => {
    broken.clear();
    boot();
    expect(state.stopped).toBe(true);
    await expect(read()).rejects.toThrow(StoppedError);
  };

  test('"stop" survives a restart', async () => {
    await say('stop');
    await stoppedAfterBoot();
  });

  test('"running" survives a restart, and so does a "start"', async () => {
    boot();
    expect(state.stopped).toBe(false);
    await say('stop');
    await say('start');
    boot();
    expect(state.stopped).toBe(false);
  });

  test.each([
    ['empty', ''],
    ['not JSON', 'running'],
    ['stopped', '{"stopped":true,"since":"2026-03-02T18:00:00.000Z"}\n'],
    ['a string', '{"stopped":"false","since":"2026-03-02T18:00:00.000Z"}\n'],
    ['no time', '{"stopped":false}\n'],
    ['an extra field', RUNNING.replace('}', ',"x":1}')],
    ['a second "stopped"', RUNNING.replace('{', '{"stopped":true,')],
    ['cut short', RUNNING.slice(0, -2)],
    ['padded', RUNNING + ' '.repeat(200)],
  ])('a file that is %s means stopped', async (_, content) => {
    writeFileSync(stopPath, content);
    await expect(read()).rejects.toThrow(StoppedError);
    await stoppedAfterBoot();
  });

  test('a missing file or a folder in its place means stopped', async () => {
    rmSync(stopPath);
    await stoppedAfterBoot();
    mkdirSync(stopPath);
    await stoppedAfterBoot();
  });

  test('the file is owner-only, also if it was not, and nothing is left beside it', async () => {
    chmodSync(stopPath, 0o666);
    for (const word of ['stop', 'start']) {
      await say(word);
      expect(statSync(stopPath).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(folder).filter((name) => name.includes('tmp'))).toEqual([]);
  });

  test('having started stopped, a rewritten file is not enough to run', async () => {
    rmSync(stopPath);
    boot();
    writeFileSync(stopPath, RUNNING);
    await expect(read()).rejects.toThrow(StoppedError);
    await startTwice();
    await read();
  });

  test('a location inside the repository is refused', () => {
    const inside = fileURLToPath(new URL('../stop.json', import.meta.url));
    expect(() => new StopState(inside, clock)).toThrow(RuntimeLocationError);
    symlinkSync(inside, join(folder, 'link'));
    expect(() => new StopState(join(folder, 'link'), clock)).toThrow(RuntimeLocationError);
  });
});

describe('saving or logging fails (R6.3)', () => {
  const WARNING =
    'Warning: this could not be saved. Inky is stopped now, but if it restarts it might come back on. Fix its disk, then send "stop" again.';

  test.each([[['rename']], [['rename', 'unlink']]])(
    'with %o failing, a restart still comes up stopped',
    async (failing) => {
      for (const name of failing) broken.add(name);
      await say('stop');
      expect(chat.sent).toEqual([`${STOPPED}\n${NONE_SENT}`]);
      // A temporary file is left only if it could not be removed.
      const left = readdirSync(folder).filter((name) => name.includes('tmp'));
      expect(left).toHaveLength(failing.includes('unlink') ? 1 : 0);
      broken.clear();
      boot();
      expect(state.stopped).toBe(true);
    },
  );

  test('if nothing works it still holds, and the user is warned', async () => {
    for (const name of ['rename', 'unlink', 'truncate']) broken.add(name);
    await say('stop');
    expect(chat.sent).toEqual([`${STOPPED}\n${WARNING}\n${NONE_SENT}`]);
    await expect(read()).rejects.toThrow(StoppedError);
    expect(entries().at(-1)).toMatchObject({ decision: 'stop', result: 'not_saved' });
  });

  test('"stop" holds, saved, when the log cannot be written', async () => {
    const code = await ask();
    logFails = () => true;
    await say('stop');
    expect(chat.sent.at(-1)).toBe(
      `${STOPPED}\n${NONE_SENT}\nThe "stop" could not be written to the log.`,
    );
    expect(gate.openApprovals()).toEqual([]);
    await say(`yes ${code}`);
    boot();
    expect(state.stopped).toBe(true);
  });

  test('"start" that cannot be logged stays stopped', async () => {
    await say('stop');
    logFails = () => true;
    await say('start');
    expect(chat.sent.at(-1)).toBe(
      'Still stopped: "start" could not be written to the log. Fix the log, then send "start" again.',
    );
    expect(state.stopped).toBe(true);
    logFails = () => false;
    boot();
    expect(state.stopped).toBe(true);
  });

  test('"start" that cannot be saved stays stopped', async () => {
    await say('stop');
    broken.add('rename');
    await say('start');
    expect(chat.sent.at(-1)).toBe(
      'Still stopped: "start" could not be saved. Fix its disk, then send "start" again.',
    );
    expect(logged().slice(-2)).toEqual(['start:start:user', 'start:refuse:not_saved']);
    await expect(read()).rejects.toThrow(StoppedError);
    broken.clear();
    boot();
    expect(state.stopped).toBe(true);
  });

  test('"start" when the file cannot be rewritten at all says a restart may differ', async () => {
    writeFileSync(stopPath, RUNNING);
    state = new StopState(stopPath, clock);
    for (const name of ['rename', 'unlink', 'truncate']) broken.add(name);
    state.stop();
    expect(state.start()).toEqual({ started: false, staysStopped: false });
    expect(state.stopped).toBe(true);
  });
});

describe('only "start" in the gate chat reverses it (R5.7)', () => {
  test.each(['start', ' Start! '])('"%s" starts', async (text) => {
    await say('stop');
    await say(text);
    expect(state.stopped).toBe(false);
    expect(chat.sent.at(-1)).toBe(STARTED);
    await read();
  });

  test.each(['/start', ' /START', 'start now', 'restart'])('"%s" does not', async (text) => {
    await say('stop');
    await say(text);
    expect(state.stopped).toBe(true);
  });

  test('nor does another account, forwarded or edited text', async () => {
    await say('stop');
    await chat.asOtherAccount('start');
    await chat.forwarded('start');
    await chat.edited('start');
    await chat.group('start');
    await route.idle();
    expect(state.stopped).toBe(true);
  });

  test('each "stop" and "start" is logged (R6.1)', async () => {
    await say('stop');
    await say('start');
    await say('start');
    expect(logged()).toEqual(['stop:stop:user', 'start:start:user', 'start:start:user']);
    expect(chat.sent.at(-1)).toBe('Inky was not stopped. Nothing changed.');
  });
});

describe('"stop" with settings that became invalid', () => {
  test.each<[string, () => void]>([
    ['broken', () => writeFileSync(settingsPath, 'x: [')],
    ['missing', () => rmSync(settingsPath)],
  ])('%s: the last valid user can stop, and no more', async (_, breaks) => {
    const code = await ask();
    breaks();
    await chat.asOtherAccount('stop');
    await chat.forwarded('stop');
    expect(state.stopped).toBe(false);
    await say(`yes ${code}`);
    expect(calendar.requests).toEqual([]);
    await say('stop');
    expect(state.stopped).toBe(true);
    await say('start');
    expect(state.stopped).toBe(true);
  });

  test('the last valid user is the newest one read', async () => {
    writeFileSync(settingsPath, example.replaceAll('1000001', '5'));
    await chat.receive({ text: 'hello', senderId: '5', chatId: '5' });
    rmSync(settingsPath);
    await say('stop');
    expect(state.stopped).toBe(false);
    await chat.receive({ text: 'stop', senderId: '5', chatId: '5' });
    expect(state.stopped).toBe(true);
  });
});

describe('a "stop" that could not be saved (R5.6)', () => {
  const SAVED = 'The "stop" is now saved. Inky will stay stopped if it restarts.';
  let home: string;
  let away: string;

  beforeEach(() => {
    home = join(folder, 'state');
    away = join(folder, 'away');
    stopPath = join(home, 'stop.json');
    mkdirSync(home);
    writeFileSync(stopPath, RUNNING);
    writeFileSync(join(home, 'id'), ID);
    boot();
  });

  const tick = async () => {
    route.tick();
    await route.idle();
  };
  const unreachable = {
    'moved away': () => renameSync(home, away),
    'replaced by another folder': () => {
      renameSync(home, away);
      mkdirSync(home);
    },
    'replaced by one with its own ID': () => {
      renameSync(home, away);
      mkdirSync(home);
      writeFileSync(join(home, 'id'), OTHER_ID);
      writeFileSync(stopPath, RUNNING);
    },
  };
  const restore = () => {
    rmSync(home, { recursive: true, force: true });
    renameSync(away, home);
  };

  test.each(Object.entries(unreachable))(
    'with the folder %s the user is warned, and it is saved later',
    async (_, breaks) => {
      breaks();
      await say('stop');
      expect(chat.sent.at(-1)).toContain('Warning: this could not be saved.');
      expect(entries().at(-1)).toMatchObject({ decision: 'stop', result: 'not_saved' });
      await tick();
      expect(chat.sent).toHaveLength(1);
      restore();
      await tick();
      await tick();
      expect(chat.sent.slice(1)).toEqual([SAVED]);
      expect(entries().at(-1)).toMatchObject({ rule: 'retry', result: 'saved' });
      // Saved, and still stopped until a restart.
      await say('start');
      expect(chat.sent.at(-1)).toBe(RESTART);
      boot();
      expect(state.stopped).toBe(true);
    },
  );

  test('a file that already says stopped is not a save', () => {
    state.stop();
    for (const name of ['rename', 'unlink', 'truncate']) broken.add(name);
    expect(state.stop()).toEqual({ saved: false });
  });

  test('a retry never undoes a later "start"', async () => {
    // Not by moving the folder: after that, only a restart allows a "start".
    for (const name of ['rename', 'unlink', 'truncate']) broken.add(name);
    await say('stop');
    broken.clear();
    await say('start');
    await tick();
    expect(state.stopped).toBe(false);
    expect(chat.sent).not.toContain(SAVED);
    boot();
    expect(state.stopped).toBe(false);
  });

  test('a "start" that fails without saving is retried too', async () => {
    await say('stop');
    for (const name of ['rename', 'unlink', 'truncate']) broken.add(name);
    await say('start');
    expect(chat.sent.at(-1)).toBe(
      'Still stopped: "start" could not be saved. Fix its disk, then send "start" again.' +
        ' Warning: if Inky restarts, it might come back on.',
    );
    broken.clear();
    await tick();
    expect(chat.sent.at(-1)).toBe(SAVED);
  });

  test('a saved "stop" is not announced again', async () => {
    await say('stop');
    await tick();
    expect(chat.sent).toHaveLength(1);
  });

  test('a link in place of the file means stopped, and is replaced', async () => {
    const target = join(folder, 'elsewhere.json');
    writeFileSync(target, RUNNING);
    rmSync(stopPath);
    symlinkSync(target, stopPath);
    boot();
    expect(state.stopped).toBe(true);
    await startTwice();
    expect(state.stopped).toBe(false);
    expect(lstatSync(stopPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(target, 'utf8')).toBe(RUNNING);
  });

  const RESTART =
    'Still stopped: the folder that holds the stop state is missing or was replaced. Restart Inky, then send "start".';

  test.each<[string, () => void]>([
    ['missing', () => rmSync(home, { recursive: true })],
    [
      'not a folder',
      () => {
        rmSync(home, { recursive: true });
        writeFileSync(home, '');
      },
    ],
  ])('with the folder %s at startup, the gate does not start', (_, breaks) => {
    breaks();
    expect(() => new StopState(stopPath, clock)).toThrow(
      `Inky cannot start: the folder for its stop state, or the ID file in it, is missing or cannot be read: ${home}`,
    );
  });

  const others = {
    ...unreachable,
    'removed and made again': () => {
      rmSync(home, { recursive: true });
      mkdirSync(home);
    },
  };

  test.each(Object.entries(others))(
    'with the folder %s, nothing runs and "start" asks for a restart',
    async (_, breaks) => {
      breaks();
      // Whatever another folder says, it is not the one.
      mkdirSync(home, { recursive: true });
      writeFileSync(stopPath, RUNNING);
      expect(state.stopped).toBe(true);
      await expect(read()).rejects.toThrow(StoppedError);
      await say('start');
      expect(chat.sent).toEqual([RESTART]);
      expect(logged()).toEqual(['start:refuse:state_folder']);
      expect(state.stopped).toBe(true);
    },
  );

  test('a folder replaced by a link into the repository is a loss, not a failed read', () => {
    renameSync(home, away);
    symlinkSync(fileURLToPath(new URL('..', import.meta.url)), home);
    expect(state.folder).toBe('lost');
    rmSync(home);
    renameSync(away, home);
    expect(state.stopped).toBe(true);
  });

  test('"start" writes nothing into another folder', () => {
    unreachable['replaced by another folder']();
    expect(state.start()).toEqual({ started: false, staysStopped: true });
    expect(readdirSync(home)).toEqual([]);
  });

  test('the restart is asked for also when the log cannot be written', async () => {
    unreachable['moved away']();
    logFails = () => true;
    await say('start');
    expect(chat.sent).toEqual([RESTART]);
  });

  test('a "start" after an unsaved "stop" warns that a restart may differ', async () => {
    unreachable['replaced by another folder']();
    for (const name of ['rename', 'unlink', 'truncate']) broken.add(name);
    await say('stop');
    await say('start');
    expect(chat.sent.at(-1)).toBe(`${RESTART} Warning: if Inky restarts, it might come back on.`);
  });

  test('"start" with a log that fails while running says so', async () => {
    logFails = () => true;
    await say('start');
    expect(chat.sent.at(-1)).toBe(
      'Inky was not stopped. The log cannot be written, so actions are refused.',
    );
  });
});

describe('"stop" from the user of any valid settings', () => {
  const five = () => writeFileSync(settingsPath, example.replaceAll('1000001', '5'));
  const stopFromFive = async () => {
    rmSync(settingsPath);
    await chat.receive({ text: 'stop', senderId: '5', chatId: '5' });
    expect(state.stopped).toBe(true);
  };

  test('read to deliver a question', async () => {
    five();
    await ask();
    await stopFromFive();
  });

  test('fixed after a start with invalid settings', async () => {
    settingsPath = join(folder, 'other.yaml');
    writeFileSync(settingsPath, 'x: [');
    boot();
    five();
    await ask();
    await stopFromFive();
  });

  test('read by any other code', async () => {
    five();
    loadSettings(settingsPath);
    await stopFromFive();
  });
});

describe('a request that went out before "stop" (R5.5)', () => {
  const UNKNOWN = 'The action was sent but its result is unknown. Check your calendar.';
  const writeThenRead = (actionId: string) => async (): Promise<GateResponse> => {
    await insert(actionId)();
    gate.stop('user');
    await calendar.listEvents(RANGE);
    return { status: 'ok', actionId, result: {} };
  };

  test('an approved action is not said to have changed nothing', async () => {
    const code = await ask();
    execute = async ({ actionId }) => ({ kind: 'send', send: writeThenRead(actionId) });
    expect(await gate.answer(code, 'yes')).toMatchObject({
      outcome: 'ran',
      response: { reason: 'unknown_result', message: `${UNKNOWN} Its approval is used up.` },
    });
    expect(sentMethods()).toEqual(['insertEvent']);
  });

  test('nor is a direct write', async () => {
    const write = { actionId: 'act-pair', what: 'Create a solo event' };
    const operation = guard.operation();
    expect(await gate.sendDirect(operation, write, writeThenRead('act-pair'))).toMatchObject({
      reason: 'unknown_result',
      message: UNKNOWN,
    });
    await route.idle();
    expect(chat.sent).toEqual([`Create a solo event: ${UNKNOWN}`]);
  });

  test('a request made in an operation inside send counts too', async () => {
    const write = { actionId: 'act-in', what: 'Create a solo event' };
    const send = async () => {
      await guard.operation().run(insert('act-in'));
      gate.stop('user');
      await calendar.listEvents(RANGE);
      throw new Error('not reached');
    };
    expect(await gate.sendDirect(guard.operation(), write, send)).toMatchObject({
      reason: 'unknown_result',
    });
  });

  test('nor when send makes its requests through an outer operation', async () => {
    const outer = guard.operation();
    const write = { actionId: 'act-out', what: 'Create a solo event' };
    const send = () => outer.run(writeThenRead('act-out'));
    expect(await gate.sendDirect(outer, write, send)).toMatchObject({ reason: 'unknown_result' });
    expect(sentMethods()).toEqual(['insertEvent']);
  });

  test('nor an approved action that does so', async () => {
    const code = await ask();
    execute = async ({ actionId }) => {
      const outer = guard.operation();
      return { kind: 'send', send: () => outer.run(writeThenRead(actionId)) };
    };
    expect(await gate.answer(code, 'yes')).toMatchObject({
      outcome: 'ran',
      response: { reason: 'unknown_result' },
    });
  });

  test('in doubt, a request of other work during send makes the result unknown', async () => {
    const other = guard.operation();
    const write = { actionId: 'act-two', what: 'Create a solo event' };
    const send = async () => {
      await other.run(() => calendar.listEvents(RANGE));
      gate.stop('user');
      return insert('act-two')();
    };
    expect(await gate.sendDirect(guard.operation(), write, send)).toMatchObject({
      reason: 'unknown_result',
    });
  });

  test('a write never sent is not reported as sent before "stop"', async () => {
    const write = { actionId: 'act-no', what: 'Create a solo event' };
    const send = async () => {
      gate.stop('user');
      return insert('act-no')();
    };
    await gate.sendDirect(guard.operation(), write, send);
    await route.idle();
    expect(chat.sent).toEqual([`Create a solo event: ${UNSENT}`]);
  });
});

describe('an operation inside another (R5.4)', () => {
  test('ends with it, also when begun after "start"', async () => {
    const outer = guard.operation();
    await outer.run(async () => {
      gate.stop('user');
      gate.start();
      const inner = guard.operation();
      expect(inner.live).toBe(false);
      await expect(inner.run(() => calendar.listEvents(RANGE))).rejects.toThrow(StoppedError);
    });
    expect(calendar.requests).toEqual([]);
  });

  test('ends when the outer one is found ended later', () => {
    const outer = guard.operation();
    const inner = outer.run(() => guard.operation());
    writeFileSync(stopPath, 'x');
    expect(outer.live).toBe(false);
    writeFileSync(stopPath, RUNNING);
    expect(inner.live).toBe(false);
  });
});

describe('the time of a "stop" and a "start" (R5.7)', () => {
  const send = async (text: string, sentAt: number) => {
    await chat.receive({ text, sentAt });
    await route.idle();
  };
  const now = () => clock.now().getTime();

  beforeEach(() => clock.advance(100_000));

  test('both are compared in whole seconds', async () => {
    clock.advance(700);
    await send('stop', now());
    await send('start', now() - 700);
    expect(state.stopped).toBe(false);
  });

  test('the latest "stop" counts, in whatever order they arrive', async () => {
    const first = now();
    clock.advance(10_000);
    await send('stop', now());
    await send('stop', first);
    await send('start', first + 5_000);
    expect(state.stopped).toBe(true);
  });

  test.each([3_600_000, Number.MAX_SAFE_INTEGER, Number.POSITIVE_INFINITY, Number.NaN])(
    'a "stop" sent %d ahead does not block a later "start"',
    async (ahead) => {
      await send('stop', now() + ahead);
      await send('start', now() - 1_000);
      expect(state.stopped).toBe(true);
      clock.advance(2_000);
      await say('start');
      expect(state.stopped).toBe(false);
    },
  );

  test.each([5_000, 3_600_000])(
    'with a chat clock %d ahead, a "start" sent before the "stop" stays refused',
    async (ahead) => {
      const stopAt = now() + ahead;
      await send('stop', stopAt);
      await send('start', stopAt - 2_000);
      expect(state.stopped).toBe(true);
      await send('start', stopAt);
      expect(state.stopped).toBe(false);
    },
  );
});

describe('a "start" whose order against the "stop" is in doubt (R5.7)', () => {
  const send = async (text: string, sentAt: number) => {
    await chat.receive({ text, sentAt });
    await route.idle();
  };
  const now = () => clock.now().getTime();
  const relay = async () => {
    route.stopFromRelay();
    await route.idle();
  };

  beforeEach(() => clock.advance(100_000));

  test.each([
    [30_000, 40_000],
    [120_000, 90_000],
    [120_000, 600_000],
  ])('chat clock %d ahead: one sent before, delivered %d later', async (ahead, delay) => {
    const old = now() + ahead;
    clock.advance(delay);
    await send('stop', now() + ahead);
    await send('start', old);
    expect(state.stopped).toBe(true);
    expect(chat.sent.at(-1)).toBe(BEFORE);
  });

  test('after the relay, a close "start" starts only when sent again, later', async () => {
    await relay();
    const sentAt = now() + 3_000;
    await send('start', sentAt);
    expect(chat.sent.at(-1)).toBe(DOUBT);
    expect(logged().at(-1)).toBe('chat_ignored:refuse:maybe_before_stop');
    // The same message once more, and an earlier one, are no answer to that.
    await send('start', sentAt);
    await send('start', sentAt - 1_000);
    await send('start', sentAt);
    expect(state.stopped).toBe(true);
    await send('start', sentAt + 1_000);
    expect(state.stopped).toBe(false);
  });

  test('after the relay, one sent clearly later starts at once', async () => {
    await relay();
    await send('start', now() + CLOCK_DOUBT_MS);
    expect(state.stopped).toBe(true);
    await relay();
    await send('start', now() + CLOCK_DOUBT_MS + 1);
    expect(state.stopped).toBe(false);
  });

  test('a new "stop" forgets the doubtful "start"', async () => {
    await relay();
    await send('start', now() - 2_000);
    await relay();
    await send('start', now() - 1_000);
    expect(state.stopped).toBe(true);
  });

  test('a relayed "stop" after one in the chat also counts', async () => {
    await send('stop', now());
    clock.advance(10_000);
    await relay();
    await send('start', now() - 5_000);
    expect(state.stopped).toBe(true);
    expect(chat.sent.at(-1)).toBe(DOUBT);
  });

  test.each([Number.MAX_SAFE_INTEGER, Number.POSITIVE_INFINITY, Number.NaN])(
    'after a "stop" dated %d, the second "start" works',
    async (date) => {
      await send('stop', date);
      await send('start', now());
      expect(chat.sent.at(-1)).toBe(DOUBT);
      await send('start', now() + 1_000);
      expect(state.stopped).toBe(false);
    },
  );

  test('a doubtful "start" with a wild date does not lock the user out', async () => {
    await send('stop', Number.POSITIVE_INFINITY);
    await send('start', Number.MAX_SAFE_INTEGER);
    await send('start', now());
    await send('start', now() + 1_000);
    expect(state.stopped).toBe(false);
  });
});

describe('"start" after a restart that came up stopped (R5.7)', () => {
  const send = async (text: string, sentAt: number) => {
    await chat.receive({ text, sentAt });
    await route.idle();
  };
  const now = () => clock.now().getTime();

  beforeEach(() => clock.advance(100_000));

  test('an old "start" delivered after a relayed "stop" and a restart starts nothing', async () => {
    // The chat's clock is 30 seconds ahead, and this one is not delivered yet.
    const old = now() + 30_000;
    clock.advance(5_000);
    route.stopFromRelay();
    await route.idle();
    clock.advance(10_000);
    boot();
    await send('start', old);
    expect(state.stopped).toBe(true);
    expect(chat.sent).toEqual([RESTARTED]);
    expect(logged().at(-1)).toBe('chat_ignored:refuse:after_restart');
    // The same message again, or an earlier one, is no answer to that.
    await send('start', old);
    await send('start', old - 1_000);
    await send('start', old);
    expect(state.stopped).toBe(true);
    await send('start', old + 1_000);
    expect(state.stopped).toBe(false);
    expect(chat.sent.at(-1)).toBe(STARTED);
  });

  test.each([-3_600_000, -1, 0, CLOCK_DOUBT_MS + 1, 3_600_000])(
    'the first "start" is answered and starts nothing, dated %d from the restart',
    async (offset) => {
      state.stop();
      boot();
      await send('start', now() + offset);
      expect(state.stopped).toBe(true);
      expect(chat.sent).toEqual([RESTARTED]);
    },
  );

  test.each([
    Number.MAX_SAFE_INTEGER,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NaN,
  ])('a first "start" dated %d does not lock the user out', async (date) => {
    state.stop();
    boot();
    await send('start', date);
    await send('start', now());
    clock.advance(1_000);
    await send('start', now());
    expect(state.stopped).toBe(false);
  });

  test.each<[string, () => void]>([
    ['missing', () => rmSync(stopPath)],
    ['damaged', () => writeFileSync(stopPath, 'x')],
  ])('with stop.json %s it asks twice too', async (_, breaks) => {
    breaks();
    boot();
    await say('start');
    expect(state.stopped).toBe(true);
    expect(chat.sent).toEqual([RESTARTED]);
    clock.advance(1_000);
    await say('start');
    expect(state.stopped).toBe(false);
  });

  test.each(['user', 'relay'])('a new "stop" (%s) after it asks again', async (source) => {
    state.stop();
    boot();
    await say('start');
    if (source === 'user') await say('stop');
    else route.stopFromRelay();
    await route.idle();
    clock.advance(CLOCK_DOUBT_MS);
    await say('start');
    expect(state.stopped).toBe(true);
    expect(chat.sent.at(-1)).toBe(RESTARTED);
    clock.advance(1_000);
    await say('start');
    expect(state.stopped).toBe(false);
  });

  test('a "start" that fails to save does not let an earlier one through', async () => {
    state.stop();
    boot();
    const first = now();
    await send('start', first);
    broken.add('rename');
    await send('start', first + 1_000);
    expect(state.stopped).toBe(true);
    broken.clear();
    await send('start', first);
    expect(state.stopped).toBe(true);
    await send('start', first + 2_000);
    expect(state.stopped).toBe(false);
  });

  test('once started, the next "stop" and "start" are as usual', async () => {
    state.stop();
    boot();
    await startTwice();
    await say('stop');
    await say('start');
    expect(state.stopped).toBe(false);
  });

  test('a gate that came up running needs one "start"', async () => {
    boot();
    await say('stop');
    await say('start');
    expect(state.stopped).toBe(false);
  });
});

describe('"stop" among symbols', () => {
  test.each(['stop~', '`stop`', '```\nstop\n```', '<stop>', 'stop \u{1F6D1}', '\u26A0\uFE0F STOP'])(
    '%j stops',
    async (text) => {
      await say(text);
      expect(state.stopped).toBe(true);
    },
  );

  test.each(['start~', '`start`', '+start', 'start \u{1F600}'])(
    '%j does not start',
    async (text) => {
      await say('stop');
      await say(text);
      expect(state.stopped).toBe(true);
    },
  );
});

describe('the state folder is known by its ID file', () => {
  const RESTART =
    'Still stopped: the folder that holds the stop state is missing or was replaced. Restart Inky, then send "start".';
  let id: string;
  beforeEach(() => (id = join(folder, 'id')));

  const fresh = () => {
    const home = join(folder, 'new');
    mkdirSync(home);
    return { home, path: join(home, 'stop.json') };
  };

  test('a new state folder gets an ID and runs', () => {
    const { home, path } = fresh();
    createState(path, clock);
    expect(readdirSync(home).sort()).toEqual(['id', 'stop.json']);
    for (const name of readdirSync(home)) {
      expect(statSync(join(home, name)).mode & 0o777).toBe(0o600);
    }
    expect(JSON.parse(readFileSync(path, 'utf8')).stopped).toBe(false);
    expect(new StopState(path, clock).stopped).toBe(false);
    const other = join(folder, 'other');
    mkdirSync(other);
    createState(join(other, 'stop.json'), clock);
    expect(readFileSync(join(other, 'id'), 'utf8')).not.toBe(
      readFileSync(join(home, 'id'), 'utf8'),
    );
  });

  test.each(['id', 'stop.json'])('nothing is changed where "%s" is already', (name) => {
    const { home, path } = fresh();
    writeFileSync(join(home, name), 'x');
    expect(() => createState(path, clock)).toThrow('nothing was changed');
    expect(readdirSync(home)).toEqual([name]);
    expect(readFileSync(join(home, name), 'utf8')).toBe('x');
  });

  test.each([
    [['write id']],
    [['write id', 'unlink']],
    [['write state']],
    [['write state', 'unlink']],
  ])('with %o failing, what is left is not accepted', (failing) => {
    const { home, path } = fresh();
    for (const name of failing) broken.add(name);
    expect(() => createState(path, clock)).toThrow(`injected: ${failing[0]}`);
    broken.clear();
    if (!failing.includes('unlink')) expect(readdirSync(home)).toEqual([]);
    expect(() => new StopState(path, clock)).toThrow('Inky cannot start');
  });

  test('a location inside the repository gets no state', () => {
    const inside = fileURLToPath(new URL('../stop.json', import.meta.url));
    expect(() => createState(inside, clock)).toThrow(RuntimeLocationError);
  });

  const damage: [string, () => void][] = [
    ['missing', () => rmSync(id)],
    ['empty', () => writeFileSync(id, '')],
    ['cut short', () => writeFileSync(id, ID.slice(0, 20))],
    ['without its end', () => writeFileSync(id, ID.trimEnd())],
    ['followed by more', () => writeFileSync(id, `${ID}x`)],
    ['huge', () => writeFileSync(id, ID.repeat(1000))],
    [
      'a folder',
      () => {
        rmSync(id);
        mkdirSync(id);
      },
    ],
    [
      'a link',
      () => {
        renameSync(id, join(folder, 'real-id'));
        symlinkSync(join(folder, 'real-id'), id);
      },
    ],
  ];

  test.each(damage)('with the ID %s at startup, the gate does not start', (_, breaks) => {
    breaks();
    expect(() => new StopState(stopPath, clock)).toThrow(
      `Inky cannot start: the folder for its stop state, or the ID file in it, is missing or cannot be read: ${folder}`,
    );
  });

  test.each([...damage, ['another', () => writeFileSync(id, OTHER_ID)] as const])(
    'with the ID %s while running, the gate is stopped until a restart',
    async (_, breaks) => {
      breaks();
      await expect(read()).rejects.toThrow(StoppedError);
      rmSync(id, { recursive: true, force: true });
      writeFileSync(id, ID);
      await expect(read()).rejects.toThrow(StoppedError);
      await say('start');
      expect(chat.sent).toEqual([RESTART]);
      boot();
      await read();
    },
  );

  const UNREADABLE =
    'Still stopped: the stop state could not be read just now. Send "start" again in a moment. If this goes on, restart Inky.';

  test.each(['EMFILE', 'ENFILE', 'EIO', 'EACCES'])(
    'while the ID cannot be read (%s) the gate is stopped, and then runs again',
    async (code) => {
      unopenable.set('id', code);
      expect(state.stopped).toBe(true);
      await expect(read()).rejects.toThrow(StoppedError);
      expect(state.folder).toBe('unreadable');
      unopenable.clear();
      expect(state.folder).toBe('same');
      await read();
    },
  );

  test('"start" while the ID cannot be read writes nothing and claims no replacement', async () => {
    await say('stop');
    const saved = readFileSync(stopPath, 'utf8');
    unopenable.set('id', 'EMFILE');
    await say('start');
    expect(chat.sent.at(-1)).toBe(UNREADABLE);
    expect(logged().at(-1)).toBe('start:refuse:state_unreadable');
    expect(state.start()).toEqual({ started: false, staysStopped: true });
    expect(readFileSync(stopPath, 'utf8')).toBe(saved);
    unopenable.clear();
    // A "stop" was sent, so reading again is not enough.
    expect(state.stopped).toBe(true);
    await say('start');
    expect(state.stopped).toBe(false);
  });

  test('a "stop" sent while the ID cannot be read holds afterwards, also restarted', async () => {
    unopenable.set('id', 'EMFILE');
    await say('stop');
    expect(chat.sent.at(-1)).toContain('Warning: this could not be saved.');
    unopenable.clear();
    expect(state.stopped).toBe(true);
    boot();
    expect(state.stopped).toBe(true);
  });

  test('another ID read after a failed read is still a loss', () => {
    unopenable.set('id', 'EMFILE');
    expect(state.stopped).toBe(true);
    unopenable.clear();
    writeFileSync(id, OTHER_ID);
    expect(state.folder).toBe('lost');
    writeFileSync(id, ID);
    expect(state.stopped).toBe(true);
  });

  test.each(['ENOENT', 'ENOTDIR', 'ELOOP'])('an ID that is gone (%s) is a loss', (code) => {
    unopenable.set('id', code);
    expect(state.folder).toBe('lost');
    unopenable.clear();
    expect(state.stopped).toBe(true);
  });

  test('restarted while stop.json cannot be read, it comes up stopped and asks twice', async () => {
    unopenable.set('stop.json', 'EMFILE');
    boot();
    unopenable.clear();
    expect(state.stopped).toBe(true);
    await startTwice();
    expect(state.stopped).toBe(false);
  });

  test('a loss while stopped is noticed too', () => {
    state.stop();
    writeFileSync(id, OTHER_ID);
    expect(state.stopped).toBe(true);
    writeFileSync(id, ID);
    expect(state.start()).toEqual({ started: false, staysStopped: true });
  });

  test('a "stop" is not saved if the folder changes while it is written', () => {
    during.rename = () => writeFileSync(id, OTHER_ID);
    expect(state.stop()).toEqual({ saved: false });
  });

  test('nor if it was another folder when the writing began', () => {
    writeFileSync(id, OTHER_ID);
    during.rename = () => writeFileSync(id, ID);
    expect(state.stop()).toEqual({ saved: false });
  });

  test.skipIf(!existsSync('/proc/self/fd'))(
    'nothing is held open, so the volume can be unmounted',
    async () => {
      await say('stop');
      await say('start');
      await read();
      const open = readdirSync('/proc/self/fd').map((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`);
        } catch {
          return '';
        }
      });
      expect(open.filter((target) => target.startsWith(folder))).toEqual([]);
    },
  );
});

describe('the stop state is synced', () => {
  const syncedBeforeRenamed = () => {
    const renames = steps.filter((step) => /^rename .*stop\.json\./.test(step));
    expect(renames).toHaveLength(1);
    const before = steps.slice(0, steps.indexOf(renames[0]!));
    expect(before).toContain(renames[0]!.replace('rename', 'sync'));
  };

  test('when it is first made, with the ID of its folder, and then the folder', () => {
    const made = join(folder, 'made');
    mkdirSync(made);
    steps.length = 0;
    createState(join(made, 'stop.json'), clock);
    expect(steps).toContain(`sync ${join(made, 'stop.json')}`);
    expect(steps).toContain(`sync ${join(made, 'id')}`);
    expect(steps.at(-1)).toBe(`sync ${made}`);
  });

  test('before a "stop" takes the place of the old state', () => {
    steps.length = 0;
    expect(state.stop()).toEqual({ saved: true });
    syncedBeforeRenamed();
  });

  test('before a "start" takes the place of the old state', () => {
    state.stop();
    steps.length = 0;
    expect(state.start()).toEqual({ started: true });
    syncedBeforeRenamed();
  });

  test.each(['stop', 'start'] as const)(
    'with its folder after a "%s" has taken the place of the old state',
    (word) => {
      if (word === 'start') state.stop();
      steps.length = 0;
      state[word]();
      const at = steps.findIndex((step) => /^rename .*stop\.json\./.test(step));
      expect(at).toBeGreaterThanOrEqual(0);
      expect(steps[at + 1]).toBe(`sync ${folder}`);
    },
  );

  test('with its folder where a "stop" can only remove the file', () => {
    broken.add('rename');
    steps.length = 0;
    expect(state.stop()).toEqual({ saved: true });
    expect(existsSync(stopPath)).toBe(false);
    expect(steps.at(-1)).toBe(`sync ${folder}`);
  });

  test('where a "stop" can only empty the file', () => {
    broken.add('rename');
    broken.add('unlink');
    steps.length = 0;
    expect(state.stop()).toEqual({ saved: true });
    expect(steps).toContain(`sync ${stopPath}`);
  });
});
