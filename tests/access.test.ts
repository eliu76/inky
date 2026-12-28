// The assistant's access limits (R2.6, R6.6) and the gate process: first setup, what each folder
// holds, one gate per home, and what is mounted in the assistant's container.

import { spawn, type ChildProcess } from 'node:child_process';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeChat } from '../fakes/chat.ts';
import { FakeClock } from '../fakes/clock.ts';
import { CalendarGuard } from '../src/gate/calendar-guard.ts';
import { Gate } from '../src/gate/gate.ts';
import { RuntimeLocationError } from '../src/gate/log.ts';
import { StopState } from '../src/gate/stop.ts';
import { lockHome } from '../src/home-lock.ts';
import {
  homeFrom,
  init,
  layout,
  startGate,
  type GateOptions,
  type RunningGate,
} from '../src/main.ts';

// Passes everything on. One test lets a rival get in just before a link is made.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, linkSync: vi.fn(fs.linkSync) };
});

const repository = fileURLToPath(new URL('..', import.meta.url));
const main = join(repository, 'src/main.ts');
const instructions = () => join(home, 'config/instructions.md');
const file = (path: string) => readFileSync(join(repository, path), 'utf8');

let home: string;
let clock: FakeClock;
let said: string[];
const gates: RunningGate[] = [];
const children: ChildProcess[] = [];
const extra: string[] = [];

beforeEach(() => {
  home = join(realpathSync(mkdtempSync(join(tmpdir(), 'inky-acc-'))), 'home');
  extra.push(join(home, '..'));
  clock = new FakeClock();
  said = [];
});

afterEach(async () => {
  vi.useRealTimers();
  children.splice(0).forEach((child) => child.kill('SIGKILL'));
  for (const gate of gates.splice(0)) await gate.close();
  extra.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true }));
});

async function start(options: Partial<GateOptions> = {}): Promise<RunningGate> {
  const gate = await startGate({ home, clock, say: (line) => said.push(line), ...options });
  gates.push(gate);
  return gate;
}

/** With the example settings turned on and a fake calendar. */
async function startWithCalendar(chat?: FakeChat) {
  const { settings } = layout(home);
  writeFileSync(
    settings,
    readFileSync(settings, 'utf8').replace('provider: none', 'provider: google'),
  );
  const fake: { calendar?: FakeCalendar } = {};
  const running = await start({
    ...(chat ? { chat } : {}),
    connector: (_, beforeRequest) => (fake.calendar = new FakeCalendar({ beforeRequest })),
  });
  return { running, calendar: fake.calendar! };
}

async function ask(socketPath: string, name: string, args: Record<string, unknown> = {}) {
  const socket = connect(socketPath);
  const client = new Client({ name: 'assistant', version: '1' });
  await client.connect(new StdioServerTransport(socket, socket));
  const result = await client.callTool({ name, arguments: args });
  socket.destroy();
  return JSON.parse((result.content as { text: string }[])[0]!.text);
}

const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
const tree = (path: string) => readdirSync(path, { recursive: true, encoding: 'utf8' }).sort();
const LATER = { start: '2026-03-09T14:00:00-07:00', end: '2026-03-09T14:30:00-07:00' };
const CREATE = { title: 'Planning', ...LATER, guests: [] };

describe('first setup', () => {
  test('makes the folders and files, for the owner only', () => {
    init(home, clock);
    expect(tree(home)).toEqual([
      'config',
      'config/instructions.md',
      'config/policy.yaml',
      'config/settings.yaml',
      'control',
      'run',
      'run/relay.js',
      'state',
      'state/id',
      'state/limit.json',
      'state/stop.json',
    ]);
    for (const name of ['', 'config', 'state', 'run', 'control']) {
      expect(mode(join(home, name))).toBe('700');
    }
    for (const name of tree(home).filter((name) => name.includes(sep))) {
      expect(mode(join(home, name))).toBe('600');
    }
    const { policy, settings, relay } = layout(home);
    expect(readFileSync(instructions(), 'utf8')).toBe(file('nanoclaw/instructions.md'));
    expect(readFileSync(policy, 'utf8')).toBe(file('policy.yaml'));
    expect(readFileSync(settings, 'utf8')).toBe(file('config.example/settings.example.yaml'));
    expect(readFileSync(relay, 'utf8')).toBe(file('nanoclaw/relay.js'));
  });

  test('run again, it overwrites nothing', () => {
    init(home, clock);
    const { policy, settings, relay, stop } = layout(home);
    const mine = [policy, settings, relay, stop, instructions()];
    mine.forEach((path) => writeFileSync(path, `mine ${path}`));
    clock.advance(1000);
    init(home, clock);
    for (const path of mine) expect(readFileSync(path, 'utf8')).toBe(`mine ${path}`);
  });

  test('a stop state that is missing later is not made again: missing means stopped', async () => {
    init(home, clock);
    unlinkSync(layout(home).stop);
    init(home, clock);
    expect(existsSync(layout(home).stop)).toBe(false);
    await start();
    expect(said).toContain('Inky is stopped.');
  });

  test('a state folder that lost its ID stays so, and the gate does not start', async () => {
    init(home, clock);
    unlinkSync(join(home, 'state/id'));
    unlinkSync(layout(home).stop);
    init(home, clock);
    // The count of changes is left where it was; neither of the two is made again.
    expect(readdirSync(join(home, 'state'))).toEqual(['limit.json']);
    await expect(start()).rejects.toThrow('ID file in it');
  });

  test('the gate does not start before it, and makes nothing', async () => {
    await expect(start()).rejects.toThrow('Run "pnpm run init" first');
    expect(existsSync(home)).toBe(false);
  });

  test('INKY_HOME is read from the environment, else .inky in the home folder', () => {
    expect(homeFrom({ INKY_HOME: home })).toBe(home);
    expect(homeFrom({})).toBe(join(homedir(), '.inky'));
    expect(() => homeFrom({ INKY_HOME: 'inky' })).toThrow('full path');
  });
});

/** For tests that start processes: how long one takes depends on what else the machine does. */
const SLOW = { timeout: 180_000 };
const READY_MS = 60_000;

describe('first setup that fails', SLOW, () => {
  test('a file that someone else makes meanwhile is not replaced', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(linkSync).mockImplementationOnce((from, to) => {
      writeFileSync(to, 'theirs');
      fs.linkSync(from, to);
    });
    const { policy, folders } = layout(home);
    expect(init(home, clock)).toContain(`Kept the existing ${policy}`);
    expect(readFileSync(policy, 'utf8')).toBe('theirs');
    expect(readdirSync(folders.config)).toEqual([
      'instructions.md',
      'policy.yaml',
      'settings.yaml',
    ]);
  });

  test('a state that cannot be made leaves no state folder, so a second run repairs it', () => {
    const broken = {
      ...clock,
      monotonicMs: () => 0,
      now: (): Date => {
        throw new Error('no time');
      },
    };
    expect(() => init(home, broken)).toThrow('no time');
    expect(existsSync(layout(home).folders.state)).toBe(false);
    init(home, clock);
    expect(existsSync(layout(home).stop)).toBe(true);
  });

  // A file size limit of nothing stands in for a full disk: no byte can be written.
  test('on a full disk no file is left half made, and the next run makes them', async () => {
    const full = spawn('sh', ['-c', 'ulimit -f 0; exec "$0" "$1" init', process.execPath, main], {
      env: { ...process.env, INKY_HOME: home },
    });
    children.push(full);
    await new Promise((resolve) => full.once('exit', resolve));
    const { policy, settings } = layout(home);
    expect(existsSync(policy)).toBe(false);
    expect(existsSync(settings)).toBe(false);
    init(home, clock);
    expect(readFileSync(policy, 'utf8')).toBe(file('policy.yaml'));
  });
});

describe('a home inside the repository (R6.6)', () => {
  test.each(['.', 'inky-home', 'src/inky-home', 'locals'])(
    '%s is refused, and nothing is made',
    async (path) => {
      const inside = join(repository, path);
      const before = readdirSync(repository);
      expect(() => init(inside, clock)).toThrow(RuntimeLocationError);
      await expect(start({ home: inside })).rejects.toThrow(RuntimeLocationError);
      expect(readdirSync(repository)).toEqual(before);
    },
  );

  test('a link into the repository is refused', () => {
    symlinkSync(repository, home);
    expect(() => init(home, clock)).toThrow(RuntimeLocationError);
  });

  test('a folder of the home that is a link into the repository is refused', () => {
    mkdirSync(home);
    symlinkSync(join(repository, 'src'), join(home, 'run'));
    expect(() => init(home, clock)).toThrow(RuntimeLocationError);
    expect(existsSync(join(repository, 'src/relay.js'))).toBe(false);
  });

  test('local/ is allowed', () => {
    const local = join(repository, 'local');
    const inside = join(local, `test-${process.pid}`);
    // The whole of local/ goes afterwards only if this test made it.
    extra.push(existsSync(local) ? inside : local);
    mkdirSync(local, { recursive: true });
    init(inside, clock);
    expect(existsSync(join(inside, 'state/id'))).toBe(true);
  });
});

describe("the assistant's container (R2.6)", () => {
  const HOME = '~/.inky/';
  const mounts = JSON.parse(file('nanoclaw/mounts.json')) as {
    hostPath: string;
    containerPath: string;
    readonly: boolean;
  }[];

  test('gets exactly run/ and config/, both read-only', () => {
    expect(mounts).toEqual([
      { hostPath: `${HOME}run`, containerPath: 'inky-run', readonly: true },
      { hostPath: `${HOME}config`, containerPath: 'inky-config', readonly: true },
    ]);
    const allowlist = JSON.parse(file('nanoclaw/mount-allowlist.example.json'));
    expect(allowlist.allowedRoots.map((root: any) => [root.path, root.allowReadWrite])).toEqual([
      [`${HOME}run`, false],
      [`${HOME}config`, false],
    ]);
  });

  test('neither holds state, the log, the stop relay or a credential', async () => {
    init(home, clock);
    const { running } = await startWithCalendar(new FakeChat({ clock }));
    await ask(running.socketPath, 'create_event', CREATE);
    const paths = layout(home);
    const shared = mounts.map(({ hostPath }) => join(home, hostPath.slice(HOME.length)));
    expect(shared).toEqual([paths.folders.run, paths.folders.config]);
    for (const kept of [paths.folders.state, paths.folders.control, paths.log, paths.undo]) {
      for (const folder of shared) expect(kept.startsWith(folder + sep)).toBe(false);
    }
    expect(tree(paths.folders.run)).toEqual(['inky.sock', 'relay.js']);
    expect(tree(paths.folders.config)).toEqual(['instructions.md', 'policy.yaml', 'settings.yaml']);
    // The socket that takes "stop" is in control/, which no mount reaches.
    const sockets = tree(home).filter((name) => name.endsWith('.sock'));
    expect(sockets).toEqual([join('control', 'stop.sock'), join('run', 'inky.sock')]);
  });
});

describe('the wiring of the gate process', () => {
  test('the socket and every folder are for the owner only', async () => {
    init(home, clock);
    const running = await start();
    expect(running.socketPath).toBe(join(home, 'run/inky.sock'));
    expect(lstatSync(running.socketPath).isSocket()).toBe(true);
    expect(mode(running.socketPath)).toBe('600');
    for (const name of ['config', 'state', 'run', 'control']) {
      expect(mode(join(home, name))).toBe('700');
    }
  });

  test('without a calendar or a chat it starts, says so and refuses what needs them', async () => {
    init(home, clock);
    const running = await start();
    expect(said.join('\n')).toContain('No calendar is connected');
    expect(said.join('\n')).toContain('No chat is connected');
    expect(await ask(running.socketPath, 'create_event', CREATE)).toMatchObject({
      status: 'failed',
      reason: 'not_connected',
    });
    expect(await ask(running.socketPath, 'get_policy')).toMatchObject({ status: 'ok' });
    running.tick();
  });

  test('with a calendar and no chat, what needs approval is refused', async () => {
    init(home, clock);
    const { running, calendar } = await startWithCalendar();
    const args = { ...CREATE, guests: ['Sam'] };
    expect(await ask(running.socketPath, 'create_event', args)).toMatchObject({
      status: 'refused',
      reason: 'chat_unavailable',
    });
    expect(calendar.events()).toEqual([]);
  });

  test('changes are recorded in state/undo.json and logged in state/actions.jsonl', async () => {
    init(home, clock);
    const { running } = await startWithCalendar();
    const made = await ask(running.socketPath, 'create_event', CREATE);
    const { undo, log } = layout(home);
    expect(JSON.parse(readFileSync(undo, 'utf8')).records).toMatchObject([
      { actionId: made.actionId, state: 'done' },
    ]);
    expect(readFileSync(log, 'utf8')).toContain(made.actionId);
  });

  test('a gate with a calendar and no place for undo records is not built', () => {
    init(home, clock);
    const guard = new CalendarGuard(new StopState(layout(home).stop, clock));
    const calendar = new FakeCalendar({ beforeRequest: guard.beforeRequest });
    expect(() => new Gate({ clock, guard, calendar, log: { write() {} } })).toThrow('undo');
  });

  test('a log that cannot be written is told on the console, without the entry', async () => {
    init(home, clock);
    const { running, calendar } = await startWithCalendar();
    mkdirSync(layout(home).log);
    said.length = 0;
    const args = { ...CREATE, title: 'SECRET-outside-text' };
    for (let n = 0; n < 3; n++) {
      expect(await ask(running.socketPath, 'create_event', args)).toMatchObject({
        reason: 'log_unavailable',
      });
    }
    expect(calendar.events()).toEqual([]);
    // Said once, not for every entry.
    expect(said).toEqual([expect.stringContaining('The action log cannot be written')]);
    expect(said[0]).toContain('EISDIR');
    expect(said[0]).not.toContain('SECRET');
    clock.advance(61_000);
    await ask(running.socketPath, 'create_event', args);
    expect(said).toHaveLength(2);
  });

  test('a tick expires approvals and ticks the chat route', async () => {
    init(home, clock);
    const chat = new FakeChat({ clock });
    const { running } = await startWithCalendar(chat);
    await ask(running.socketPath, 'create_event', { ...CREATE, guests: ['Sam'] });
    await chat.asOtherAccount('one');
    await chat.asOtherAccount('two');
    clock.advance(16 * 60_000);
    const log = () => readFileSync(layout(home).log, 'utf8');
    expect(log()).not.toContain('"expired"');
    running.tick();
    expect(log()).toContain('"decision":"expired"');
    expect(log()).toContain('"rule":"strangers"');
  });

  test('the interval is set and runs the tick', async () => {
    init(home, clock);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const chat = new FakeChat({ clock });
    await startWithCalendar(chat);
    await chat.asOtherAccount('one');
    await chat.asOtherAccount('two');
    clock.advance(61_000);
    const log = () => readFileSync(layout(home).log, 'utf8');
    expect(log()).not.toContain('"rule":"strangers"');
    vi.advanceTimersByTime(1000);
    expect(log()).toContain('"rule":"strangers"');
  });
});

describe('one gate per home', SLOW, () => {
  test('a second one refuses to start, and the first goes on', async () => {
    init(home, clock);
    const running = await start();
    await expect(start()).rejects.toThrow('already running');
    expect(await ask(running.socketPath, 'get_policy')).toMatchObject({ status: 'ok' });
  });

  test('after a clean end the next one starts', async () => {
    init(home, clock);
    await (await start()).close();
    gates.length = 0;
    expect(existsSync(layout(home).socket)).toBe(false);
    await start();
  });

  test('a start that fails leaves no lock', async () => {
    init(home, clock);
    writeFileSync(join(home, 'state/id'), 'damaged');
    await expect(start()).rejects.toThrow('cannot start');
    init(home, clock);
    await expect(start()).rejects.toThrow('cannot start');
  });

  test('a lock of a process number that was given out again does not block', () => {
    init(home, clock);
    const state = join(home, 'state');
    writeFileSync(join(state, 'lock.4'), '1 another-boot 1');
    lockHome(state)();
    expect(readdirSync(state).filter((name) => name.startsWith('lock'))).toEqual(['lock.5']);
    writeFileSync(join(state, 'lock.6'), '');
    lockHome(state)();
  });

  test('a rival that takes the next lock first wins', async () => {
    init(home, clock);
    const state = join(home, 'state');
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(linkSync).mockImplementationOnce((from, to) => {
      writeFileSync(to, 'the rival');
      fs.linkSync(from, to);
    });
    expect(() => lockHome(state)).toThrow('already running');
    expect(readFileSync(join(state, 'lock.1'), 'utf8')).toBe('the rival');
    expect(readdirSync(state).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  test('a lock that cannot be released is said in one line, and the next start works', async () => {
    init(home, clock);
    const running = await start();
    const state = layout(home).folders.state;
    renameSync(state, `${state}-away`);
    said.length = 0;
    await running.close();
    gates.length = 0;
    expect(said).toEqual([expect.stringContaining('could not be released (ENOENT)')]);
    renameSync(`${state}-away`, state);
    await start();
  });

  const env = () => ({ ...process.env, INKY_HOME: home });
  function run(command: string): { child: ChildProcess; output: () => string } {
    const child = spawn(process.execPath, [main, command], { env: env() });
    children.push(child);
    let output = '';
    child.stdout!.on('data', (chunk) => (output += chunk));
    child.stderr!.on('data', (chunk) => (output += chunk));
    return { child, output: () => output };
  }
  /**
   * Waits until the gate says that it runs, and then answers a request. An answer also shows that
   * the process has gone on to what follows the start, where it takes over the signals that end it.
   */
  async function started({ child, output }: { child: ChildProcess; output: () => string }) {
    await new Promise<void>((resolve, reject) => {
      const look = () => output().includes('The gate is running') && settle(resolve);
      const gone = () => settle(() => reject(new Error(`the gate ended: ${output()}`)));
      const late = setTimeout(
        () => settle(() => reject(new Error(`the gate did not start: ${output()}`))),
        READY_MS,
      );
      const settle = (then: () => void) => {
        clearTimeout(late);
        child.stdout!.off('data', look);
        child.stderr!.off('data', look);
        child.off('close', gone);
        then();
      };
      // After the listeners that collect the output, which are there already.
      child.stdout!.on('data', look);
      child.stderr!.on('data', look);
      child.on('close', gone);
      look();
    });
    await ask(layout(home).socket, 'get_policy');
  }
  const ended = (child: ChildProcess) => new Promise((resolve) => child.once('exit', resolve));

  const real = (script: string): { child: ChildProcess; output: () => string } => {
    const child = spawn('sh', ['-c', script, process.execPath, main], { env: env() });
    children.push(child);
    let output = '';
    child.stdout!.on('data', (chunk) => (output += chunk));
    child.stderr!.on('data', (chunk) => (output += chunk));
    return { child, output: () => output };
  };

  test('the real process keeps what it makes from others, whatever it was started with', async () => {
    init(home, clock);
    const gate = real('umask 000; exec "$0" "$1" gate');
    await started(gate);
    expect(readFileSync(`/proc/${gate.child.pid}/status`, 'utf8')).toMatch(/^Umask:\t0077$/m);
  });

  test('the real process ends cleanly when its lock cannot be released', async () => {
    init(home, clock);
    const gate = real('exec "$0" "$1" gate');
    await started(gate);
    const state = layout(home).folders.state;
    renameSync(state, `${state}-away`);
    const exit = ended(gate.child);
    gate.child.kill('SIGTERM');
    expect(await exit).toBe(0);
    expect(gate.output()).toContain('could not be released');
    expect(gate.output()).not.toMatch(/^\s+at /m);
    renameSync(`${state}-away`, state);
    await started(real('exec "$0" "$1" gate'));
  });

  test('the real process: init, gate, relay, a second gate, a crash, a restart', async () => {
    const setup = run('init');
    expect(await ended(setup.child)).toBe(0);
    const first = run('gate');
    await started(first);
    expect(mode(layout(home).socket)).toBe('600');

    const client = new Client({ name: 'assistant', version: '1' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [layout(home).relay],
      }),
    );
    expect((await client.listTools()).tools).toHaveLength(8);
    const result = await client.callTool({ name: 'get_policy', arguments: {} });
    expect((result.content as { text: string }[])[0]!.text).toContain('"status":"ok"');
    await client.close();

    const second = run('gate');
    expect(await ended(second.child)).toBe(1);
    expect(second.output()).toContain('already running');

    const crashed = ended(first.child);
    first.child.kill('SIGKILL');
    await crashed;
    expect(existsSync(layout(home).socket)).toBe(true);
    const third = run('gate');
    await started(third);
    expect(await ask(layout(home).socket, 'get_policy')).toMatchObject({ status: 'ok' });
    const clean = ended(third.child);
    third.child.kill('SIGTERM');
    expect(await clean).toBe(0);
    expect(existsSync(layout(home).socket)).toBe(false);
  });
});
