// The gate process (plan section 2). `init` sets up INKY_HOME; `gate` runs the gate. This file
// reads INKY_HOME, wires the parts and owns the files of the process. It never touches the calendar.
//
//   $INKY_HOME/config/   policy.yaml, settings.yaml    written by the owner, read by the gate
//                        instructions.md               the assistant's; the gate never reads it
//   $INKY_HOME/state/    id, stop.json, undo.json, limit.json, actions.jsonl, telegram.json,
//                        lock.N                        the gate only
//   $INKY_HOME/run/      inky.sock, relay.js           all the assistant gets, with config/
//   $INKY_HOME/control/  stop.sock                     never mounted in a container

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { faultReporter } from './chat/faults.ts';
import { TelegramChat } from './chat/telegram.ts';
import { CalendarGuard } from './gate/calendar-guard.ts';
import { ChatRoute } from './gate/chat.ts';
import { connectGate, type Connector } from './gate/connect.ts';
import { countPathBeside, createCount } from './gate/limit.ts';
import { assistantApi } from './gate/gate.ts';
import { ActionLog, assertRuntimeLocation, LogError } from './gate/log.ts';
import { loadPolicy } from './gate/policy.ts';
import { lastValidUser, loadSettings } from './gate/settings.ts';
import { createState, StopState } from './gate/stop.ts';
import { serveAssistant } from './server/mcp.ts';
import { serveStop, type StopServer } from './server/stop-socket.ts';
import type { ChatPort, Clock } from './types.ts';

const TICK_MS = 1000;
/** How long a close waits for what is under way. With what follows it, under 5 seconds. */
const CLOSE_WAIT_MS = 4000;
/** How often the console is told again about the same fault of the log, at most. */
const LOG_FAULT_MS = 60_000;
/** The longest path of a Unix socket on Linux. A longer one could be cut short without a word. */
const MAX_SOCKET_PATH = 107;

const shippedFile = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

const realClock: Clock = {
  now: () => new Date(),
  monotonicMs: () => performance.now(),
};

export function homeFrom(env: NodeJS.ProcessEnv): string {
  const home = env['INKY_HOME'] || join(homedir(), '.inky');
  if (!isAbsolute(home)) throw new Error('INKY_HOME must be a full path, from "/"');
  return home;
}

export function layout(home: string) {
  const [config, state, run, control] = ['config', 'state', 'run', 'control'].map((name) =>
    join(home, name),
  ) as [string, string, string, string];
  return {
    home,
    folders: { config, state, run, control },
    policy: join(config, 'policy.yaml'),
    settings: join(config, 'settings.yaml'),
    stop: join(state, 'stop.json'),
    undo: join(state, 'undo.json'),
    limit: countPathBeside(join(state, 'undo.json')),
    log: join(state, 'actions.jsonl'),
    socket: join(run, 'inky.sock'),
    relay: join(run, 'relay.js'),
    stopSocket: join(control, 'stop.sock'),
    chatOffset: join(state, 'telegram.json'),
  };
}

type Layout = ReturnType<typeof layout>;

/** Refuses a home, or a folder of it that is a link, inside the repository (R6.6). */
function checkLocations({ home, folders }: Layout): void {
  for (const folder of [home, ...Object.values(folders)]) assertRuntimeLocation(folder);
}

/** True if it was made now. Either way only its owner can enter it. */
function ownFolder(path: string): boolean {
  let made = true;
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    made = false;
  }
  chmodSync(path, 0o700);
  return made;
}

/**
 * Copies a file so that it appears whole or not at all, also on a full disk. False, changing
 * nothing, if there is one already.
 */
function createFile(from: string, to: string): boolean {
  const temporary = `${to}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, readFileSync(from), { flag: 'wx', mode: 0o600, flush: true });
    // Unlike a rename, this never replaces a file.
    linkSync(temporary, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

/**
 * First setup. It never overwrites anything, so it can be run again. The stop state and the count
 * of changes are made only together with their folder: a missing stop state later means stopped, a
 * missing count that every change is asked, and a second run must not undo either.
 */
export function init(home: string, clock: Clock = realClock): string[] {
  const paths = layout(home);
  checkLocations(paths);
  // A home that is there already keeps its permissions: it may hold more than Inky's folders.
  if (mkdirSync(home, { recursive: true, mode: 0o700 }) !== undefined) chmodSync(home, 0o700);
  const { config, state, run, control } = paths.folders;
  for (const folder of [config, run, control]) ownFolder(folder);

  const lines = [`Inky's folder: ${home}`];
  const copy = (from: string, to: string) => {
    const made = !lstatSync(to, { throwIfNoEntry: false }) && createFile(shippedFile(from), to);
    lines.push(made ? `Created ${to}` : `Kept the existing ${to}`);
  };
  copy('policy.yaml', paths.policy);
  copy('config.example/settings.example.yaml', paths.settings);
  copy('nanoclaw/relay.js', paths.relay);
  copy('nanoclaw/instructions.md', join(config, 'instructions.md'));

  if (ownFolder(state)) {
    try {
      createState(paths.stop, clock);
      createCount(paths.limit, clock);
    } catch (error) {
      // Left there, it would count as set up, and a second run could not repair it. It was made
      // just now, so it holds nothing else.
      rmSync(state, { recursive: true, force: true });
      throw error;
    }
    lines.push(`Created the state in ${state}`);
  } else {
    lines.push(`Kept the existing state in ${state}`);
  }
  lines.push(`Now put your own chat ID, time zone and guests in ${paths.settings}`);
  return lines;
}

// One gate per home. A lock is a file `lock.N` that names its process; the highest N counts. A
// new one is only ever made with the next number, by one process alone, so two that find the same
// dead owner cannot both take over.

const LOCK = /^lock\.(\d+)$/;
/** The locks this process holds now. */
const held = new Set<string>();

/** Tells one process from another, also after its number was given out again. */
function identity(pid: number): string | undefined {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The name of the program, in brackets, may hold spaces. After it: state, ..., start time.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? undefined : `${pid} ${boot} ${fields[19]}`;
  } catch {
    return undefined;
  }
}

/** Returns what releases the lock. Throws if another gate holds it. */
export function lockHome(state: string): () => void {
  const numbers = readdirSync(state)
    .flatMap((name) => LOCK.exec(name)?.[1] ?? [])
    .map(Number)
    .sort((a, b) => b - a);
  const inUse = () => new Error(`Another Inky gate is already running on this folder: ${state}`);
  const [highest = 0] = numbers;
  if (highest > 0) {
    const file = join(state, `lock.${highest}`);
    const owner = readFileSync(file, 'utf8');
    const pid = Number(owner.split(' ')[0]);
    const ours = pid === process.pid;
    if (ours ? held.has(file) : Number.isInteger(pid) && pid > 0 && identity(pid) === owner) {
      throw inUse();
    }
  }

  const mine = identity(process.pid);
  if (mine === undefined) throw new Error('Inky needs /proc to run: use Linux or WSL2');
  const file = join(state, `lock.${highest + 1}`);
  const temporary = join(state, `lock-${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(fd, mine);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    // Fails if the name is taken, and the file is whole the moment it is there.
    linkSync(temporary, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw inUse();
    throw error;
  } finally {
    unlinkSync(temporary);
  }
  held.add(file);
  for (const number of numbers) unlinkSync(join(state, `lock.${number}`));
  return () => {
    // The file stays, so that numbers only ever grow. It no longer names a process.
    const released = join(state, `lock-${randomUUID()}.tmp`);
    held.delete(file);
    try {
      writeFileSync(released, 'released', { flag: 'wx', mode: 0o600 });
      renameSync(released, file);
    } catch (error) {
      rmSync(released, { force: true });
      throw error;
    }
  };
}

/** The log, telling the owner on the console why it failed. The assistant is only told that it did. */
function reportingLog(real: ActionLog, clock: Clock, say: (line: string) => void) {
  let last: { text: string; at: number } | undefined;
  return {
    write(entry: Parameters<ActionLog['write']>[0]): void {
      try {
        real.write(entry);
        last = undefined;
      } catch (error) {
        // The messages of these errors never repeat a value of an entry.
        const { message, cause } = error as LogError;
        const why = cause instanceof Error ? ` (${cause.message})` : '';
        const text = `The action log cannot be written, so actions are refused: ${message}${why}`;
        const now = clock.monotonicMs();
        if (!last || last.text !== text || now - last.at >= LOG_FAULT_MS) {
          last = { text, at: now };
          say(text);
        }
        throw error;
      }
    },
  };
}

export type RunningGate = {
  socketPath: string;
  /** What the interval does. Tests with their own clock call it. */
  tick(): void;
  /** Resolves when everything that chat messages started has finished. */
  idle(): Promise<void>;
  /**
   * Takes and sends nothing more, lets what is under way end, be logged and be told, and releases
   * the folder. It gives up waiting after `CLOSE_WAIT_MS`. Again, it is the same close.
   */
  close(): Promise<void>;
};

export type GateOptions = {
  home: string;
  clock?: Clock;
  /** Tests only: a fake calendar. With one, Google is never used. */
  connector?: Connector;
  /**
   * Tests only: the port of a fake Google server on this computer. Nothing the owner or the
   * assistant can write sets it, and it cannot name another host.
   */
  googleTestPort?: number;
  /** Tests only: a fake chat. With one, Telegram is never used. */
  chat?: ChatPort;
  /** The token of the gate's Telegram bot. Without one, or with an empty one, there is no chat. */
  telegramToken?: string;
  /** Tests only: the port of a fake Telegram server, as `googleTestPort` is for Google. */
  telegramTestPort?: number;
  /** The console. */
  say?: (line: string) => void;
};

/** The gate's Telegram chat, as its chat port. */
function telegramChat(
  token: string,
  paths: Layout,
  onFault: ReturnType<typeof faultReporter>,
  testPort: number | undefined,
) {
  // Read anew each time. While the file is broken, the last valid one serves.
  const chatId = () => {
    const loaded = loadSettings(paths.settings);
    return (loaded.ok ? loaded.settings.user : lastValidUser(paths.settings))?.chatId;
  };
  let telegram: TelegramChat;
  try {
    telegram = new TelegramChat({ token, chatId, offsetPath: paths.chatOffset, onFault, testPort });
  } catch {
    // Without the error, so that nothing of the token can come with it.
    throw new Error(
      'TELEGRAM_BOT_TOKEN is not a Telegram bot token. Copy it again from @BotFather, with nothing before or after it, or leave it out.',
    );
  }
  let closing = false;
  const port: ChatPort = {
    send: (text) => telegram.send(text),
    // Once closing, a message is never done with. The adapter then asks for no more, and as this
    // one is not confirmed, a "stop" comes again at the next start.
    onMessage: (handler) =>
      telegram.onMessage((message) => (closing ? new Promise(() => {}) : handler(message))),
  };
  return { port, stopTaking: () => void (closing = true), close: () => telegram.close() };
}

export async function startGate(options: GateOptions): Promise<RunningGate> {
  const { home, clock = realClock, connector, googleTestPort } = options;
  const { telegramToken, telegramTestPort } = options;
  const say = options.say ?? ((line: string) => console.error(line));
  const paths = layout(home);
  checkLocations(paths);
  if (!existsSync(paths.folders.state)) {
    throw new Error(`Inky is not set up in ${home}. Run "pnpm run init" first.`);
  }
  for (const socket of [paths.socket, paths.stopSocket]) {
    if (Buffer.byteLength(socket) > MAX_SOCKET_PATH) {
      throw new Error(`The path of INKY_HOME is too long for a socket: ${socket}`);
    }
  }
  for (const folder of Object.values(paths.folders)) ownFolder(folder);
  const release = lockHome(paths.folders.state);
  let telegram: ReturnType<typeof telegramChat> | undefined;
  let stopSocket: StopServer | undefined;

  try {
    if (!options.chat && telegramToken) {
      telegram = telegramChat(telegramToken, paths, faultReporter(clock, say), telegramTestPort);
    }
    const chat = options.chat ?? telegram?.port;
    const log = reportingLog(new ActionLog(paths.log, clock), clock, say);
    const guard = new CalendarGuard(new StopState(paths.stop, clock));
    const config = { policyPath: paths.policy, settingsPath: paths.settings };
    const gate = connectGate({
      clock,
      log,
      guard,
      config,
      undoPath: paths.undo,
      connector,
      chat: chat !== undefined,
      googleTestPort,
    });
    const route =
      chat && new ChatRoute({ gate, port: chat, clock, log, settingsPath: paths.settings });
    // Left by a gate that did not end cleanly. The lock says that no other gate is using them.
    for (const socket of [paths.stopSocket, paths.socket]) {
      if (lstatSync(socket, { throwIfNoEntry: false })) unlinkSync(socket);
    }
    stopSocket = await serveStop(paths.stopSocket, () =>
      route ? route.stopFromRelay() : gate.stop('relay').saved,
    );
    const server = await serveAssistant(assistantApi(gate), paths.socket);

    const policy = loadPolicy(paths.policy);
    if (!policy.ok) say(`The policy is invalid (${policy.reason}): everything is refused.`);
    const settings = loadSettings(paths.settings);
    if (!settings.ok) say(`The settings are invalid (${settings.reason}): everything is refused.`);
    if (!gate.calendarConnected) {
      say('No calendar is connected: every calendar operation is refused.');
    }
    if (!chat) {
      say(
        'No chat is connected (no TELEGRAM_BOT_TOKEN): nothing that needs your approval can run, "start" cannot be sent, and "stop" only through control/stop.sock.',
      );
    }
    if (gate.stopped) say('Inky is stopped.');
    say(`The gate is running. The assistant's socket: ${paths.socket}`);

    const tick = () => {
      gate.tick();
      if (route) route.tick();
      else gate.retryStopSave();
    };
    const timer = setInterval(tick, TICK_MS);
    const close = async () => {
      clearInterval(timer);
      telegram?.stopTaking();
      route?.close();
      const served = server.close();
      // A write under way ends here, as unknown.
      gate.close();
      const ended = async () => {
        await served;
        await gate.idle();
        await route?.idle();
      };
      if (!(await endsWithin(ended(), CLOSE_WAIT_MS))) {
        say('Inky ends before all it had begun has finished. Check your calendar and the log.');
      }
      // Last, so that a "stop" is taken and what is under way is told until then.
      await Promise.all([stopSocket?.close(), telegram?.close()]);
      try {
        release();
      } catch (error) {
        // A full or read-only disk. The lock names a process that is ending, so it blocks nothing.
        const { code } = error as NodeJS.ErrnoException;
        say(`The lock could not be released (${code}). The next start takes it over.`);
      }
    };
    let closing: Promise<void> | undefined;
    return {
      socketPath: paths.socket,
      tick,
      idle: async () => route?.idle(),
      close: () => (closing ??= close()),
    };
  } catch (error) {
    await Promise.all([stopSocket?.close(), telegram?.close()]);
    try {
      release();
    } catch {
      // The error that led here is the one to report. The lock blocks nothing once this ends.
    }
    throw error;
  }
}

/** False if the time passed first. */
async function endsWithin(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(resolve, ms, false)));
  try {
    return await Promise.race([work.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Closes the gate and ends the process on SIGINT or SIGTERM. Further signals change nothing. */
export function endOnSignals(running: RunningGate): void {
  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    void running.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  // Not `once`: without a handler, a second signal would end the process at once.
  process.on('SIGINT', end);
  process.on('SIGTERM', end);
}

async function main(command: string | undefined): Promise<void> {
  // Whatever is created is for the owner only, the socket from its first moment.
  process.umask(0o077);
  const home = homeFrom(process.env);
  if (command === 'init') {
    for (const line of init(home)) console.log(line);
  } else if (command === 'gate') {
    const telegramToken = process.env['TELEGRAM_BOT_TOKEN'];
    // So that nothing else in this process gets it.
    delete process.env['TELEGRAM_BOT_TOKEN'];
    endOnSignals(await startGate({ home, telegramToken }));
  } else {
    throw new Error('use "init" or "gate"');
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2]).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Inky could not start.');
    process.exitCode = 1;
  });
}
