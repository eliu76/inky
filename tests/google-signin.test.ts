// The sign-in with Google, against a loopback imitation of the token address.

import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { FakeCalendar } from '../fakes/calendar.ts';
import { FakeClock } from '../fakes/clock.ts';
import { FAKE_CREDENTIALS, FakeGoogleApi, reply } from '../fakes/google-api.ts';
import { GoogleSignIn, type GoogleSignInOptions } from '../src/google/signin.ts';

const SECRETS = [...Object.values(FAKE_CREDENTIALS), 'made-up-access-token'];

let api: FakeGoogleApi;
let clock: FakeClock;
let allowed: string[];

beforeEach(async () => {
  api = await FakeGoogleApi.start(new FakeCalendar());
  clock = new FakeClock();
  allowed = [];
});
afterEach(() => api.close());

const signIn = (extra: Partial<GoogleSignInOptions> = {}) =>
  new GoogleSignIn({
    credentials: FAKE_CREDENTIALS,
    tokenUrl: api.tokenUrl,
    clock,
    timeoutMs: 2000,
    beforeRequest: (kind) => void allowed.push(kind),
    ...extra,
  });

/** The error, which must hold its kind and nothing that is secret. */
async function failure(call: Promise<unknown>): Promise<string> {
  const error = await call.then(
    () => expect.fail('it succeeded'),
    (thrown: unknown) => thrown as Error & { kind: string },
  );
  expect(error).toMatchObject({ name: 'GoogleError', message: error.kind });
  expect(error.cause).toBeUndefined();
  for (const secret of SECRETS) {
    expect(inspect(error, { showHidden: true, depth: 9 })).not.toContain(secret);
  }
  return error.kind;
}

describe('the access token', () => {
  test('is kept until shortly before it ends, or until it is forgotten', async () => {
    const google = signIn();
    const first = await google.token();
    clock.advance(3539_000);
    expect(await google.token()).toBe(first);
    expect(api.refreshes).toHaveLength(1);
    clock.advance(1_000);
    await google.token();
    google.forget();
    await google.token();
    expect(api.refreshes).toHaveLength(3);
    expect(allowed).toEqual(['token_refresh', 'token_refresh', 'token_refresh']);
  });

  test.each<[number, string]>([
    [400, 'auth_expired'],
    [401, 'auth_expired'],
    [403, 'auth_expired'],
    [429, 'try_again'],
    [421, 'unreachable'],
    [500, 'unreachable'],
  ])('a refresh answered %i is %s, and sent once', async (status, kind) => {
    api.nextToken((response) => reply(response, status, { error: FAKE_CREDENTIALS }));
    expect(await failure(signIn().token())).toBe(kind);
    expect(api.refreshes).toHaveLength(1);
  });

  test('a redirect is not followed', async () => {
    api.nextToken((response) => void response.writeHead(307, { location: api.tokenUrl }).end());
    expect(await failure(signIn().token())).toBe('unreachable');
    expect(api.refreshes).toHaveLength(1);
  });

  test('nothing is sent if `beforeRequest` throws, and what it threw is passed on', async () => {
    const stop = new Error('stop');
    const google = signIn({
      beforeRequest: () => {
        throw stop;
      },
    });
    await expect(google.token()).rejects.toBe(stop);
    expect(api.refreshes).toEqual([]);
  });

  test('closing ends a refresh that is under way, and sends none after it', async () => {
    const google = signIn({ timeoutMs: 60_000 });
    const arrived = Promise.withResolvers<void>();
    api.nextToken(() => arrived.resolve());
    const pending = failure(google.token());
    await arrived.promise;
    google.close();
    expect(await pending).toBe('unreachable');
    expect(await failure(google.token())).toBe('unreachable');
    expect(api.refreshes).toHaveLength(1);
    expect(allowed).toEqual(['token_refresh']);
  });

  test('printing it shows no secret', async () => {
    const google = signIn();
    await google.token();
    const shown = inspect(google, { showHidden: true, depth: 9 }) + JSON.stringify(google);
    for (const secret of SECRETS) expect(shown).not.toContain(secret);
  });

  test.each(['http://example.com/token', 'https://user:hunter2@example.com/token'])(
    'the address %s is refused, and not repeated',
    (tokenUrl) => {
      expect(() => signIn({ tokenUrl })).toThrow(/^the address must be https/);
      expect(() => signIn({ tokenUrl })).not.toThrow('hunter2');
    },
  );

  test('a missing credential is refused', () => {
    for (const name of Object.keys(FAKE_CREDENTIALS)) {
      const credentials = { ...FAKE_CREDENTIALS, [name]: '' };
      expect(() => signIn({ credentials })).toThrow('a Google credential is missing');
    }
  });
});
