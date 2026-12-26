// Blocks every network address except loopback and Unix sockets (R9.4). An attempt throws, and
// is also written to a file so that the test fails even if the code under test swallows the error.
//
// Loaded by Vitest as a setup file, and by Node processes that tests start, through NODE_OPTIONS.
// Programs that are not Node, processes given a fresh environment, and worker threads started
// from a string with `eval` are not covered.
import { randomUUID } from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import workerThreads from 'node:worker_threads';

const inTestWorker = '__vitest_worker__' in globalThis;

// A test worker starts its own file. Processes and threads it starts add to that file.
if (inTestWorker || !process.env.INKY_NET_LOG) {
  process.env.INKY_NET_LOG = join(tmpdir(), `inky-net-${randomUUID()}.log`);
}
// Kept on globalThis because this file can be loaded twice in one process (preload, then setup
// file), and the patches made by the first load must follow the second.
const shared = globalThis as { inkyNetLog?: string; inkyNetPatched?: boolean };
shared.inkyNetLog = process.env.INKY_NET_LOG;
const logFile = () => shared.inkyNetLog!;

/** Returns the blocked attempts so far and forgets them. Only tests of this guard need it. */
export function takeViolations(): string[] {
  let text: string;
  try {
    text = readFileSync(logFile(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  rmSync(logFile());
  return text.split('\n').filter(Boolean);
}

function blocked(what: string): Error {
  appendFileSync(logFile(), `${what.replaceAll('\n', ' ')}\n`);
  return new Error(`network blocked in tests: ${what}`);
}

const loopback = new net.BlockList();
loopback.addSubnet('127.0.0.0', 8);
loopback.addAddress('::1', 'ipv6');

function isLocal(host: string): boolean {
  if (host.toLowerCase() === 'localhost') return true;
  const family = net.isIP(host);
  return family !== 0 && loopback.check(host, family === 6 ? 'ipv6' : 'ipv4');
}

type AnyFunction = (this: any, ...args: any[]) => any;

function patch(target: object, name: string, wrap: (original: AnyFunction) => AnyFunction): void {
  const record = target as Record<string, AnyFunction>;
  if (typeof record[name] === 'function') record[name] = wrap(record[name]);
}

/** The remote host of a `socket.connect` call, or null for a Unix socket. */
function tcpHost(args: any[]): string | null {
  // net.connect passes its already-parsed arguments as one array.
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  if (typeof first === 'object' && first !== null) {
    return first.path ? null : String(first.host || 'localhost');
  }
  if (typeof first === 'string' && !(Number(first) >= 0)) return null;
  return typeof second === 'string' ? second : 'localhost';
}

function install(): void {
  // Removing the variables below is too late for a process that already uses a proxy.
  const flags = [...process.execArgv, process.env.NODE_OPTIONS ?? ''].join(' ');
  if (process.env.NODE_USE_ENV_PROXY || flags.includes('--use-env-proxy')) {
    throw new Error('run tests without NODE_USE_ENV_PROXY or --use-env-proxy');
  }

  patch(
    net.Socket.prototype,
    'connect',
    (original) =>
      function (...args) {
        const host = tcpHost(args);
        if (host === null || isLocal(host)) return original.apply(this, args);
        const error = blocked(`tcp ${host}`);
        // Fail the way a real connection does, so clients report it instead of crashing.
        process.nextTick(() => this.destroy(error));
        return this;
      },
  );

  patch(
    dgram.Socket.prototype,
    'connect',
    (original) =>
      function (port, address, ...rest) {
        if (typeof address === 'string' && !isLocal(address)) throw blocked(`udp ${address}`);
        return original.call(this, port, address, ...rest);
      },
  );
  patch(
    dgram.Socket.prototype,
    'send',
    (original) =>
      function (...args) {
        // send(message, [offset, length,] [port,] [address,] [callback])
        const address = args.slice(1).findLast((arg) => typeof arg === 'string');
        if (address !== undefined && !isLocal(address)) throw blocked(`udp ${address}`);
        return original.apply(this, args);
      },
  );

  // Name lookups reach a DNS server without opening a socket in JavaScript.
  const queries = [
    'lookup',
    'lookupService',
    'resolve',
    'resolve4',
    'resolve6',
    'resolveAny',
    'resolveCaa',
    'resolveCname',
    'resolveMx',
    'resolveNaptr',
    'resolveNs',
    'resolvePtr',
    'resolveSoa',
    'resolveSrv',
    'resolveTxt',
    'reverse',
  ];
  const resolvers = [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype];
  for (const target of resolvers) {
    for (const name of queries) {
      patch(
        target,
        name,
        (original) =>
          function (host, ...rest) {
            // Looking up an address that is already numeric sends nothing.
            const harmless = !host || isLocal(host) || (name === 'lookup' && net.isIP(host) !== 0);
            if (harmless) return original.call(this, host, ...rest);
            const error = blocked(`dns ${host}`);
            if (target === dns.promises || target === dns.promises.Resolver.prototype) {
              return Promise.reject(error);
            }
            throw error;
          },
      );
    }
  }
  // A proxy on loopback would carry requests out, so no test may know of one.
  for (const name of Object.keys(process.env)) {
    if (/(^|_)(https?|all)_proxy$/i.test(name) || name === 'NODE_USE_ENV_PROXY') {
      delete process.env[name];
    }
  }

  const preload = `--import=${import.meta.url}`;

  // Worker threads do not read NODE_OPTIONS. Node runs this for file and URL workers.
  workerThreads.Worker = class extends workerThreads.Worker {
    constructor(script: string | URL, options: workerThreads.WorkerOptions = {}) {
      super(script, { ...options, execArgv: [...(options.execArgv ?? process.execArgv), preload] });
    }
  };
  syncBuiltinESMExports();

  if (!process.env.NODE_OPTIONS?.includes(preload)) {
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} ${preload}`.trim();
  }
}

if (!shared.inkyNetPatched) {
  shared.inkyNetPatched = true;
  install();
}

if (inTestWorker) {
  const { afterAll, afterEach } = await import('vitest');
  const check = () => {
    const attempts = takeViolations();
    if (attempts.length > 0) {
      throw new Error(`network attempt blocked in tests: ${attempts.join(', ')}`);
    }
  };
  afterEach(check);
  // Catches attempts made while loading the file or after the last test.
  afterAll(check);
}
