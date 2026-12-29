// For the tests of the client of Google's MCP servers: a fake server for each test, and the client
// on it.

import { inspect } from 'node:util';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { FakeCalendar } from '../../fakes/calendar.ts';
import { FakeClock } from '../../fakes/clock.ts';
import { FAKE_CREDENTIALS, FakeGoogleMcp } from '../../fakes/google-mcp.ts';
import { McpClient, type McpClientOptions } from '../../src/google/mcp.ts';
import { GoogleSignIn } from '../../src/google/signin.ts';

const TOOLS = ['list_events', 'get_event', 'create_event', 'update_event', 'delete_event'];
export const ARGS = { eventId: 'abc123', calendarId: 'primary', notificationLevel: 'NONE' };
export const OUTPUT = { id: 'abc123' };
export const READ = { writes: false, allowOnce: false };
export const WRITE = { writes: true, allowOnce: false };
export const ALLOWED = { writes: true, allowOnce: true };

export class Stop extends Error {}

/** What belongs to the test that is running. */
export const env = {} as {
  calendar: FakeCalendar;
  fake: FakeGoogleMcp;
  /** The fake server's. */
  clock: FakeClock;
  /** The names `beforeRequest` was called with, a call's being "request". */
  allowed: string[];
  /** The number of the one, counted from 0, that is stopped, and all after it. */
  stopAt: number;
};

const gate = (kind: string) => {
  if (env.allowed.length >= env.stopAt) throw new Stop('stopped');
  env.allowed.push(kind);
};

const METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;

export function setUp(): void {
  beforeEach(async () => {
    env.calendar = new FakeCalendar();
    env.clock = new FakeClock();
    env.fake = await FakeGoogleMcp.start(env.calendar, env.clock);
    env.allowed = [];
    env.stopAt = Infinity;
    for (const method of METHODS) vi.spyOn(console, method);
  });
  afterEach(async () => {
    for (const method of METHODS) expect(console[method]).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    await env.fake.close();
  });
}

export function connect({
  signInGate = gate,
  signInTimeoutMs = 2000,
  ...extra
}: Partial<McpClientOptions> & {
  signInGate?: (kind: string) => void;
  signInTimeoutMs?: number;
} = {}): McpClient {
  const signIn = new GoogleSignIn({
    credentials: FAKE_CREDENTIALS,
    tokenUrl: env.fake.tokenUrl,
    clock: new FakeClock(),
    timeoutMs: signInTimeoutMs,
    beforeRequest: signInGate,
  });
  return new McpClient({
    url: env.fake.url,
    signIn,
    tools: TOOLS,
    beforeRequest: () => gate('request'),
    timeoutMs: 2000,
    maxBytes: 100_000,
    maxMarks: 1000,
    ...extra,
  });
}

/** The kind of the error, which must hold nothing else. */
export async function failure(call: Promise<unknown>): Promise<string> {
  const error = await call.then(
    () => expect.fail('it succeeded'),
    (thrown: unknown) => thrown as Error & { kind: string },
  );
  expect(error).toMatchObject({ name: 'GoogleError', message: error.kind });
  expect(error.cause).toBeUndefined();
  const shown = inspect(error, { showHidden: true, depth: 9 });
  for (const secret of [...Object.values(FAKE_CREDENTIALS), 'made-up-', 'Made-up']) {
    expect(shown).not.toContain(secret);
  }
  return error.kind;
}
