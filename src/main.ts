// The gate process (plan section 2). `init` sets up INKY_HOME; `gate` runs the gate. This file
// reads INKY_HOME, wires the parts and owns the files of the process. It never touches the calendar
// or the mailbox.
//
//   $INKY_HOME/config/   policy.yaml, settings.yaml    written by the owner, read by the gate
//                        instructions.md               the assistant's; the gate never reads it
//   $INKY_HOME/state/    id, stop.json, undo.json, limit.json, actions.jsonl, telegram.json,
//                        summary.json, lock.N          the gate only
//                        mail-secrets                  written by `mail-secrets`, read by the gate
//                        nanoclaw.json                 written by `confirm`, read by the gate
//   $INKY_HOME/run/      inky.sock, relay.js           all the assistant gets, with config/
//   $INKY_HOME/control/  stop.sock, page-link          never mounted in a container

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { faultReporter } from './chat/faults.ts';
import { TelegramChat } from './chat/telegram.ts';
import { CalendarGuard } from './gate/calendar-guard.ts';
import { ChatRoute } from './gate/chat.ts';
import { connectGate, type Connector } from './gate/connect.ts';
import { Daily, unpermitted } from './gate/daily.ts';
import { countPathBeside, createCount } from './gate/limit.ts';
import { assistantApi } from './gate/gate.ts';
import { ActionLog, assertRuntimeLocation, LogError } from './gate/log.ts';
import { Sender, unpermitted as unpermittedMessages } from './gate/outbox.ts';
import { pageApi } from './gate/page.ts';
import { loadPolicy } from './gate/policy.ts';
import { loadSettings, userOf } from './gate/settings.ts';
import { createState, StopState } from './gate/stop.ts';
import { lockHome } from './home-lock.ts';
import {
  hasSecrets,
  isSecret,
  saveSecrets,
  SECRET_NAMES,
  secretsFile,
  type MailSecrets,
} from './mail/secrets.ts';
import { claim, newLink } from './page-link.ts';
import { serveAssistant } from './server/mcp.ts';
import { serveStop, type StopServer } from './server/stop-socket.ts';
import { check } from './tool-limit/check.ts';
import { confirm } from './tool-limit/confirm.ts';
import { Notices } from './tool-limit/notices.ts';
import type { Look, Verdict } from './tool-limit/types.ts';
import { Watch } from './tool-limit/watch.ts';
import type { ChatPort, Clock } from './types.ts';
import { pageAddress, serveWeb } from './web/server.ts';
import type { PageApi } from './web/types.ts';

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
    summaryDates: join(state, 'summary.json'),
    nanoclaw: join(state, 'nanoclaw.json'),
    pageLink: join(control, 'page-link'),
  };
}

type Layout = ReturnType<typeof layout>;

/** Refuses a home, or a folder of it that is a link, inside the repository (R6.6). */
function checkLocations({ home, folders }: Layout): void {
  for (const folder of [home, ...Object.values(folders)]) assertRuntimeLocation(folder);
}

function assertSetUp(paths: Layout): void {
  checkLocations(paths);
  if (!existsSync(paths.folders.state)) {
    throw new Error(`Inky is not set up in ${paths.home}. Run "pnpm run init" first.`);
  }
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
      // The setup is no "start": nothing that came due before it counts as stopped.
      createState(paths.stop, clock, new Date(0));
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

/** The log, telling the owner on the console why it failed. The assistant is only told that it did. */
function reportingLog(real: ActionLog, clock: Clock, say: (line: string) => void) {
  let last: { text: string; at: number } | undefined;
  return {
    /** True if the last entry could not be written. */
    failing: () => last !== undefined,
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

/** A change in what the looks at NanoClaw's code find (R34.6). */
function logFinding(log: Pick<ActionLog, 'write'>, found: Verdict): void {
  const inPlace = found.result === 'in_place';
  try {
    log.write({
      action: 'tool_limit',
      decision: inPlace ? 'allow' : 'refuse',
      rule: inPlace ? found.result : `${found.result}:${found.reason}`,
      actionId: randomUUID(),
    });
  } catch {
    // The console has been told. Whether a request is refused does not depend on this entry.
  }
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
  /** Tests only: what a look at NanoClaw's code finds, in place of the real look at its files. */
  toolLimit?: Look;
  /** Tests only: a fake chat. With one, Telegram is never used. */
  chat?: ChatPort;
  /** The token of the gate's Telegram bot. Without one, or with an empty one, there is no chat. */
  telegramToken?: string;
  /** Tests only: the port of a fake Telegram server, as `googleTestPort` is for Google. */
  telegramTestPort?: number;
  /** The console. */
  say?: (line: string) => void;
  /** Tests only: what the web page shows, in place of the gate's own view. */
  page?: PageApi;
  /** Tests only: the folder of the page's files, in place of web/. */
  pageFolder?: string;
  /** Tests only: a key folder of their own, in place of the one in the home folder. */
  keyFolder?: string;
  /** Tests only: the ports of fake mail servers, as `googleTestPort` is for Google. */
  mailTestPorts?: { gmail: number; reader: number };
};

/** Where the key of the sealed mail files is: outside Inky's folder. */
const userKeyFolder = () => join(homedir(), '.config', 'inky');

/** What a browser may get without signing in: by path, the file of web/ and its type. */
const PAGE_FILES = [
  ['/', 'index.html', 'text/html'],
  ['/app.js', 'app.js', 'text/javascript'],
  ['/view.js', 'view.js', 'text/javascript'],
  ['/draw.js', 'draw.js', 'text/javascript'],
  ['/style.css', 'style.css', 'text/css'],
  ['/icon.svg', 'icon.svg', 'image/svg+xml'],
] as const;

/** The web page, if its owner switched it on. Whatever goes wrong with it, the gate goes on. */
async function startPage(
  paths: Layout,
  { pageFolder = shippedFile('web') }: GateOptions,
  page: PageApi,
  clock: Clock,
  say: (line: string) => void,
) {
  try {
    // A link from before this start signs nobody in.
    rmSync(paths.pageLink, { force: true });
  } catch {
    // What cannot be removed cannot be used either: a link is removed before it counts.
  }
  const settings = loadSettings(paths.settings);
  const port = settings.ok ? settings.settings.webPage?.port : undefined;
  if (port === undefined) {
    say('The web page is off.');
    return undefined;
  }
  try {
    const files = PAGE_FILES.map(([path, name, type]) => {
      const body = readFileSync(join(pageFolder, name));
      return [path, { type: `${type}; charset=utf-8`, body }] as const;
    });
    const web = await serveWeb({
      port,
      page,
      claim: (token) => claim(paths.pageLink, token, clock),
      files: new Map(files),
      clock,
      failed: () => say('The web page failed. The gate goes on.'),
    });
    say(`The web page is on at ${pageAddress(port)}. For a link: pnpm run page-link`);
    return web;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    say(`The web page could not start (${code}). The gate goes on without it.`);
    return undefined;
  }
}

/** The gate's Telegram chat, as its chat port. */
function telegramChat(
  token: string,
  paths: Layout,
  onFault: ReturnType<typeof faultReporter>,
  testPort: number | undefined,
) {
  // Read anew each time.
  const chatId = () => userOf(loadSettings(paths.settings), paths.settings)?.chatId;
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
  assertSetUp(paths);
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
    const watch = new Watch({
      look: options.toolLimit ?? check({ recordPath: paths.nanoclaw }),
      clock,
      changed: (found) => {
        logFinding(log, found);
        notices.changed(found);
      },
    });
    const gate = connectGate({
      clock,
      log,
      guard,
      config,
      undoPath: paths.undo,
      toolLimit: async () => {
        const found = await watch.check();
        if (found.result !== 'in_place') notices.refused();
        return found;
      },
      connector,
      chat: chat !== undefined,
      googleTestPort,
      keyFolder: options.keyFolder ?? userKeyFolder(),
      say,
      mailTestPorts: options.mailTestPorts,
    });
    const route =
      chat &&
      new ChatRoute({
        gate,
        port: chat,
        clock,
        log,
        settingsPath: paths.settings,
        note: (): string | undefined => notices.line(),
      });
    // Made after what calls it, which is only once a look has ended or a message has come.
    const notices = new Notices({
      last: () => watch.last,
      clock,
      window: say,
      chat: route && ((text) => route.say(text)),
    });
    const job = gate.daily();
    const daily =
      route &&
      job &&
      new Daily({
        clock,
        job,
        route,
        guard,
        log,
        config,
        datePath: paths.summaryDates,
        say,
      });
    const outbox = gate.outbox();
    const sender = route && outbox && new Sender({ clock, outbox, route, guard, log, config });
    const coming = gate.coming();
    const watcher =
      route && coming && new Sender({ clock, ...coming, route, guard, log, config, say });
    // Left by a gate that did not end cleanly. The lock says that no other gate is using them.
    for (const socket of [paths.stopSocket, paths.socket]) {
      if (lstatSync(socket, { throwIfNoEntry: false })) unlinkSync(socket);
    }
    stopSocket = await serveStop(paths.stopSocket, () =>
      route ? route.stopFromRelay() : gate.stop('relay').saved,
    );
    const server = await serveAssistant(assistantApi(gate), paths.socket, () => void watch.check());
    void watch.check();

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
    if (job && settings.ok) {
      const { summaryTime, timezone } = settings.settings;
      if (summaryTime === undefined) say('The morning summary is off.');
      else {
        say(`The morning summary is on, at ${summaryTime} (${timezone}).`);
        if (!policy.ok || unpermitted(policy.policy, job)) {
          say('The policy does not allow the morning summary, so none is sent.');
        }
        if (!chat) say('No chat is connected, so the morning summary cannot be sent.');
      }
    }
    const minutes = settings.ok ? settings.settings.eventReminderMinutes : undefined;
    if (coming && minutes !== undefined) {
      say(`Event reminders are on, ${minutes} minutes before the start.`);
      if (!policy.ok || unpermittedMessages(policy.policy, coming.outbox)) {
        say('The policy does not allow event reminders, so none is sent.');
      }
      if (!chat) say('No chat is connected, so event reminders cannot be sent.');
      if (!gate.calendarConnected) {
        say('No calendar is connected, so event reminders cannot be sent.');
      }
    }
    const reminders = settings.ok ? settings.settings.reminders : undefined;
    if (reminders !== undefined) say(`Reminders are ${reminders ? 'on' : 'off'}.`);
    if (gate.stopped) say('Inky is stopped.');
    const page =
      options.page ??
      pageApi({
        clock,
        gate,
        chat: route,
        config,
        logPath: paths.log,
        logFailing: log.failing,
        toolLimit: () => watch.last,
        stops: () => guard.state.generation,
      });
    const web = await startPage(paths, options, page, clock, say);
    say(`The gate is running. The assistant's socket: ${paths.socket}`);
    gate.begin();

    const tick = () => {
      gate.tick();
      if (route) route.tick();
      else gate.retryStopSave();
      daily?.tick();
      sender?.tick();
      watcher?.tick();
      watch.tick();
      notices.tick();
    };
    const timer = setInterval(tick, TICK_MS);
    const close = async () => {
      clearInterval(timer);
      telegram?.stopTaking();
      route?.close();
      const served = server.close();
      const paged = web?.close();
      daily?.close();
      sender?.close();
      watcher?.close();
      // Requests that wait for a look are refused.
      watch.close();
      // A write under way ends here, as unknown.
      gate.close();
      const ended = async () => {
        await served;
        await paged;
        await gate.idle();
        await route?.idle();
        await daily?.idle();
        await sender?.idle();
        await watcher?.idle();
        await notices.idle();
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
      idle: async () => {
        const senders = [sender?.idle(), watcher?.idle()];
        await Promise.all([route?.idle(), daily?.idle(), ...senders, notices.idle()]);
      },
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

/** Asks at the terminal itself, so that no answer can be piped in. */
async function askAtTerminal(question: string): Promise<string> {
  const terminal = openSync('/dev/tty', 'r+');
  try {
    writeSync(terminal, question);
    const line = Buffer.alloc(100);
    return line.toString('utf8', 0, readSync(terminal, line));
  } finally {
    closeSync(terminal);
  }
}

/** The terminal itself, so that nothing can be piped in. */
export type Terminal = {
  ask(question: string): Promise<string>;
  /** Asks each in turn. What is typed is not shown. */
  unseen(questions: string[]): Promise<string[]>;
};

/** What is typed is not shown: in raw mode the terminal echoes nothing. */
export async function typedUnseen(
  input: {
    iterator(options: { destroyOnReturn: boolean }): AsyncIterable<unknown>;
    setRawMode(on: boolean): unknown;
  },
  show: (text: string) => void,
  questions: string[],
): Promise<string[]> {
  const answers: string[] = [];
  let line = '';
  let last = '';
  const rest = [...questions];
  input.setRawMode(true);
  try {
    show(rest.shift()!);
    // Left open: a closed terminal could not be given its echo back.
    for await (const chunk of input.iterator({ destroyOnReturn: false })) {
      for (const key of String(chunk)) {
        const second = last === '\r' && key === '\n';
        last = key;
        if (second) continue;
        if (key === '\r' || key === '\n') {
          show('\r\n');
          answers.push(line);
          line = '';
          if (answers.length === questions.length) return answers;
          show(rest.shift()!);
        } else if (key === '\u0003' || key === '\u0004') {
          // Ctrl-C and Ctrl-D, which in raw mode are only characters.
          throw new Error('Broken off. Nothing was saved.');
        } else if (key === '\u007f' || key === '\b') line = line.slice(0, -1);
        else if (key === '\u0015') line = '';
        // No longer than tells that it is too long.
        else if (line.length <= 4096) {
          line += key;
          // What a terminal in bracketed-paste mode puts around a pasted text.
          if (key === '~') line = line.replace('\u001b[200~', '').replace('\u001b[201~', '');
        }
      }
    }
    throw new Error('The terminal closed. Nothing was saved.');
  } finally {
    input.setRawMode(false);
  }
}

const atTerminal: Terminal = {
  ask: askAtTerminal,
  async unseen(questions) {
    const output = openSync('/dev/tty', 'w');
    try {
      return await typedUnseen(process.stdin, (text) => writeSync(output, text), questions);
    } finally {
      process.stdin.pause();
      closeSync(output);
    }
  },
};

/** Asks for the sign-in to the mailbox and the key of the AI service, and saves them sealed. */
export async function mailSecrets(
  home: string,
  keyFolder: string,
  terminal: Terminal,
  say: (line: string) => void,
): Promise<void> {
  const paths = layout(home);
  assertSetUp(paths);
  const { state } = paths.folders;
  if (hasSecrets(state)) {
    const answer = await terminal.ask('Mail secrets are saved already. Replace them? (yes/no) ');
    if (answer.trim().toLowerCase() !== 'yes') return say('Kept the saved mail secrets.');
  }
  const names = Object.entries(SECRET_NAMES);
  const typed = await terminal.unseen(names.map(([, name]) => `${name}: `));
  const secrets = Object.fromEntries(
    names.map(([field, name], at) => {
      const value = typed.at(at)?.trim();
      if (!isSecret(value)) {
        throw new Error(
          `The ${name} is empty, too long, or has a character that no key or token has. Nothing was saved.`,
        );
      }
      return [field, value];
    }),
  ) as MailSecrets;
  saveSecrets(state, keyFolder, secrets);
  say(`Saved, sealed, in ${secretsFile(state)}. The key that opens it is in ${keyFolder}.`);
  say(
    `Restart Inky to use them. Mail is on only with a line "mail: { address: ... }" in ${paths.settings}.`,
  );
}

async function main([command, ...args]: string[]): Promise<void> {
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
  } else if (command === 'confirm') {
    // pnpm hands on the "--" that comes before the folder.
    const [nanoclaw = join(homedir(), 'nanoclaw'), ...more] = args.filter((one) => one !== '--');
    if (more.length > 0) throw new Error('Give one folder, in quotes if its name has spaces.');
    const paths = layout(home);
    assertSetUp(paths);
    const recorded = await confirm({
      nanoclaw,
      recordPath: paths.nanoclaw,
      clock: realClock,
      ask: askAtTerminal,
      say: (line) => console.log(line),
    });
    if (!recorded) process.exitCode = 1;
  } else if (command === 'mail-secrets') {
    // Not repeated: it may be a secret.
    if (args.some((one) => one !== '--')) {
      throw new Error('Give no arguments: the values are asked for, and typed unseen.');
    }
    // Before anything is asked: only a terminal can be kept from showing what is typed.
    if (!process.stdin.isTTY) {
      throw new Error('Type the values at a terminal: nothing can be piped in. Nothing was saved.');
    }
    await mailSecrets(home, userKeyFolder(), atTerminal, (line) => console.log(line));
  } else if (command === 'page-link') {
    const paths = layout(home);
    assertSetUp(paths);
    console.log(newLink(paths, realClock));
    console.log('It signs in one browser, once, within 5 minutes.');
  } else {
    throw new Error('use "init", "gate", "confirm", "mail-secrets" or "page-link"');
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Inky could not start.');
    process.exitCode = 1;
  });
}
