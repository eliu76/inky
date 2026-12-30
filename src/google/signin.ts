// Access tokens of one Google account, from its refresh token (RFC 6749 section 6).

import { z } from 'zod';
import type { Clock } from '../types.ts';
import { GoogleError, safeAddress, sendOnce, textOf, type GoogleErrorKind } from './http.ts';

/** Of an error reply or of a token: neither is long. */
const MAX_REPLY_BYTES = 64 * 1024;
/** A token is renewed this long before it ends. */
const TOKEN_MARGIN_MS = 60_000;

export type GoogleCredentials = { clientId: string; clientSecret: string; refreshToken: string };

export type GoogleSignInOptions = {
  credentials: GoogleCredentials;
  tokenUrl: string;
  clock: Clock;
  timeoutMs: number;
  /** Called synchronously immediately before every request. What it throws is passed on. */
  beforeRequest: (kind: 'token_refresh') => void;
};

const reply = z.object({
  access_token: z.string().regex(/^[\x21-\x7e]+$/),
  expires_in: z.number().optional(),
  // Only a sign-in that asks for them gets these. Of another type they are as if not there.
  scope: z.string().optional().catch(undefined),
  id_token: z.string().optional().catch(undefined),
});

const claims = z.object({ email: z.string(), email_verified: z.literal(true) });

/** What a token reply says about the account the token is for. */
export type Account = { verifiedEmail?: string; scopes: string[] };

/** The signature of the `id_token` is not checked: it came straight from the token address. */
function accountOf({ scope, id_token }: z.infer<typeof reply>): Account {
  const scopes = scope?.split(' ').filter(Boolean) ?? [];
  try {
    const payload = Buffer.from(id_token!.split('.')[1]!, 'base64url').toString('utf8');
    return { verifiedEmail: claims.parse(JSON.parse(payload)).email, scopes };
  } catch {
    return { scopes };
  }
}

export class GoogleSignIn {
  // Private, so that printing it shows none of them.
  #credentials: GoogleCredentials;
  #tokenUrl: string;
  #clock: Clock;
  #timeoutMs: number;
  #beforeRequest: GoogleSignInOptions['beforeRequest'];
  #access?: { token: string; until: number; account: Account };
  #open: Parameters<typeof sendOnce>[2] = new Set();
  #closed = false;

  constructor({ credentials, tokenUrl, clock, timeoutMs, beforeRequest }: GoogleSignInOptions) {
    const { clientId, clientSecret, refreshToken } = credentials;
    if (!clientId || !clientSecret || !refreshToken) {
      throw new Error('a Google credential is missing');
    }
    this.#credentials = { clientId, clientSecret, refreshToken };
    this.#tokenUrl = safeAddress(tokenUrl);
    this.#clock = clock;
    this.#timeoutMs = timeoutMs;
    this.#beforeRequest = beforeRequest;
  }

  /** An access token. Whatever fails here, the request it was for has not been sent. */
  async token(): Promise<string> {
    const cached = this.#access;
    if (cached && this.#clock.monotonicMs() < cached.until) return cached.token;
    const { clientId, clientSecret, refreshToken } = this.#credentials;
    const outgoing = {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
      timeoutMs: this.#timeoutMs,
    };
    const asked = this.#clock.monotonicMs();

    if (this.#closed) throw new GoogleError('unreachable');
    this.#beforeRequest('token_refresh');
    const sending = sendOnce(new URL(this.#tokenUrl), outgoing, this.#open);

    let kind: GoogleErrorKind = 'unreachable';
    try {
      const response = await sending;
      // RFC 6749 section 5.2: a grant or client that is not accepted.
      const status = response.statusCode!;
      if (status === 400 || status === 401 || status === 403) kind = 'auth_expired';
      if (status === 429) kind = 'try_again';
      if (status !== 200) {
        response.destroy();
        throw new Error('refused');
      }
      const read = reply.parse(JSON.parse(await textOf(response, MAX_REPLY_BYTES)));
      const { access_token, expires_in } = read;
      const lasts = (expires_in ?? 0) * 1000 - TOKEN_MARGIN_MS;
      this.#access = { token: access_token, until: asked + lasts, account: accountOf(read) };
      return access_token;
    } catch {
      throw new GoogleError(kind);
    }
  }

  /** Of the token that `token` gave last, if it was not forgotten since. */
  account(): Account | undefined {
    return this.#access?.account;
  }

  /** The next call gets a new token. */
  forget(): void {
    this.#access = undefined;
  }

  /** Ends a refresh that is under way, and sends none after it. */
  close(): void {
    this.#closed = true;
    for (const request of this.#open) request.destroy();
  }
}
