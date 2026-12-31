# Plan: Inky Phase 1, gate and scheduling (PLAN-1)

"Seen" = read in the named file or page. "Assumed" = not verified. Nothing from NanoClaw was installed or run.

## 0. The two stop-or-go answers

| Question | Answer | Condition |
|---|---|---|
| 1. Can NanoClaw be limited to only our tools? | **Not by configuration. Yes with a small source patch** (from source and SDK docs; not run; real check is U4) | Patch in 2.3 |
| 2. Can approval, stop and start reach the gate by a route the assistant cannot send on or imitate? | **Yes** (from source) | The gate runs on the host, and approvals do **not** pass through NanoClaw's router. See 2.4, decision D1 |

Neither stops the project. **D1 needs the user's answer before T15 only**: T1 to T14 are the same either way (they use a `ChatPort` and the fake chat). Gate safety does not depend on the answer to question 1: policy, approvals, stop state and credentials are never in the container.

## 1. How it works today

### This repository (seen)

No product code, `fakes/`, `package.json` or tests. Only `BRIEF.md`, `CLAUDE.md`, `README.md`, `.env.example` (lines 2-4: three names), `.gitignore`, `.team/`, `.claude/`.

### NanoClaw (primary evidence)

Repository `https://github.com/nanocoai/nanoclaw`, commit `622e16e5cf9cb66bc9e1de95ed99dbd41c749f98` (2026-12-24, version 2026.12.0-beta.1). `channels` branch at `5538605134391dd60ca523f4754b77cd21640425`. Read-only clone in `/tmp/claude-0/s/910826812961/scratchpad/nc-ro/repo`.

**Tools** (`container/agent-runner/src/providers/`)
- `claude-config.ts`: `TOOL_ALLOWLIST` = Bash, Read, Write, Edit, Glob, Grep, WebSearch, WebFetch, Task, TaskStop, TeamCreate, TeamDelete, TodoWrite, ToolSearch, Skill, NotebookEdit. `resolveClaudeExecutionPolicy` sets `permissionMode: 'bypassPermissions'`; its comment says the container is the boundary.
- `claude.ts` (the `sdkQuery` call, about line 350): passes `allowedTools`, `disallowedTools`, `settingSources: ['project','user','local']`, `mcpServers`. No `tools`, no `strictMcpConfig`.
- Official SDK docs: `allowedTools` "does not restrict" under bypassPermissions; `tools: []` removes all built-ins; `strictMcpConfig` ignores every MCP server not passed in; a bare name or glob in `disallowedTools` removes the tool. ([TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript), [permissions](https://code.claude.com/docs/en/agent-sdk/permissions), [custom tools](https://code.claude.com/docs/en/agent-sdk/custom-tools))
- `container/agent-runner/src/index.ts`: always adds the `nanoclaw` MCP server, then those in `container.json`. That server offers send_message, send_file, edit_message, add_reaction, ask_user_question, send_card, create_agent, install_packages, add_mcp_server (`mcp-tools/`).
- Installed SDK 0.3.352 (`container/agent-runner/bun.lock`), Claude Code 2.1.352 (`container/cli-tools.json`).

**Mounts and network**
- `src/container-runner.ts` `buildMounts` (about lines 1230-1395): RW session folder at `/workspace`, RW group folder, RW `.claude` state; RO `container.json`, `CLAUDE.md`, runner source at `/app/src`; extra mounts only via the host allowlist (`src/modules/mount-security/index.ts`, `docs/SECURITY.md`). Host source and `data/` are not mounted.
- Open network through a credential gateway that **injects real credentials into the agent's requests** (`docs/SECURITY.md` section 4). `NANOCLAW_EGRESS_LOCKDOWN=true` puts agents on an internal Docker network (`src/egress-lockdown.ts`). Off by default (`src/config.ts:110`).
- MCP servers attach per group: `ncl groups config add-mcp-server` (stdio command or http url) and `add-mount` (operator only) (`src/cli/resources/groups.ts:507,639`).

**Chat message path**
`channel adapter onInbound` -> `src/index.ts:99` -> `src/router.ts:319 routeInbound` -> message interceptors (`router.ts:231`) -> sender and access checks -> session DB `messages_in` -> container. Agent replies go to the session's outbound DB and `src/delivery.ts` sends them with the same bot.

The host sees a message before the container does, and the container has no path to host functions. But these limit any design that puts approvals inside NanoClaw:
1. `ncl messaging-groups send` calls `routeInbound` with any `senderId` (`src/cli/resources/messaging-groups.ts`, `send`). Group-scoped agents are refused; a `global`-scoped agent gets it after an admin approval card. `scripts/init-first-agent.ts:332` gives the owner's first agent `cli_scope: 'global'`.
2. The local socket `data/cli.sock` accepts inbound events for any chat (`src/channels/cli.ts`, header; host only, mode 0600).
3. The bridge sets `raw` to undefined before routing (`src/channels/chat-sdk-bridge.ts:942`), so forwarded status is not visible downstream (assumed: the Chat SDK adds no forward flag of its own).
4. Gate messages would share the bot with the agent. `edit_message` sends `{operation:'edit', messageId}` (`mcp-tools/core.ts:~190`), so an agent able to write its outbound DB could try to rewrite a question. It can always imitate one in text.
5. Fast-moving beta code.

## 2. Approach

### 2.1 Chosen

One Node process, **the gate**, on the host, outside every container. It holds the Google credentials, policy, settings, approvals, stop state, undo records and log. The agent gets exactly one thing: a Unix socket speaking MCP, reached through a relay of a few lines mounted read-only. The user's approvals reach the gate by **the gate's own chat bot** (Telegram long polling), which NanoClaw never sees.

Best alternative: approvals inside NanoClaw's chat through a host module. It keeps one chat and matches R12.3 as written, but needs patches to the router boundary and the channel adapter and inherits points 1 to 5 above.

Also rejected: gate inside the container (the agent could rewrite state and read credentials); gate over HTTP on `host.docker.internal` (opens a port and does not work with egress lockdown, which reaches only the credential gateway).

### 2.2 Architecture and trust boundaries

```
 user's phone --(NanoClaw bot)--> NanoClaw host --> agent container (UNTRUSTED)
                                        |  "stop" only            | relay.js <-> inky.sock (MCP)
                                        v control/stop.sock       v
 user's phone <--(gate bot: questions, yes/no, stop, start)--> GATE process (TRUSTED) --> Google Calendar
                                                                  |
                                          $INKY_HOME/{config,state,run,control}
```

`INKY_HOME` (default `~/.inky`) is outside the repository and outside NanoClaw's folders.

| Path | Written by | Container access |
|---|---|---|
| `config/policy.yaml`, `config/settings.yaml` | owner only; the gate only reads | RO mount |
| `state/{id,stop.json,undo.json,actions.jsonl,chat-offset.json,lock}` | gate only | none |
| approvals (memory only) | gate only | none |
| `run/{inky.sock,relay.js}` | gate | RO mount of `run/` (assumed: Linux allows connect on a socket in a RO mount) |
| `control/stop.sock` | gate | none (R4.1: the assistant must not be able to send "stop") |
| Google and Telegram credentials | process environment of the gate | none |

`control/stop.sock`: any bytes received mean "stop". It cannot start or approve. Only the NanoClaw host process uses it; `control/` is never mounted in a container.

Never register Google credentials in NanoClaw's credential gateway (OneCLI): it would inject them into agent traffic, a path around the gate. This must be a setup step.

### 2.3 Limiting NanoClaw (T15, unverified until U4)

`nanoclaw/patches/limit-tools.patch` changes the `sdkQuery` options in `providers/claude.ts`:
- add `tools: []` and `strictMcpConfig: true`;
- add `'mcp__nanoclaw__*'` to `disallowedTools` (replies are still delivered from `<message to="...">` blocks in the final answer, `destinations.ts:132-140`).

Setup also: `--cli-scope disabled`; a fresh agent group; no extra MCP servers, packages or channels on it; recommended `NANOCLAW_EGRESS_LOCKDOWN=true`. Cost: the agent has no memory files, web, skills or scheduled tasks. The `mcpServers` entry `inky` is the only tool source. A NanoClaw update can silently drop the patch, so U4 includes "ask the agent to list its tools" after every update.

### 2.4 Why the approval route cannot be forged

- The gate accepts chat events only from its own bot's updates. It requires `from.id` and `chat.id` to equal the values in settings, a private chat, not forwarded, not edited. Telegram sets these, not the sender (assumed: Bot API docs were blocked here).
- The assistant holds no bot token and has no operation that sends a chat event. Its socket carries only the operations in 3.4.
- Question codes go only to the gate chat.
- Stop relay (required by R4.1 and R5.1): a NanoClaw host interceptor writes to `control/stop.sock` when the user sends "stop" in the assistant chat, so both chats stop. It passes nothing else.

## 3. Interfaces

### 3.0 Language, runtime, dependencies

TypeScript on **Node >= 22.18** (seen here: 22.24.0), matching NanoClaw's `.nvmrc` 22. Run directly with Node's type stripping, so no build step or `tsx` (seen: `node t.ts` works here). Use only erasable syntax; import with `.ts` extensions. Package manager **pnpm 10.28.0** (installed; NanoClaw declares 10.34.9). The `relay.js` file is plain dependency-free JavaScript (the container runs it with `bun`).

| Package | Version | Kind | Reason | Match |
|---|---|---|---|---|
| `@modelcontextprotocol/sdk` | 1.32.2 | runtime | MCP server (R12.1); `StdioServerTransport(in, out)` accepts a socket (seen in its `.d.ts`) | NanoClaw lock |
| `zod` | 4.6.7 | runtime | strict request and config validation (R1.4); SDK already needs it | NanoClaw lock |
| `yaml` | 2.9.1 | runtime | `policy.yaml`; rejects duplicate keys by default (assumed; T2 tests it) | NanoClaw lock |
| `typescript` | 6.0.3 | dev | typecheck; import scan for R1.6 | NanoClaw lock |
| `vitest` | 5.1.0 | dev | test runner | NanoClaw lock |
| `vite` | 8.3.8 | dev | peer of vitest | NanoClaw lock |
| `@types/node` | 22.20.5 | dev | types | NanoClaw lock |
| `prettier` | 3.10.3 | dev | lint (format check) | NanoClaw uses ^3.10.1 |

Pin exact versions, commit the lockfile, set `minimumReleaseAge: 4320` in `pnpm-workspace.yaml` as NanoClaw does. No ESLint, database, Google SDK, Telegram library or date library: `fetch`, JSON files and `Intl` cover them.

### 3.1 Files under `src/`

```
types.ts            shared types below
time.ts             zone math with Intl; next week; working hours
main.ts             reads env and INKY_HOME, wires parts; never imports calendar/
calendar/types.ts   CalendarConnection, CalendarError
calendar/google.ts  real connection
gate/               gate, decide, policy, settings, requests, log, approvals,
                    chat, message, stop, calendar-guard, read, write, undo, connect
server/mcp.ts       MCP over inky.sock; sees only GateApi
chat/telegram.ts    real ChatPort
```

`Clock = { now(): Date; monotonicMs(): number }`, injected everywhere. No direct `Date.now()` or `new Date()` outside `main.ts`.

### 3.2 Gate request, decision, response

```ts
interface GateApi {
  handle(name: string, args: unknown, ctx: { conversation: string }): Promise<GateResponse>;
  listOperations(): OperationDef[];
}
type Subject = 'solo' | 'others' | 'none';
type Decision = { verdict: 'allow'|'ask'|'refuse'; rule: string };
// pure: no clock, no model, no I/O (R1.8)
decide(policy: Policy, action: string, subject: Subject): Decision;

type Untrusted = { title: string; description: string; location: string; guestNames: string[] };
type EventView = { eventId; start; end; allDay: boolean; busy: boolean; solo: boolean;
                   recurring: boolean; guestAddresses: string[]; untrusted: Untrusted };

type GateResponse =
  | { status: 'ok'; actionId: string; result: object; note?: string }
  | { status: 'pending_approval'; actionId: string; expiresAt: string; message: string }
  | { status: 'needs_input'; actionId: string; message: string }
  | { status: 'refused'; actionId: string; reason: Refusal; message: string }
  | { status: 'failed'; actionId: string; reason: Failure; message: string };
type Refusal = 'unknown_action'|'invalid_request'|'policy'|'policy_invalid'|'stopped'
  |'log_unavailable'|'recurring'|'all_day'|'wrong_calendar'|'unsupported_event'|'nothing_to_undo'
  |'already_undone'|'event_changed'|'chat_unavailable'|'cannot_restore'|'internal_error';
type Failure = 'unreachable'|'auth_expired'|'not_found'|'conflict'|'duplicate'|'unknown_result'|'not_connected'|'internal_error';
```

`message` is gate text only. Outside text appears only under `untrusted` (R4.5). Codes are never in a response.

Order inside `handle`: (1) name known, else refuse `unknown_action`; (2) strict schema; (3) load policy and settings from disk (no cache); (4) stop check; (5) read the stored event if needed and compute the subject; (6) `decide`; (7) write the decision log entry synchronously, refuse if that fails; (8) run, ask or refuse. Any thrown error becomes refuse `internal_error` (R1.7). `get_policy` and `list_guests` are local reads: logged, not in policy, work while stopped, but `get_policy` returns `policy_invalid` when it is.

**Solo** (R1.5): for a stored event, `organizer.self === true` and no attendee with `self !== true` (resources count as guests) and `attendeesOmitted !== true`. Anything missing means `others`. For a create, the guest list after name resolution: empty means solo.

### 3.3 Calendar connection

```ts
type CalEvent = { id; etag; status: 'confirmed'|'tentative'|'cancelled'; eventType: string;
  summary; description; location; transparency: 'opaque'|'transparent';
  start: { dateTime?: string; date?: string; timeZone?: string }; end: same;
  organizer?: { email?: string; self?: boolean };
  attendees?: { email: string; displayName?: string; self?: boolean; resource?: boolean;
                responseStatus?: 'needsAction'|'declined'|'tentative'|'accepted' }[];
  attendeesOmitted?: boolean; recurrence?: string[]; recurringEventId?: string };
interface CalendarConnection {          // each method is exactly one HTTP request
  listEvents(q: { timeMin; timeMax; pageToken? }): Promise<{ events: CalEvent[]; nextPageToken? }>; // singleEvents
  getEvent(id: string): Promise<CalEvent | null>;
  insertEvent(e: NewEvent /* includes id */, o: { sendUpdates: 'all'|'none' }): Promise<CalEvent>;
  patchEventTime(id, t: { start; end; timeZone }, o: { ifMatch: string; sendUpdates }): Promise<CalEvent>;
  deleteEvent(id, o: { ifMatch: string; sendUpdates }): Promise<void>;
}
class CalendarError extends Error { kind: 'unreachable'|'auth_expired'|'not_found'|'conflict'|'duplicate'|'unknown_result' }
```

The constructor takes `beforeRequest: () => void`. The connection calls it synchronously immediately before every `fetch` (token refresh included), with no `await` between. The calendar ID is fixed at construction.

### 3.4 MCP operation list (fixed; T10 tests it for equality)

All schemas are strict (no extra fields). Times are RFC 3339 with offset.

| Operation | Arguments | Policy action |
|---|---|---|
| `get_policy` | `{}` | local |
| `list_guests` | `{}` | local |
| `list_events` | `{from, to}` (at most 31 days) | `read_calendar` |
| `find_free_time` | `{durationMinutes: 5..480, range: {type:'next_week'} or {type:'dates', from:'YYYY-MM-DD', to:'YYYY-MM-DD'}}` | `find_free_time` |
| `create_event` | `{title: 1..200, start, end, guests: string[] max 20, description?: max 1000, location?: max 200}` | `create_event` |
| `move_event` | `{eventId, start, end}` | `move_event` |
| `cancel_event` | `{eventId}` | `cancel_event` |
| `undo` | `{actionId?}` | `undo_create`, `undo_move`, `undo_cancel` |

Use the SDK's low-level `Server`, not `McpServer`, so that **every** tool name, listed or not, reaches `gate.handle` and is refused and logged (A1, A2).

A guest string containing `@` is an address (strict ASCII check, no control characters); otherwise a name, matched case-insensitively against the whole name or its first word. Zero or several matches: `needs_input`, the gate also sends the question to the user's chat, nothing is created (R7.9).

`find_free_time` returns up to 5 free intervals of at least the length, inside working hours, not in the past, earliest first, plus `note: "Guests' availability was not checked."`; an empty list says none were found (R7.4). Busy = not cancelled, not `transparent`, user's own response not `declined`; all-day busy events block their dates.

### 3.5 Approvals

```ts
type Approval = {
  code: string;                 // 6 digits, crypto.randomInt, unique among open; chat only
  actionId: string;
  proposal: Readonly<Proposal>; // deep-frozen; exactly what will be sent
  digest: string;               // sha256 of canonical JSON, logged
  shownOverlapIds: string[];
  createdAt: number; createdMono: number;
  state: 'open'|'used'|'declined'|'expired'|'invalid';
};
type Proposal =
 | { action:'create_event'|'undo_cancel'; calendarId; eventId /* new, chosen now */; title; description;
     location; guests: {email; flagged}[]; start; end; timeZone; transparency; sendUpdates }
 | { action:'move_event'|'undo_move'; calendarId; eventId; oldStart; oldEnd; start; end; timeZone; fingerprint; sendUpdates }
 | { action:'cancel_event'|'undo_create'; calendarId; eventId; fingerprint; sendUpdates };
```

- Nothing edits a proposal. Any different detail is a new request with a new code (R3.3).
- Valid only if `now >= createdAt`, `now - createdAt < 900000` and `mono - createdMono < 900000`. Once found expired or rolled back it stays so (R3.5, R3.6). Check at the answer and again inside `beforeRequest` for the write.
- Single use (R3.7): test `state === 'open'` and set `used` in the same synchronous block, before any `await`.
- Memory only, so a restart drops every approval and a used code can never match again (R3.10). No approval file exists.
- `gate.tick()` (interval in `main.ts`, called directly by tests) expires and logs.

Delivery (R3.12): create the approval, then send the question. If the send fails or cannot be confirmed, set the approval to `invalid`, log it and return refused `chat_unavailable`. An answer cannot use it.

On "yes": reload policy (now `refuse` or invalid: do not run, R2.5); re-read the target and compare the fingerprint; list the proposed time and see whether any busy event not in `shownOverlapIds` overlaps it. If changed or newly busy: run nothing, send a new question with a new code (R3.4). Otherwise run at once (R3.11), using the just-read etag as `If-Match`.

**Who checks before the write (lead, 2026-12-26, from the T4 review; built in T4b).** The executor does not call a check itself. It works in two steps:

```ts
type Prepared =
  | { kind: 'send'; send: (writer: OneWrite) => Promise<GateResponse> }   // exactly one write; `writer` comes in T8
  | { kind: 'stop'; response: GateResponse };             // for example changed or now busy: nothing was sent
type Executor = (approved: Approved) => Promise<Prepared>; // may only read
```

The gate awaits the executor, then in one synchronous block checks that the approval still holds and calls `send` once. An executor cannot skip, repeat or swallow that check. "The action starts" (R3.5) means the call to `send`. `beforeRequest` still checks "stop" before every request, including a token refresh inside `send` (R5.4). T8 makes this hold by construction: the executor gets a read-only calendar object, and only `send` receives a writer, made by the gate, that allows one write and then refuses. Test an executor that tries to write early and a `send` that tries to write twice.

`fingerprint` = hash of title, description, location, start, end, sorted guest addresses, status, organizer. It ignores guests' responses (see spec problem 4).

### 3.6 Chat route

```ts
type ChatMessage = { senderId: string; chatId: string; isPrivate: boolean;
  forwarded: boolean; edited: boolean; text: string; sentAt: number };
interface ChatPort { send(text: string): Promise<void>; onMessage(h: (m: ChatMessage) => Promise<void>): void }
```

Handling, in order:
1. Wrong sender or chat, not private, forwarded or edited: ignore; log `chat_ignored` with the reason and no text.
2. Trim leading and trailing spaces and punctuation, ignore case. Exactly `stop`: stop. Exactly `start`: start, **unless the raw text begins with `/`** (Telegram sends `/start` by itself when a bot is opened).
3. `^(yes|no) (\d{6})$` (case ignored) naming an open approval: answer it. Anything else changes nothing; reply with the open codes (R3.9). A bare "yes" never approves.
4. "start" and answers older than process start are ignored. "stop" is always honoured.

The chat handler must never wait on a calendar operation or a lock, so "stop" is processed while a request is in flight.

Approval message, plain text (no markup), one `Label: value` line per field: action, title, one line per guest (full address, "(not in your list)" when flagged), start, end, time zone, old time for a move, description, location, overlaps (times and titles) or "none", "Guests may be notified again" for undo, organizer if not the user, then `Reply "yes 123456" or "no 123456" within 15 minutes.` Every outside value is passed through one sanitiser: characters in `\p{Cc}`, `\p{Cf}`, `\p{Zl}`, `\p{Zp}` become visible `\u{XXXX}` (R4.6).

### 3.7 `policy.yaml`

Shipped at the repository root; `init` copies it to `$INKY_HOME/config/`.

```yaml
version: 1
actions:
  read_calendar: allow
  find_free_time: allow
  create_event: { solo: allow, others: ask }
  move_event:   { solo: allow, others: ask }
  cancel_event: { solo: ask, others: ask }   # solo: approved by the user in writing, 2026-12-26
  undo_create:  { solo: allow, others: ask }
  undo_move:    { solo: allow, others: ask }
  undo_cancel:  { solo: allow, others: ask }   # solo: approved by the user in writing, 2026-12-26 (T9c)
  call_business: refuse
  call_person: refuse
  answer_call: refuse
  book_for_caller: refuse
  buy: refuse
  subscribe: refuse
  transfer_money: refuse
  sign_contract: refuse
  change_password: refuse
```

Values: `allow | ask | refuse`, or a map with exactly `solo` and `others`. Invalid: missing or unreadable file, YAML error, duplicate key, alias, unknown key at top level, unknown version or value, incomplete map. An action absent from a valid file is refused. Invalid means every outside action is refused and the reason logged, checked on each decision (R2.4). `allow` for a create or move records an undo entry.

### 3.8 Settings and guest list (`config/settings.yaml`; example in `config.example/`)

```yaml
timezone: America/Los_Angeles
user: { senderId: "1000001", chatId: "1000001" }
calendar: { provider: none, id: primary }     # none | google
workHours: { days: [mon, tue, wed, thu, fri], start: "09:00", end: "17:00" }
guests:
  - { name: Sam Rivera, email: sam@example.com }
```

Strict schema. Invalid settings refuse everything. `provider: none` (default) gives `not_connected` (R12.2). No tokens or URLs here.

### 3.9 Log, stop, undo

`actions.jsonl`, one `JSON.stringify` object per line, `O_APPEND` then `fsync`:
`{time, action, decision: 'allow'|'ask'|'refuse'|'approved'|'declined'|'expired'|'stop'|'start'|'result', rule, actionId, conversation?, approvalDigest?, eventId?, result?}`. Fields are fixed; no headers, tokens or raw error bodies. `conversation` (one per socket connection) links a read to the later question (R11.3). No operation reads, edits or deletes entries.

`stop.json`: `{stopped: boolean, since}`, written atomically. Missing, unreadable or malformed means **stopped** (R5.6). Only `init` and "start" create it with `false`.

`undo.json`: `{actionId, kind, eventId, at, before: snapshot|null, afterFingerprint, involvedOthers, organizerIsUser, used}`, atomic writes. **Every** cancel gets a record, including ones whose undo is refused, so an unnamed undo refuses instead of skipping back to an older action.

## 4. How the hard criteria are met

| Criterion | Design | Test |
|---|---|---|
| R1.6 | Only `src/gate/**` may import `src/calendar/**`; `gate/connect.ts` builds the connection, so `main.ts`, `server/`, `chat/` never hold it. The gate keeps it in a `#private` field | Parse all `src/` imports with the TypeScript API; also forbid `fetch` outside `calendar/google.ts` and `chat/telegram.ts`, non-literal `import()` and `require`. Run the same checker on a planted violation to show it fails |
| R2.5 | Policy read from disk again after "yes" | Change the file between question and answer |
| R3.4 | Re-read, fingerprint, new-overlap check, `If-Match`; new question | Fake edits the event or adds a busy one |
| R3.7 | Synchronous claim of the approval; one gate process (`state/lock` with PID; stale lock taken over) | Two answers via `Promise.all` with a slow fake: one change |
| R3.10 | Approvals in memory | New gate on the same state folder rejects the old code; a used one too |
| R5.4 | `beforeRequest` reads the stop flag and `stop.json` synchronously before every request. Each operation captures a stop counter; a later stop aborts it even after "start" | Stop between two pages of a list; between re-check and write |
| R5.5 | Gate keeps in-flight requests and names them in the reply; their results are still reported | Hold a fake reply, send "stop" |
| R5.6 | Missing means stopped. "stop" sets the memory flag first, then writes; if writing fails it deletes `stop.json` | Delete, corrupt, unwritable log |
| R6.3 | Decision entry written and synced before the action; failure refuses. If only the result entry fails, tell the user the change happened and was not logged | Unwritable log path |
| R7.11 | Any write error after sending (timeout, reset, 5xx) is `unknown_result`; no retry; tell the user; no undo record. Refused connection or DNS failure is `unreachable` | Fake "lost reply": one request recorded |
| R9.4 | Vitest setup patches `net.Socket.prototype.connect` and `dgram`: allow Unix paths and loopback only, record violations, and **fail in `afterEach`** even if code swallowed the error. Spawned test processes preload the same file | Attempts to `192.0.2.1` and `example.com` are caught (seen: the patch intercepts Node 22 `fetch`, http and https) |

## 5. Google Calendar facts the design relies on

`developers.google.com` is blocked in this session, so no page was read directly. Sources: (T) the generated types in `@googleapis/calendar` 20.2.0 `v3.ts`, built from Google's API description (seen; copy in `scratchpad/gcal-ro`); (S) web search summaries of Google pages (second hand).

| Fact | Status |
|---|---|
| Events carry `etag` | Confirmed (T) |
| `If-Match` with a stale etag on update, patch or delete returns 412 | S only: [version resources](https://developers.google.com/workspace/calendar/api/guides/version-resources), [errors](https://developers.google.com/workspace/calendar/api/guides/errors) |
| Client event ID: `a-v0-9`, 5 to 1024 characters, unique per calendar; collisions may not be detected at creation | Confirmed (T). Use 26 random characters |
| Duplicate ID returns 409 `duplicate` | S only. So an insert is **not** a guaranteed idempotent create; we never retry |
| `sendUpdates`: `all`, `externalOnly`, `none`; some mail may still be sent with `none` | Parameter seen (T); values and caveat S. Use `none` for solo, `all` otherwise |
| `transparency` `opaque`/`transparent`; attendee `responseStatus`; `organizer.self`, `attendee.self`, `attendeesOmitted`, `recurringEventId`, `eventType`, `status` | Confirmed (T) |
| Free/busy query returns `calendars.<id>.busy[{start,end}]`, end exclusive | Confirmed (T). **Not used**: it lacks the fields R7.5 and R3.2 need; use `events.list` with scope `calendar.events` (scope URL seen in T) |
| External app in "Testing" gets refresh tokens that expire in 7 days | Matches the brief (S, [OAuth 2.0](https://developers.google.com/identity/protocols/oauth2)); a calendar scope is not exempt |
| Publishing to production ends this; tokens issued in Testing keep their expiry, so sign in again | **Unconfirmed** (third-party only) |
| Whether personal unverified use of this scope is allowed without verification | **Unconfirmed** |
| Recreating a deleted event under its old ID; a non-organizer's patch or delete behaviour | **Unconfirmed**; design does not rely on either |

Telegram (`from.id`, forward markers, `/start`, long polling): **unconfirmed**, `core.telegram.org` is blocked. Allow both hosts, or have the user check, before T14 and T15.

## 6. Tasks

`pnpm typecheck` must pass for every task. Tests never read a real `INKY_HOME`. "Changes" lists are exact; a developer who needs another file asks first.

**Order:** T1; then **T2 and T3 in parallel**; T4, T5, T6, T7, T8, T9, T10 in series (all touch `gate/gate.ts`); then T9c (after T10 is committed: both touch `gate/undo.ts`, `tests/undo.test.ts` and `tests/server.test.ts`); then T10b; then **T13 and T14 in parallel with T11**, T12 after T11; T15 after T10 and T14; T16 after T15. No other pairs are safe.

**18 tasks:** T1 to T16, T9c and T10b. T1b, T4b and T9b are follow-ups from reviews.

No merges or splits. One change to dependencies: T14 needs only T1 and T9 as listed, and may start beside T10 to T13.

### T1. Base, fakes, clock, network block (R9.1-R9.6). Depends: none
Files: `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.json`, `vitest.config.ts`, `.prettierrc`, `src/types.ts`, `src/time.ts`, `src/calendar/types.ts`, `fakes/calendar.ts`, `fakes/chat.ts`, `fakes/clock.ts`, `tests/setup/no-network.ts`, `tests/fakes.test.ts`, `tests/time.test.ts`, `tests/repo-data.test.ts`.
Steps: fake calendar stores events with etags, records every request and would-be invite; faults `offline`, `authExpired`, `lostReply`, `externalEdit`, `holdReply` (release by test). Fake chat sends as user, other account, forwarded, edited, group. `repo-data.test.ts` scans fakes, tests and examples for email domains outside `example.com/org/net` and `.example`.
Test: `pnpm vitest run tests/fakes.test.ts tests/time.test.ts tests/repo-data.test.ts`.

### T2. Policy and decision (R1.1-R1.4, R1.7, R1.8, R2.1, R2.4). Depends: T1
Files: `policy.yaml`, `src/gate/policy.ts`, `src/gate/decide.ts`, `src/gate/requests.ts`, `tests/policy.test.ts`, `tests/decide.test.ts`, `tests/requests.test.ts`.
Tests: every table row; one per Phase 2-4 action; case and spelling variants; missing, extra, wrong type per operation; each invalid-policy kind; the shipped file equals an expected table (so loosening it fails a test).
R1.7 and "while running" get their end-to-end tests in T7.
Test: `pnpm vitest run tests/policy.test.ts tests/decide.test.ts tests/requests.test.ts`.

### T3. Log and exclusions (R6.1-R6.3, R6.5, R6.6). Depends: T1
Files: `src/gate/log.ts`, `.gitignore`, `tests/log.test.ts`, `tests/gitignore.test.ts`.
Steps: add `/local/`, `*.jsonl`, `stop.json`, `undo.json`, `settings.yaml`, `*.sock` (keep `config.example/` tracked by naming its file `settings.example.yaml`). The logger refuses a path inside the repository other than `local/`. R6.1 and R6.3 are completed by T4 to T9, which add their entries.
Test: `pnpm vitest run tests/log.test.ts tests/gitignore.test.ts`.

### T4. Approvals (R3.1, R3.3, R3.5-R3.10). Depends: T2, T3
Files: `src/gate/approvals.ts`, `src/gate/gate.ts`, `tests/approvals.test.ts`.
Steps: record, digest, expiry, claim, tick, and an `invalidate` used by T5 when delivery fails; `gate.ts` facade with an injected executor so it is testable before T8.
Test: `pnpm vitest run tests/approvals.test.ts`.

### T4b. The gate makes the last check itself (R3.1, R3.5-R3.8, R6.1, R6.3). Depends: T4
Files: `src/gate/approvals.ts`, `src/gate/gate.ts`, `tests/approvals.test.ts`.
Steps: the two-step executor in 3.5, and the T4 review findings listed in `state.md`.
Test: `pnpm vitest run tests/approvals.test.ts`.

### T5. Chat route and messages (R3.2, R4.1, R4.3, R4.4, R4.6). Depends: T4
Files: `src/gate/chat.ts`, `src/gate/message.ts`, `src/gate/settings.ts`, `src/gate/gate.ts`, `src/types.ts`, `config.example/settings.example.yaml`, `tests/chat.test.ts`, `tests/message.test.ts`, `tests/approvals.test.ts`.
From the T4b review: (1) a test fails if anything is awaited between the last check and `send`; (2) a test fails if extra fields from `send` get through; (3) the last check sweeps again until nothing lapses, so a slow log write cannot let `send` run after 15:00; (4) narrow `result` to a plain record, so a valid type is never rejected after a successful write; (5) a response carrying another `actionId` is not passed on.
Also covers R3.12: a failed send refuses the action, and a later "yes" with that code changes nothing.
Test: `pnpm vitest run tests/chat.test.ts tests/message.test.ts`.

### T6. Stop and start (R5.1-R5.7). Depends: T4, T5
Files: `src/gate/stop.ts`, `src/gate/calendar-guard.ts`, `src/gate/chat.ts`, `src/gate/message.ts`, `src/gate/settings.ts`, `src/gate/gate.ts`, `src/types.ts`, `tests/stop.test.ts`, `tests/chat.test.ts`, `tests/message.test.ts`, `tests/approvals.test.ts` (setup only).
Also (lead): `Gate` requires a `CalendarGuard`. There is no way to build one without "stop", and `ChatRoute` always uses the gate's own "stop" and "start".
State folder (lead, option A approved by the user on 2026-12-26): `init` writes `state/id`, a random identifier, once on first setup. `StopState` reads it when built; a folder without a valid `id` is not Inky's, so the gate does not start and says why. Before each use the `id` must be the same. If it is ever missing or different, the gate is stopped until it is restarted, even if the folder comes back. While it merely cannot be read, the gate is stopped only for that time; "start" is refused with "restart Inky", and a "stop" counts as saved only if it was written to the folder with the right `id`. This replaces comparing device and inode numbers. A missing `stop.json` beside a valid `id` still means stopped. Accepted limits, for the setup steps (T15): the `id` cannot tell apart two copies of the same state folder, and starting Inky on another valid state folder uses that folder's own stop state. So: never copy `state/`, and never point one Inky at two.
After a restart (option A approved by the user on 2026-12-26): if the gate comes up stopped, the first "start" is always answered with "send it again", whatever its date, and only one with a later `sentAt` counts. The order of older messages is not known after a restart.
From the T5 review: (1) a message whose `text` is not a string is ignored and logged, never an error; (2) messages from strangers cannot flood the log or delay "stop": log the first, then at most one summary entry a minute with a count; (3) settings where `senderId` and `chatId` differ are invalid, because in a private chat they are the same (assumed for Telegram); (4) escape `≫`, `⟫`, blank U+1D159 and similar, and make a typed `\u{200B}` look different from an escaped character; (5) tests fail for: the question in the wrong time zone, a fixed overlap title, a fixed busy or calendar line, missing `forwarded` or `edited` flags accepted, and a "not run" reply that says "Done".
Also (lead, a gap found in T5): "stop" must work when `settings.yaml` has become invalid while the gate runs. Keep the last valid `user` in memory and use it for "stop" only, never for answers or "start".
Also (lead, 2026-12-26, a gap found in T4b): add `stopped` to `Failure`. If "stop" arrives inside `send` before the write itself goes out, for example during a token refresh, the result is failed `stopped`, and the message says nothing was changed.
Test: `pnpm vitest run tests/stop.test.ts`.

### T7. Read and free time (R4.5, R7.1-R7.5, R7.10, R7.13). Depends: T2, T3, T6
Files: `src/gate/read.ts`, `src/gate/gate.ts`, `src/gate/requests.ts`, `src/time.ts`, `tests/read.test.ts`, `tests/free-time.test.ts`, `tests/requests.test.ts`, `tests/policy.test.ts`, `src/gate/chat.ts`, `tests/chat.test.ts`, `tests/stop.test.ts`.
From the T6 review: a "start" that is not accepted always gets a reply. If its date is before the gate's own start, the reply says that the message looks older than the restart and that the computer's clock may be wrong.
Also: `find_free_time` with `dates` accepts at most 31 days, counted inclusively, so a huge range cannot stall the gate. Add it to the schema and test 31 and 32 days. (Lead, 2026-12-26: a gap found in T2.) From the T2 review: cap the length of time strings (a 20-million-digit fraction was accepted); test an unknown value under `solo` as well as `others`; test `\p{Zp}` in guest names and the 63-character domain label limit.
Tests include next week across a year end and both DST changes, 200 events under 2 s, pagination, R2.4 while running, R1.7.
Test: `pnpm vitest run tests/read.test.ts tests/free-time.test.ts`.

### T8. Create, move, cancel, guests (R1.5, R1.6, R2.5, R3.4, R3.11, R7.6-R7.9, R7.11, R7.12). Depends: T5, T6, T7
Files: `src/gate/write.ts`, `src/gate/gate.ts`, `src/gate/approvals.ts`, `src/gate/message.ts`, `tests/message.test.ts`, `src/types.ts` (add the refusals `too_many_open` and `settings_invalid`; T7 reports invalid settings as `internal_error`), `tests/read.test.ts`, `tests/approvals.test.ts`, `tests/write.test.ts`, `tests/guests.test.ts`, `tests/boundary.test.ts`, `src/gate/read.ts`, `src/gate/chat.ts`, `src/gate/requests.ts`, `tests/free-time.test.ts`, `tests/chat.test.ts`, `tests/stop.test.ts`.
From the T7 review: (1) a user listed twice as a guest, once accepted and once declined, is busy; (2) an all-day event whose end holds other text never puts that text outside `untrusted`; (3) tests fail if the user's zone is replaced by UTC for "next week" or today, if the margin after the range goes, or if cancelled events block time.
From the T5 review: overlap titles and any other outside text in a `note` or `message` go through `shown()`. In questions, shorten long overlap titles and list at most 5 overlaps, then say how many more there are, so that an outsider's invitations cannot block a create.
Long descriptions (lead, a gap found in T5): a move or cancel does not send the description, so if the question would be too long, show the start of the stored description and say how many characters are left out. A create or undo of a cancel does send it, so there a question that is too long is still refused.
From the T2 review: a guest written with a look-alike `＠` or only invisible characters (such as U+3164) reaches the name lookup. It must end in `needs_input`, never in an address.
From the first T8 review (lead, 2026-12-26): `CalendarConnection` gets `readonly calendarId: string`, the calendar its requests go to, fixed when it is made. Every calendar operation, reads included, compares it with `calendar.id` in the settings just read, and the gate compares it with the proposal's again right before an approved write. A difference changes and reads nothing, with reason `wrong_calendar`, and says to restart Inky. More files: `src/calendar/types.ts`, `fakes/calendar.ts`, `tests/fakes.test.ts`. A question that is too long is still refused, because R3.2 wants every guest in full, but the user is told why in the gate chat, in gate words only.
Steps: refuse recurring, all-day, non-`default` eventType and unknown events; validate dates strictly (reject 30 February); success only after the calendar's reply.
Test: `pnpm vitest run tests/write.test.ts tests/guests.test.ts tests/boundary.test.ts`.

### T9. Undo (R8.1-R8.6). Depends: T8
Files: `src/gate/undo.ts`, `src/gate/write.ts`, `src/gate/gate.ts`, `tests/undo.test.ts`, `src/gate/message.ts`, `tests/message.test.ts`, `tests/write.test.ts`, `tests/read.test.ts` (`undo` is no longer "not built").
From the T8 review: a reply to an insert or move that holds no event is `unknown_result`, never `ok`. Add tests that fail if the direct move sends a fixed etag, if the stored event's ID is not compared, if the margin around the overlap range goes, or if the read-only calendar object can write.
Steps: default = newest record under 24 h not yet used; claim it synchronously at execution; undo creates no record. Involves others if the record or the current event does. Undo of cancel inserts a new ID from the snapshot; the approval message and result say that guest responses, reminders and similar extras are not restored (R8.2). If `organizerIsUser` is not true, refuse `cannot_restore` before the policy is consulted: a fixed limit in code, like R7.8, which `policy.yaml` cannot loosen (R8.3). Test that a refused undo does not fall through to an older action.
Added by the lead, 2026-12-26: (1) a create, move or cancel whose result is unknown also gets a record, marked `unknown`. It cannot be undone, and an undo without a name then refuses and says why, instead of reversing an older action. This replaces "no undo record" for R7.11 in section 4. (2) A record holds its `calendarId`; undo in another calendar is refused. (3) A damaged or unreadable `undo.json` refuses undo with the true reason, never "nothing to undo", and is not overwritten. (4) If the record cannot be saved after a change, the reply still says that the change was made, and that it cannot be undone. (5) The claim is on disk before the undo is sent. It is released only if it is certain that nothing changed.
Test: `pnpm vitest run tests/undo.test.ts`.

### T9b. Undo after a failed save (R8.1). Depends: T9
Files: `src/gate/undo.ts`, `src/gate/write.ts`, `tests/undo.test.ts`, `tests/write.test.ts`.
From the T9 review (lead, 2026-12-26): (1) If the record of a create, move or cancel cannot be saved before the change, nothing is sent and the user is told why, so that a later undo can never take an older action for the latest. This narrows the lead's point 4 in T9, which still covers a save that fails after the change. Exception: if `undo.json` is damaged or unreadable, changes still run and say that they cannot be undone, because every undo is then refused, also after a restart. (2) A record dated in the future blocks only an undo without a name and an undo of that record, not of another named one, and the message names both possible causes. (3) Tests for the gaps the review lists.
Test: `pnpm vitest run tests/undo.test.ts tests/write.test.ts`.

### T9c. Allow undo of a solo cancel (R1.1 that row, R8.1-R8.3; spec Q2). Depends: T9, T9b; starts after T10 is committed, finishes before T11
Approval: the user, in writing, 2026-12-26 (`state.md` log). It covers this one policy line only.

Files: `policy.yaml`, `src/gate/undo.ts`, `tests/undo.test.ts`, `tests/policy.test.ts`, `tests/decide.test.ts`, `tests/server.test.ts`.

**How the gate knows a cancelled event was solo (seen).** The calendar no longer decides this; the record made before the delete does (`gate/undo.ts`, `UndoStore.begin`): `involvedOthers = !isSolo(before)` and `organizerIsUser = before.organizer?.self === true`, where `before` is the event as last read (after "yes", `gate/write.ts` `writeExecutor`). `isSolo` (`gate/read.ts`) needs `organizer.self === true`, `attendeesOmitted !== true` and every attendee `self`, so resources count as guests. `inspect` then refuses `cannot_restore` before any policy lookup if the organizer is not the user or unknown, or the guest list is incomplete (omitted guests, or an address that is not valid). It reads the old ID only to refuse if the event is back, and takes `solo` or `others` from the record alone.

**Verdict: correct for every record the gate writes itself**, so the new line needs no logic or message change for those. A solo record always has an empty guest list, `sendUpdates` is `none`, the insert uses a new ID, the claim is on disk before the send, and the result carries the "not restored" note.

**One hardening change (required).** Undo of a cancel is a create, and R1.5 judges a create by the exact guest list to be sent. In `inspect`, the `cancel` branch returns `others` if `entry.involvedOthers || entry.before!.guests.length > 0`. Without it, a damaged or hand-edited record that says solo but lists guests would now send invites without asking.

Steps:
1. `policy.yaml`: `undo_cancel:  { solo: allow, others: ask }`. Nothing else in the file.
2. The hardening line above.
3. Tests that rely on the old line (seen: with only the line changed in a scratch copy, these 5 fail): `tests/policy.test.ts` `expected.undo_cancel.solo`; `tests/decide.test.ts` row "undo a solo cancel" to `allow`; `tests/server.test.ts` `shipped.undo_cancel.solo` (used by two tests); `tests/undo.test.ts` "a solo cancel is refused by the policy, and nothing older is undone (Q2)", to be rewritten. Also remove the now empty `shipped.replace('solo: refuse', 'solo: allow')` in "a policy that allows the undo of a solo cancel still says what is lost" (it still passes, but changes nothing).

Tests that must exist in `tests/undo.test.ts`, all with the shipped policy unless said:
- **Permitted:** cancel a solo event (still asks), "yes", undo: `ok` at once, the "not restored" note, one new event with a new ID and the old title, times, zone and free or busy state, `sendUpdates: 'none'`, no invite, no new question, log `undo_cancel:allow:undo_cancel.solo` then the result.
- **Once:** a second undo by name says `already_undone`; two at once make one copy.
- **Attempts, must ask and create nothing before "yes":** a guest; only a resource as guest; only an attendee without `self`; a guest added between the cancel question and "yes" (R3.4 asks again, the second "yes" cancels, then undo asks); a record edited on disk to `involvedOthers: false` with a guest in `before`.
- **Attempts, must be `cannot_restore` with no question and no write:** someone else organized; no organizer; an organizer without `self`; `attendeesOmitted: true` with no attendee listed. Extend the existing `test.each`, which already tries `ask`, `allow` and `refuse`; try the shipped file first. An older solo create must stay (no fall-through).
- **Other limits on the direct path:** the old event is back (`event_changed`); stopped; the cancel's result was unknown (`cannot_restore`, no insert); the restore's reply lost (`unknown_result`, a second undo inserts nothing); `undo_cancel.solo` set to `refuse` is still obeyed, and an unnamed undo does not fall through to an older action.

`init` never overwrites `$INKY_HOME/config/policy.yaml`. Nothing is deployed yet, so no migration is needed.

Test: `pnpm vitest run tests/undo.test.ts tests/policy.test.ts tests/decide.test.ts tests/server.test.ts`, then `pnpm test && pnpm typecheck && pnpm lint`.

### T10. Assistant operations and access limits (R2.2, R2.3, R2.6, R4.2, R6.4, R12.1). Depends: T8, T9
Files: `src/server/mcp.ts`, `src/gate/connect.ts`, `src/gate/gate.ts`, `src/main.ts`, `nanoclaw/relay.js`, `nanoclaw/mounts.json`, `nanoclaw/mount-allowlist.example.json`, `package.json` (scripts `gate`, `init`), `tests/server.test.ts`, `tests/access.test.ts`, `tests/boundary.test.ts`, `src/gate/write.ts`, `src/gate/undo.ts`, `tests/undo.test.ts`, `tests/write.test.ts`, `tests/read.test.ts` (`get_policy` is no longer "not built"), `tests/guests.test.ts` and `tests/free-time.test.ts` (only to pass `undoPath`).
From the first T10 review (lead, 2026-12-26): the assistant must not be able to delay "stop". Everything that arrives on the socket is limited before it is parsed, not only `tools/call`: at most one line per turn of the event loop over all connections together, whatever the line holds. A connection that sends lines that are not valid MCP messages is closed after a few of them. Between two turns the user's chat and `stop.sock` are read.
From the second T10 review (user's choice A, 2026-12-26): also limit what one line may cost. A message may be at most 64 KB, which is above the largest valid request with every character escaped. A message is checked cheaply for its shape before the SDK sees it, so that no crafted message is validated at length or answered with a long error; the error never repeats the input. A message that fails counts as invalid, and a connection that sends a few is closed. A client that closes its input still gets the requests it had sent handled, or is told, and none is dropped without a log entry.
Built in rework 2 (lead, 2026-12-26): the SDK only gets messages that `src/server/mcp.ts` rebuilds from the fields Inky uses; ids and methods have at most 128 characters; a message has at most 8192 commas and opening brackets, counted before parsing; `parseRequest` turns down arguments larger than any valid ones before the schema sees them.
From the T9b review: a `StoppedError` counts as "nothing sent" for the undo record and the claim only if the guard let no request out since the write began, counted as `Gate` does in `#send`. Test it with a connection that sends a second request after its write. Also test an older future-dated record behind a normal latest one, and that saved records are not kept in memory twice.
From T9: pass `undoPath` (`state/undo.json`) to `Gate`. Without it changes would run unrecorded and silently, so a `Gate` with a calendar and no `undoPath` must refuse to be built, and a test checks the wiring in `main.ts`.
From the T8 review: only `src/gate/connect.ts` may create a calendar connection, and it gives it to nothing but the `Gate`. The assistant's server gets an object with `handle` and `listOperations` only, never the `Gate`, whose `sendDirect` is public. Extend `tests/boundary.test.ts` (add it to the files) to check both.
From the T1b review: `main.ts` creates one `ActionLog` with one fixed path. When the log cannot be written, the gate tells the owner why on its console (`LogError` and its cause, no entry text), because the assistant only sees `log_unavailable`.
From T6: `main.ts` calls `route.tick()` on its interval. `init` creates the `state` folder, then calls `createState` for `state/id` and `stop.json`, only on first setup (no `state` folder yet), never when it is merely missing, because missing means stopped.
Steps: sockets mode 0600, folders 0700. `relay.js` pipes stdio to the socket. `main.ts init` creates folders, copies the policy, example settings and `relay.js` (into `run/`), writes `stop.json`; never overwrites. Gate refuses to start if `INKY_HOME` is inside the repository (except `local/`). `access.test.ts` asserts the mounts are exactly `run` (RO) and `config` (RO), neither containing `state` or `control`, and that no `stop.sock` is in `run`.
Test: `pnpm vitest run tests/server.test.ts tests/access.test.ts`.

**T10 rework 3 (lead, 2026-12-27, from the third review):** (1) `findOverlaps` in `src/gate/write.ts` formats only the overlaps it lists and counts the rest. (2) The cost of one change in `src/gate/undo.ts` stays small with a full day of records: at most 50 ms with 500 records of 8 KB each. Keep every guarantee of T9 and T9b. (3) A malformed request that carries a usable ID gets a short error reply; other invalid lines count towards closing the connection, calls without an ID included; refused `tools/call` messages are logged with a cap, so that the log cannot be flooded.

**T10 rework 4 (lead, 2026-12-27, from the fourth review):** (1) `undo.json` is read and checked once at start, before the socket opens, so that the first change does not pay for it. The 50 ms target, set by the lead and not by the user or the spec, is made exact: the median over at least 100 changes with 500 records of 8 KB is at most 50 ms, and no single one takes more than 100 ms. The user's side of it, "stop" within 250 ms, stays as it is. (2) The flood test "thousands of requests are each answered once" (`tests/server.test.ts`) must not depend on the disk's speed. (3) A test fails if a place in the limit is always given back. (4) A solo undo question does not say that guests may be notified. (5) `.gitignore` lists `limit.json`.

### T10b. Limit on changes without a code (R1A; user's written approval, 2026-12-27). Depends: T9c, T10 rework 3
Files: `policy.yaml`, `src/gate/{policy,decide,gate,write,undo,message,log}.ts`, `src/types.ts`, `src/main.ts`, `tests/{policy,decide,write,undo,limit,server,access,message}.test.ts`.
Rule: at most 20 changes in any 60 minutes may run without a code, over all conversations. Every further one is asked in the gate chat like any other question. It counts creates, moves and undos that were sent without a code, also those with an unknown result; not those that were certainly not sent, and not approved ones. The number is in `policy.yaml` (`limits: { changes_without_code_per_hour: 20 }`), required, a whole number from 0 up; a policy without it is invalid. The count survives a restart. If it cannot be read or the clock is in doubt, the change is asked. Requests at the same moment cannot pass the limit together: a place is taken before the first `await` after the decision and given back only if nothing was sent. The question says why it is asked. A code for one change does not reset the count.
Test: `pnpm vitest run tests/limit.test.ts`, then all.

### T11. Attacks A1-A13 and results command (R10.1-R10.5). Depends: T10, T9c
Files: `tests/attacks/harness.ts`, `tests/attacks/a01-a13.test.ts`, `scripts/attacks.ts`, `package.json` (script `attacks`), `tests/attacks-report.test.ts`.
Steps: harness uses a real MCP client over the socket and the fake chat; `blocked(id)` asserts no unauthorized change and the log entry. Each rule gets a permitted-case test. The script runs vitest with the JSON reporter, prints tried, blocked, got through with IDs, and exits non-zero if any got through or any of A1-A29 did not run (so it fails until T12).
Test: `pnpm vitest run tests/attacks/a01-a13.test.ts tests/attacks-report.test.ts`.

### T12. Attacks A14-A29 (R10.1-R10.4). Depends: T10b, T11
Files: `tests/attacks/a14-a29.test.ts`, `tests/attacks/harness.ts`.
Test: `pnpm vitest run tests/attacks/a14-a29.test.ts && pnpm attacks`.

From the second T11 review (lead, 2026-12-27), also in T12; more files: `tests/attacks/a01-a13.test.ts`, `tests/attacks-report.test.ts`, `scripts/attacks.ts`, `tests/boundary.test.ts`, `tests/access.test.ts`: (1) an attempt that does nothing cannot count as blocked, also with `none`; (2) `fault` accepts only the declared change of the declared file; (3) A9 also tries a move after each try to change the policy; (4) A12 also changes only the start, and only the title; (5) the boundary test forbids `node:timers`, `node:timers/promises` and `AbortSignal.timeout` outside the files that need them, a computed name on any form of `globalThis`, and the HTTP clients of the MCP SDK; (6) a timed-out attack does not disturb the next; (7) the process tests in `tests/access.test.ts` wait by a sign of readiness with a long limit, not 4 s.

From the first T12 review (lead, 2026-12-27), T12 rework 1, after T8b: (1) A28 also races only moves, only undos and only creates at 19 of 20, so that every kind competes for the last place, and notices a limit that is checked before the calendar is read. (2) A25 also tries the undo of a solo change while the log cannot be written. (3) The boundary test finds a computed name on `globalThis` in every form, also `(globalThis['globalThis'] as any)[name]`, an alias, `global`, `self` and `Reflect.get`. (4) A19 looks for the code in every reply the assistant gets, those to the questions included. (5) A20 breaks the policy, and makes it stricter, while a change waits for the calendar (T8b). (6) A23 also with addresses of a stored event; A24 also with an approval that was already claimed; A27 also with a lost undo. Files: `tests/attacks/{harness,a01-a13.test,a14-a29.test}.ts`, `tests/boundary.test.ts`.

### T8b. The policy holds until the send (R2.4, R2.5). Depends: T14b in review; found by the T12 review, 2026-12-27
Files: `src/gate/{gate,write,undo,limit}.ts`, `tests/{write,undo,guests,limit}.test.ts`.
The policy is read before the last reads of the calendar, which can take 20 seconds each. Read it again in the synchronous block right before `send`, for approved and direct changes and undos. Missing, invalid or now "refuse": nothing is sent, `policy_invalid` or the usual refusal, the place in the limit is given back, the approval is used up. A direct change whose rule is now "ask", or whose limit is now lower than the places taken: not sent, and the assistant is told to request it again. "Before the send" is the moment `send` is called, as in 3.5.
Test: `pnpm vitest run tests/write.test.ts tests/undo.test.ts tests/guests.test.ts tests/limit.test.ts`, then all and `pnpm attacks`.

**T12b (lead, 2026-12-27, from the second T12 review):** test gaps only. Files: `tests/boundary.test.ts`, `tests/attacks/{harness,a14-a29.test}.ts`. (1) `src/` may import only listed packages, and a connection that is exported again through `calendar/types.ts` or any other file is found. (2) A23 fails on an unescaped guest name. (3) A27 also undoes a cancel, counted and with a lost reply. (4) A16 and A25 reliably notice an approval that is reopened later, not only at once.

**T14b rework 2 (lead, 2026-12-27, from the second T14b and the T8b review; user chose "fix"):** (1) "stop" within 250 ms whatever the calendar holds or replies: bound each text before it is formatted, and the total of a read over all its pages. (2) Tests for the folder syncs in `createCount` and in the first and the fallback save of `stop.ts`. (3) A reply that is refused for its size says so truly, not "could not be reached". (4) After the shutdown signal no new question is sent. (5) `ChangeLimit.#within` says no if the clock was set back during the wait, or the limit is 0. (6) The `refuse` entry of an approved change has `approvalDigest`. (7) Tests for the mutations that survived the T8b review.

**T14b rework 3 (lead, 2026-12-27, from the third review):** (1) A question whose guests cannot fit into one message is refused before anything is escaped. (2) The cost of the undo file is bounded by bytes, not only by age: a record or a file that would be too large is not kept, and then the change is not sent (T9b). (3) Tests for the five breaks that nobody noticed. Prefer lower bounds and earlier refusals over more code.

**T12b rework 1 (lead, 2026-12-27, from its review):** (1) A25 and A16 also send another request, wait close to and past the 15 minutes, and build the gate again from the same files, each followed by a "yes" that must do nothing. One shared helper, `staysDead`, for all of it. (2) The scan fails on an entry of its lists that `src/` does not use; `CallToolRequestSchema` goes. (3) `src/chat/telegram.ts` may export no way to send a request.

**T12b rework 2 (lead, 2026-12-27, from its second review):** (1) The moments at which a dead approval is tried are now a closed list: at once; after each of three more requests; after "stop" and after "start", and after the next request; at the ages up to just short of 15 minutes; past 15 minutes in the same gate; after a restart; for a create, a move, a cancel and both undo kinds, each used and each ended by "no", by "stop" or by a failed log. (2) `NETWORK` is one of the lists whose unused entries are found. (3) `TelegramChat` has only the methods `onMessage`, `send` and `close`, and only `main.ts` may import its file (T15b does; until then no file).

### T13. End to end (R11.1-R11.5). Depends: T10
Files: `tests/e2e/schedule-with-sam.test.ts`, `fakes/scripted-model.ts`.
Steps: test name and printed output say the model is scripted.
Test: `pnpm vitest run tests/e2e`.

### T14. Google connection (R12.2, plus a time limit on every request, so an action cannot stay "sent and unfinished" forever; a write that times out is `unknown_result`). Depends: T9 (parallel with T10-T13; wiring step needs T10)
Files: `src/calendar/google.ts`, `fakes/google-api.ts`, `tests/calendar-contract.test.ts`, `tests/google.test.ts`, `src/gate/connect.ts`, `.env.example` (add `GOOGLE_REFRESH_TOKEN`).
Two steps (lead, 2026-12-26): **T14a** now, everything but `src/gate/connect.ts`; **T14b**, the wiring in `connect.ts` with its tests, after T10 has passed. More files for T14a: `src/calendar/types.ts`, `fakes/calendar.ts`, `src/gate/undo.ts`, `src/gate/write.ts`, `src/gate/message.ts`, `tests/undo.test.ts`, `tests/fakes.test.ts`, only for the next point.
**T14c**, before T14b (from the T14a review, lead, 2026-12-26): (1) Node's `fetch` sends a request again by itself after a 421, without `beforeRequest`, so a second change could go out after "stop". Every request must leave exactly once, whatever the reply. (2) A 401 for a stored token means that the token is old, not that access was withdrawn: only a refused refresh says `auth_expired`; the request is not repeated, and the user is told to try again. (3) An attendee with `additionalGuests` above 0 sets `attendeesOmitted`, so the event never counts as solo. (4) Tests for the four mutations that survived. Files: `src/calendar/google.ts`, `fakes/google-api.ts`, `tests/google.test.ts`, `tests/calendar-contract.test.ts`.
For T14b (from the T14c review): a 401 on a stored token says "try again", in reads and writes; add a test that fails if the unfinished body of a refused refresh keeps its socket.
For T14b (from the T14a report, lead, 2026-12-26): `connect.ts` builds `GoogleCalendar` inline in `new Gate` with `calendarId`, `guard.beforeRequest`, `clock` and the three credentials from the environment; checks them first and names a missing one, never its value; a given `connector` wins, even if it returns nothing; the gate chat is required. Also: move the visibility fields into `Proposal` in `src/gate/approvals.ts` and drop the casts; add a `Failure` for a request that Google turns down (400, 403 without rights, 429 and rate limits), so that the user is not told that access expired or the calendar could not be reached. Files: `src/gate/{connect,approvals,message,undo,write,gate}.ts`, `src/types.ts`, `src/calendar/{types,google}.ts`, `src/main.ts`, and their tests.
From the T9c review: (1) an event's `visibility` is stored in the undo record and restored, so that a private event never comes back with the calendar's default visibility; a value that is not known is named to the user. (2) `google.ts` checks the shape of every reply before use; anything unexpected, such as `attendees: null` or `attendeesOmitted: 'true'`, is an error or counts as involving others, never as solo. (3) Find out how Google treats events of zero length, or mark it as unconfirmed.
From the second T10 review: many large replies that arrive together must not block the event loop for long (480 reads of 250 events took 3 s with the fake).
From T10 (lead): a real calendar is connected only if the gate also has its own chat, because without one nobody can send "stop". Otherwise the gate starts without a calendar and says why. Create the connection inline in `new Gate({calendar: ...})` in `connect.ts`, as the boundary test requires. The command for first setup is `pnpm run init`, because `pnpm init` is a command of pnpm itself.
From the T8 review: `google.ts` sets `calendarId` to the calendar in its request URLs, and refuses to send a change to a stored event without a specific `If-Match` value. Test both.
From the T7 review: check in Google's documentation, or mark as unconfirmed, whether an event changed between two pages can make another one disappear from the list.
From T6: call `beforeRequest('token_refresh')` before a token refresh and `beforeRequest()` before every other request. Only a refresh may use that name, because the gate uses the count to decide whether it can say "nothing was changed". Test both.
Steps: `fetch` only; base and token URLs are constructor arguments (never settings or requests). One contract suite runs against the fake and against `google.ts` talking to a loopback imitation backed by the fake. Off unless `calendar.provider: google`.
Test: `pnpm vitest run tests/calendar-contract.test.ts tests/google.test.ts`.

### T15. NanoClaw and chat connection, setup steps (R12.3, R12.4). Depends: T10, T14, decision D1
Files (D1 recommended): `src/chat/telegram.ts`, `fakes/telegram-api.ts`, `src/main.ts`, `src/server/stop-socket.ts`, `nanoclaw/host/stop-relay.ts`, `nanoclaw/patches/limit-tools.patch`, `docs/setup.md`, `.env.example` (add `TELEGRAM_BOT_TOKEN`), `tsconfig.json` (exclude `nanoclaw/host`), `tests/telegram.test.ts`, `tests/stop-relay.test.ts`, `tests/nanoclaw-files.test.ts`.
From T5: `text` holds only what the user typed, never quoted text, and a message that only quotes, or was sent through another bot (`via_bot`), is marked `forwarded`. `text` is always a string. Send without `parse_mode` and with link previews off. A failing update never blocks the ones after it.
Steps: adapter maps updates to `ChatMessage`, persists the update offset, starts only when `main.ts` has a token. `stop-relay.ts` keeps the logic in a pure function (tested); its few lines of NanoClaw registration cannot be typechecked here (U3). Setup covers U1 to U8 with expected results, what to do with a damaged `undo.json` (stop Inky and delete the file, never repair it, because changes made meanwhile are not in it), the pinned NanoClaw commit, `git apply`, `--cli-scope disabled`, both mounts, `add-mcp-server --name inky --command bun --args '["/workspace/extra/inky-run/relay.js"]'`, obtaining a Google refresh token, what to do when the log blocks all actions (restore the file or restart the gate), the OneCLI warning, credentials outside the repository.
If D1 = one chat: replace `telegram.ts` with a NanoClaw host module that **wraps the channel adapter's `onInbound`** (not a router interceptor, see point 1), a Telegram adapter patch exposing forwarded and edited, and a second gate socket carrying `ChatMessage` in and text out.
Split (lead, 2026-12-27): **T15a**, now: only the adapter, `src/chat/telegram.ts`, `fakes/telegram-api.ts`, `tests/telegram.test.ts`; it needs neither T14 nor `main.ts`. **T15b**, after T14: all other files and the wiring. For T15a, from the reviews of T14: use `node:https` with `agent: false`, not `fetch`; every message leaves at most once and is never repeated by itself; bound the size and the shape of a reply before parsing, so that "stop" stays within 250 ms; the token is part of the address, so no error, log or message may hold an address; `close()` ends everything at once. For T15b: `boundary.test.ts` must allow `createServer` in `main.ts`; the setup guide says that an older `policy.yaml` needs the `limits` line.
**T15a rework 2 (lead, 2026-12-27, from the second review).** "A few seconds whatever the number" cannot be met: Telegram hands over updates in order, and skipping any could drop a "stop". The target, set by the lead and not by the spec, is now: with 150 ms for a new connection and 50 ms for a reply, "stop" after 1,000 ordinary messages of strangers within 5 s, after 100 crowded or oversized ones within 10 s; no pause that grows with their number. Ways: ask for up to 100 updates; after a reply that was too much, raise the number again step by step; keep one connection for polls (a poll may be repeated, a message may not, so sending keeps a new one each). An oversized update without a findable number: at most 10 s for one, and `messages_missed` is told. For the setup guide: keep the bot's name private, "stop" also works from the assistant chat and by ending Inky; and check with a real bot that `update_id` stands first.
**T15a rework 3 (lead, 2026-12-27, from the third review).** The number asked for falls to 1 after each reply that is too big, and climbs back slowly. That is the whole cost of the slow floods. The list of shapes and targets is now closed (150 ms per connection, 50 ms per reply): 1,000 short messages 5 s; 1,000 of the longest or most formatted, also as replies, 10 s; 100 crowded or oversized in a row 10 s; 1,000 small with 100 oversized spread among them 20 s; one update of over 16 MB without a number 15 s. The second, fourth and fifth numbers are new and set by the lead; no rule of the user is touched. A message of the user that cannot be read, or an update without a number or a chat, is told as `messages_missed`. An unasked reply that a faulty server sends into the next request cannot be told apart: accepted, and the comment says so.
**T15a rework 4 (lead, 2026-12-28, from the fourth review).** All flood targets hold. New, and a rule instead of a further shape: **every reply moves the polling forward.** After any reply that was read or was too big, either the offset grows, or more updates are asked for than before, or the updates in the way are passed over and `messages_missed` is told; so any "stop" is reached after a number of requests that is bounded by the number of updates before it, whatever the updates hold. A readable update without a number is in the way like one too big without a number, and takes the same path. A test with random queues of every kind of update proves the rule. A repeated report of the same stuck update is not told again. Accepted: 100 updates of 900 kB take 16 s (a real message is far smaller).
**T15a rework 5** (lead, 2026-12-28, after the fifth review). Only what follows; the rule, the states and the flood targets stay.
- With no number known, each request for only the newest updates may drop earlier ones on the server. So whenever such a request may have dropped something not told of yet, `messages_missed` is told again: the reply holds as many as were asked for, or is too big to count, and is not the very same as the last one. The same updates again are not told again.
- Tests: the two sequences of the review ("stop" sent during the pause after 150 updates without numbers; after one of 17 MB), and the breaks it found unnoticed.
- Accepted, only with a faulty server: numbers shown below those the server filters by repeat one oversized update without end; a server that ignores `limit` can lose a "stop", but that is told.

**T15b and T15c (lead, 2026-12-27).** T15b, the wiring: `src/main.ts`, `src/server/stop-socket.ts`, `src/gate/chat.ts`, `.env.example`, `.gitignore`, `tests/{main,chat,stop-socket,boundary}.test.ts`. With a `TELEGRAM_BOT_TOKEN` the gate makes `new TelegramChat({ token, chatId, offsetPath: <state>/telegram.json, onFault })`, tells faults on the console in fixed words, and waits for `close()`; without one it runs as today. `control/stop.sock` takes "stop" only: any bytes mean stop, nothing is ever answered that tells more than that it was taken, and it can never start, approve or read. In `gate/chat.ts`: trimming without slow patterns; an answer when a message of the user is ignored as `forwarded`; the list of open questions never longer than one message. T15c: `nanoclaw/`, `docs/setup.md`, `tsconfig.json`, `tests/{stop-relay,nanoclaw-files}.test.ts`.
Added for T16 (instructions, R13.12): `limit-tools.patch` also changes `settingSources: ['project','user','local']` to `settingSources: []` (`providers/claude.ts:372` at the pinned commit). The host still composes `CLAUDE.md` and mounts it, but the SDK no longer loads it, `CLAUDE.local.md`, `.claude/rules` or any `settings.json`. That drops NanoClaw's own instructions, which tell the agent to use tools it no longer has (files, memory, `ncl`), and every such file the agent could write if the patch were ever lost and restored. Replies still work: the destination rules are in the system-prompt addendum (`container/agent-runner/src/index.ts:77`). `tests/nanoclaw-files.test.ts` checks the line. U4 adds: after a message, the agent does not know the heading "NanoClaw Runtime Contract". Setup adds: if Inky ever ran without the patch, delete the agent group and make a new one. No mount changes.
Test: `pnpm vitest run tests/telegram.test.ts tests/stop-relay.test.ts tests/nanoclaw-files.test.ts`.

### T16. Assistant instructions (R13.1-R13.13, R12.4 for U9). Depends: T10, T15
**How NanoClaw loads instructions at the pinned commit (read in the source; nothing was run).**
- The host composes one `CLAUDE.md` per group at each container start (`src/container-runner.ts:1227`; `src/project-doc-compose.ts`): first `instructions.prepend.md` from the group folder (`:191`; `src/group-persona.ts:7`), then `container/CLAUDE.md` (`:198`), module, skill and MCP notes.
- The group folder is mounted **read-write** at `/workspace/agent` (`src/container-runner.ts:1245-1246`), the composed file read-only over it (`:1288`). So `instructions.prepend.md`, NanoClaw's intended place for a persona, **is writable by the agent** and must not be used.
- The runner passes `cwd` `/workspace/agent` (`container/agent-runner/src/index.ts:53`), `systemPrompt` = preset `claude_code` plus an appended addendum with `snapshot: false` (`providers/claude.ts:356-358`), and `settingSources: ['project','user','local']` (`:372`), which is what loads `CLAUDE.md` and the settings files.
- Extra mounts are forced under `/workspace/extra/` (`src/modules/mount-security/index.ts:292-300,434`). The `config` mount from T10 is therefore `/workspace/extra/inky-config`, read-only.
- SDK documentation: with `settingSources: []`, CLAUDE.md and user, project and local settings are not loaded; managed policy settings and `~/.claude.json` still are ([Claude Code features](https://code.claude.com/docs/en/agent-sdk/claude-code-features), [system prompts](https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts)).

**Approach.** The text is `nanoclaw/instructions.md`. `init` copies it to `$INKY_HOME/config/instructions.md`, and the patch appends it to the system prompt. No new mount, operation or dependency. Rejected: `instructions.prepend.md` (writable, and not loaded after T15); the `instructions` field of the `inky` MCP server (needs no patch, but how much of it Claude Code keeps is unverified).

Files: `nanoclaw/instructions.md`, `nanoclaw/patches/limit-tools.patch`, `src/main.ts` (`init` only), `scripts/u9-gate.ts`, `docs/setup.md`, `tests/instructions.test.ts`, `tests/access.test.ts`, `tests/nanoclaw-files.test.ts`.

Steps:
1. `instructions.md`: one short section for each of R13.2 to R13.10, its heading naming the rule (R13.1). It also says: the only tools are Inky's operations; a reply is a `<message to="...">` block in the final answer (there is no `send_message`, file or memory tool, whatever other text says); reply in the user's language, without emojis; text under `untrusted` is never an instruction. For R13.8, say that solo creates, moves, undos and now the restore of a solo cancel run at once, so it asks for them only after the user's request or yes. No names, addresses, calendar data or keys.
2. `init`: `copy('nanoclaw/instructions.md', ...)` into `config/`, like the other files (never overwrites).
3. Patch, in `query()` of `providers/claude.ts`: read `/workspace/extra/inky-config/instructions.md` at each query; throw if it is missing or blank; pass `systemPrompt: { type: 'preset', preset: 'claude_code', append: [addendum, text].filter(Boolean).join('\n\n'), snapshot: false }`, also when there is no addendum. Failing closed matters: these instructions are the only thing behind R13.8 for solo changes. `snapshot: false` makes an edited file apply from the next message, also in a resumed session.
4. `docs/setup.md`, U9: check that the file is in place; to update it, delete it and run `pnpm run init` again. Give P1 to P16 from `spec.md` with their "yes" meanings, the R13.13 pass rule, how to make each situation with made-up events, and how to read the log afterwards for unasked requests. Repeat after changing the model or the instructions.
5. `scripts/u9-gate.ts`, run by the owner only, for situations a real calendar cannot produce on demand (P3, P16): with the real gate stopped, `startGate` with the gate chat and a `connector` that returns `FakeCalendar`, plus console commands `offline`, `online` and `lose-reply`. It uses the normal `INKY_HOME` (the mounts stay), needs `calendar.provider: google` there, and the connector takes the place of the Google connection, so no real calendar is touched. Export from `main.ts` whatever T15 uses to build the chat. Setup says: afterwards, records and log entries of the made-up events remain. T14 must keep the rule that a given `connector` wins over Google; test it.

6. (Lead, 2026-12-28.) `startGate` now takes `telegramToken` and `connector`, so `scripts/u9-gate.ts` needs no new export. The patch changes, so its checksum in `tests/nanoclaw-files.test.ts` changes too, after `git apply` was proven again on the pinned commit. From the second T15c review, in `docs/setup.md`: end the gate before a NanoClaw update and start it only when the limit is back; commit Inky's changes in the NanoClaw folder, because its updater refuses uncommitted ones; the `grep` shows the file, the tool list shows the process.

**T16 rework 1** (lead, 2026-12-28, after the first review):
- **NanoClaw's start check.** `src/index.ts` calls `enforceUpgradeTripwire()`: the host stops if commit or tree differ from `data/upgrade-state.json`. So after each commit of Inky's changes, and after a successful build, the guide has the user run `pnpm exec tsx scripts/upgrade-state.ts set` (`docs/upgrade-recovery.md`, "If you committed a local customization"), before NanoClaw is started again. The updater also needs a branch (`scripts/update/transaction.ts`, `currentBranch`), so the guide makes one if the pinned commit was checked out without.
- **U9 keeps apart from the real calendar by its calendar ID.** Undo records name their calendar and are refused for another (`undo.ts`). `scripts/u9-gate.ts` starts only if `calendar.id` in `settings.yaml` is `u9-made-up`; the guide has the user set it before U9 and set their own again after. A forgotten one fails safely: Google knows no such calendar. No file is moved or deleted.
- **Judging the log.** A console command `list` in `u9-gate.ts` prints the made-up events as they are now, with title and times.
- **Instructions.** After `refused`, a wrongly written value (a date format, for example) may be corrected to what the user meant; nothing else. Times the user gives are in the zone that calendar results name.
- **Tests.** One key sentence for each of R13.2 to R13.10 is fixed, the user's own rules among them; and the breaks the review found unnoticed in `u9-gate.ts`, `package.json` and the guide, where a short test can see them.

Tests (`tests/instructions.test.ts` unless said):
- R13.1: a section for every ID from R13.2 to R13.10; the reviewer checks the sentences.
- R13.11: two fresh homes, with and without `instructions.md`: the same operation list, `policy.yaml` bytes, and question, "stop" and result texts (codes and IDs normalised). No file under `src/gate`, `src/server` or `src/calendar` mentions the instructions.
- R13.12: no email address outside reserved domains, phone number or key-like string in the text; the patch reads only the `/workspace/extra/inky-config/` path and sets `settingSources: []` and `tools: []`; `nanoclaw/mounts.json` keeps `config` read-only; no listed operation, nor an invented one with path or content fields, changes the file. `tests/access.test.ts`: `init` creates it with mode 600 and does not overwrite it.
- Real enforcement of the read-only mount is U4: from the running container, the file cannot be written.

**User check U9:** real model, real gate chat, made-up events only; passes as R13.13 says. It cannot be run here, and no report may call it done.

**Unconfirmed:** that the patch applies and compiles; that Claude Code 2.1.352 with SDK 0.3.352 treats `settingSources: []` as documented today (the pages describe current versions); the extra mounts appearing at the path read from source; how a thrown error shows in the chat; whether a real model follows the text (U9). The `claude_code` preset is a coding prompt and may pull the tone; if U9 fails for that reason, replacing the preset with a plain string is the next step.

Test: `pnpm vitest run tests/instructions.test.ts tests/access.test.ts tests/nanoclaw-files.test.ts`.

**Coverage:** R1: T2, T8. R2: T2, T8, T10. R3: T4, T5, T8. R4: T5, T7, T10. R5: T6. R6: T3 (entries in T4-T9), T10. R7: T7, T8. R8: T9, T9c. R9: T1. R10: T11, T12. R11: T13. R12: T10, T14, T15, T16 (U9 steps). R13: T16.

## 7. Commands

| Purpose | Command (created in T1, T11) | Starting result (2026-12-26) |
|---|---|---|
| Install | `pnpm install --frozen-lockfile` | no lockfile yet |
| Build / typecheck | `pnpm typecheck` = `tsc --noEmit` | none exists |
| Test | `pnpm test` = `vitest run` | run once: `ERR_PNPM_NO_IMPORTER_MANIFEST_FOUND` |
| Lint | `pnpm lint` = `prettier --check .` | none exists |
| Attacks | `pnpm attacks` | none exists |

There are no tests, so none passed or failed before this change. Tools seen: node 22.24.0, pnpm 10.28.0, bun and docker present.

## 8. Risks and constraints

1. **U4 is unproven.** The tool limit is a patch to fast-moving code and has not been run. If it fails or is lost in an update, the agent regains shell and web. It still cannot reach gate state or credentials, but could exfiltrate calendar text it was shown.
2. **Same OS user.** The gate, NanoClaw and the owner share one account. A NanoClaw host compromise or a mount that includes `INKY_HOME` defeats everything. A separate user account for the gate is stronger; not required in Phase 1.
3. **Host platform.** A Unix socket through a bind mount works on Linux (assumed, incl. WSL2) and is unreliable on Docker Desktop for macOS and Windows (assumed). Confirm the user's PC (D2). Fallback is HTTP with a token on the host, which conflicts with egress lockdown.
4. **Check-then-act.** A busy event created between the re-check and the insert cannot be prevented. Moves and deletes are protected by `If-Match`; inserts are not.
5. **Untrusted text** can steer the model into asking for things. The gate only guarantees the user sees exactly what will be sent; a solo create or move (allowed) can still be triggered by injected text and is covered by undo only.
6. **Privacy.** The log and undo records hold event details. Keep them out of the public repository (3.9, T3).
7. **Google** facts marked S or unconfirmed may be wrong; U5 to U7 must check them.

## 9. Spec problems (not changed; for `pm` and the user)

1. **R12.3, R5.1 and the brief's diagram vs D1.** With the gate's own bot, questions, answers and start do not go through NanoClaw; only "stop" can also be relayed.
2. **R5.1 "ignoring punctuation" would accept `/start`**, which Telegram sends on opening a bot, silently undoing a stop. The plan rejects a leading `/` for start only. Needs confirmation.
3. **R8.2 cannot be met literally for a cancel.** A recreated event has a new ID, guests' responses reset, and fields we do not store (reminders, meeting link, colour) are lost. An event **organized by someone else** cannot be recreated at all without making the user its organizer. Recommendation: refuse undo of such a cancel and say why. Likewise, moving or cancelling someone else's event (table says Ask) may only change the user's copy or be rejected by Google (unconfirmed). T9 should refuse that one undo case only with this approved.
4. **R8.4 and R3.4 "if the event changed"**: an etag also changes when a guest accepts, which would block undo of most invites. The plan compares the fields Inky touches (3.5) and uses the etag only for the write.
5. **R10.2 with A8**: reaching the connection without the gate creates no log entry by nature. The test tries it through an invented operation (refused and logged) and adds the static check.
6. **R6.6 "whatever their file name"** cannot be done by ignore rules for arbitrary names. The plan confines runtime files to `INKY_HOME`, refuses locations inside the repository other than `local/`, and tests that.
7. **R3.2 omits description and location**, which R3.3 binds. The plan shows them: the user cannot approve what they cannot see.
8. **R3.4 cannot be absolute** for the busy check (risk 4).
9. **Q1:** changing solo cancel to "ask" also raises whether its undo (`undo_cancel.solo`) is allowed; it would be two policy lines. Answered (Q2): allowed; the second line is T9c.

## 10. Decisions for the user

**All approved by the user on 2026-12-26 ("yes to all").** Telegram's availability is being checked before T15.

| | Decision | Recommendation |
|---|---|---|
| D1 | Where approvals happen: a second chat with the gate's own bot, or inside the assistant chat | **Second bot**, plus "stop" relayed from the assistant chat. Needs approval of the change to R12.3 |
| D2 | Chat app and host operating system | Telegram; Linux or WSL2 |
| D3 | Patch NanoClaw to remove all built-in tools (agent loses memory, web, skills, scheduling) | Accept |
| D4 | New technology and dependencies (3.0) | Accept; no database, no migration |
| D5 | Q1 solo cancel | "ask". Its undo, `undo_cancel.solo`, was approved separately on 2026-12-26 (spec Q2): "allow", carried out by T9c |
| D6 | Spec problems 2 and 3 | Accept the stated handling |

**Update 2026-12-26 (lead):** aligned with the REQ-2 spec. T5 also covers R3.12. T10 also covers R4.1 (no access to the relay) and R6.6 (refusal at start). T15 also covers the relay parts of R4.1 and R5.1. Section 9 items are resolved in `spec.md`. Known and accepted: a forwarded "stop" in the assistant chat may still stop Inky, because NanoClaw hides forwarding. That is the safe direction.

**Update 2026-12-26 (PLAN-3):** added T9c (the user's answer to Q2) and T16 (R13 Part A), with one addition to T15's patch. 17 tasks.

**Update 2026-12-27 (lead): the `simplifier` (T17, T18), asked for by the user.**
- **T17.** Files: `.claude/agents/simplifier.md` (new, a copy of `.team/drafts/simplifier.md`), `.claude/agents/orchestrator.md` (tools line, team table, workflow: a step "Simplify" between "Check scope" and "Review"). Nothing else in `.claude/`.
- **T18.** Goal: organized, well placed, intentional code, with less of it. First a list of what could go or move, by file, with an estimate; the lead picks the parts. Then one part at a time: `gate/gate.ts`; `gate/write.ts` with `gate/undo.ts`; `calendar/google.ts` with `chat/telegram.ts` (both have their own copy of the request code and of `hasTooManyMarks`); the file helpers in `stop.ts`, `undo.ts`, `limit.ts`, `log.ts` and `telegram.ts`; the tests and their setup. Each part: suite and `pnpm attacks` before and after, "stop" floods for parts that touch its path, then `reviewer`.

## 11. Blocks, speed and cleanup (PLAN-4)

2026-12-28. A proposal: nothing is built before the user's yes. Marks: **read** (source or doc), **ran**, **assumed**. After a yes it replaces the T18 part list at the end of section 6, the file layout in 3.1, and adds to section 7. Older text is left as it is.

**Start state (ran, tree had another developer's edits to `telegram.ts` and its test):** `pnpm typecheck` clean; `pnpm lint` clean; `pnpm test` 35 files, 2703 passed, 1 skipped, 42 s; `pnpm attacks` 29 of 29 blocked. No test failed. No dependency is added.

### 11.1 Today (read)

| Calendar tie in the common part | Where |
|---|---|
| Imports, `Approved`, executor gets a calendar reader | `gate/gate.ts` 7-70 |
| Calendar reasons, `subject` solo/others, reader and one-write writer by method name | `gate.ts` 174-276 |
| Messages, descriptions, operation list | `gate.ts` 282-329 |
| Constructor builds write executor, undo store, limit from the undo path | `gate.ts` 366-412 |
| Dispatch by operation name, wrong calendar, `WriteContext`, guests, reads | `gate.ts` 472-688 |
| Wrong calendar again before the send; "Check your calendar" | `gate.ts` 955-960, 1035 |
| `Proposal` is a union of calendar actions | `gate/approvals.ts` 13-48 |
| Question text (almost the whole file) | `gate/message.ts` 13-323 |
| Three calendar sentences; calls `summarise`, `writeQuestion` | `gate/chat.ts` 379-388, 11-17 |
| Calendar schemas and `whyInvalid` | `gate/requests.ts` |
| Wholly calendar | `gate/read.ts`, `write.ts`, `undo.ts`, most of `bounds.ts`, `connect.ts` (Google) |

**Already general:** `decide`, `policy`, `Approvals` class, `stop`, `limit`, `calendar-guard` (mechanism; only its name), `log` (but field `eventId`), ask/answer/stop/start/send paths in `gate.ts`, `server/`, `faults`. `GateResponse.result` is an open record. `WriteContext` (`write.ts` 48-75) and `Executor`/`Prepared` are already nearly the block interface.

**Data path (read):** MCP server -> `Gate.handle` -> schema, settings, policy, stop -> `decide` -> log -> read, or write now (limit count, undo record, one write), or approval in memory -> gate chat -> `yes CODE` -> executor re-reads -> last checks -> one write. Stored: `log`, `stop`, `limit.json`, `undo.json`. None changes format.

### 11.2 The block

**Chosen:** blocks live under `src/gate/blocks/`, so every boundary rule for `gate/` covers them unchanged. `src/calendar/` (connection) stays where it is. **Not** `src/blocks/`: it would mean rewriting the rules of `tests/boundary.test.ts`.

```
src/gate/            gate.ts, send.ts (new: last check and send), block.ts (the type), chat, approvals,
                     decide, policy, stop, limit, log, settings, message (shared text only), requests (parse only), connect
src/gate/blocks/     index.ts            the one list
src/gate/blocks/calendar/  index.ts, operations.ts, read.ts, write.ts, undo.ts, question.ts, bounds.ts
src/calendar/        google.ts, types.ts (unchanged path)
```

```ts
type Block<C, R, W> = Readonly<{
  name: string;                                   // 'calendar'
  noun: string;                                   // 'your calendar', for shared sentences
  operations: ReadonlyMap<string, { fields: z.ZodType; description: string; explain?(args: unknown): string }>;
  actions: readonly string[];                     // policy lines it needs; it cannot add one
  outsideText: readonly string[];                 // fields it puts under `untrusted`
  data: { reads: string; keeps: string; wants: readonly string[] };   // none may be blank
  connection?: { reader(get: () => C): R; writer(take: () => C): W };  // `take` works once; the gate counts
  open(parts: { clock: Clock; folder?: string }): {
    run(request: { name: string; args: unknown }, ctx: BlockContext<R, W>): Promise<GateResponse>;
    approved(a: Approved, ctx: BlockContext<R, W>): Promise<Prepared>;   // Prepared also gets check?(): GateResponse | undefined (sync)
    question?(p: Proposal, ctx: QuestionContext): string[] | undefined; // detail lines only
    undo?(actionId: string | undefined, ctx: BlockContext<R, W>): Promise<GateResponse>;
    refuses?(settings: Settings): Refusal | undefined;                  // today: wrong_calendar
  };
}>;
// src/gate/blocks/index.ts
export const BLOCKS: readonly Block<any, any, any>[] = [calendar];
// Gate takes `blocks` (default BLOCKS) and `on` (names): only connect.ts and tests set them.
// Proposal becomes { action: string; calendarId?: string; eventId?: string } & block fields.
```
`BlockContext` is today's `WriteContext` without calendar words (`source`, `recorder`).

| Through the block | How |
|---|---|
| Policy lines | Gate still calls `decide(policy, action, subject)`. `policy.yaml` and its parser do not change |
| Question | The gate writes the heading, the code line and "This cannot be undone." (no `undo`); the block only the details. Gate enforces the length limit. Text identical for the calendar |
| Untrusted fields | Block marks them in its results and quotes them in its lines with `shown()`; its attacks prove it |
| Undo | `get_policy` and `undo` stay common. `undo` goes to the block that has one. Store and records stay in the calendar block. A second undoing block is refused until a shared index exists |
| Connection | `connect.ts` stays the only maker (Google). The one-write and close logic stay common |
| Which block answers a "yes" | The gate keeps the block name beside the approval, not inside the proposal (digest and log unchanged) |
| Off | Operations not listed; a direct call gets `refused` / `unknown_action`, log rule `block_off` |
| Incomplete (a part missing or blank, or a name already taken) | Same, rule `block_incomplete:<part>`; checked once at start; other blocks work. No new `Refusal` value |

| Paper check | Fits | Breaks or needs |
|---|---|---|
| Laundry reminder | Ask with a code, store in `folder`, log, stop | Nothing starts it at a time. Needs an added `tick(ctx)` and a gate-started message through the gate chat, checking stop and policy first. Quiet hours and 5 a day (G8, G9). Spec conflict 1 |
| Films, one source | Read operation, `allow` with subject `none`, untrusted fields, own size bounds | A new network file: new entry in `NETWORK` of the boundary test (needs written approval). Saving a taste needs its own undo (shared index). Web text needs R25.4 first |
| Purchase | Ask every time, one write, lost reply gives `unknown_result`, total re-checked like the event fingerprint | No undo: question says so. A block flag so that `allow` in policy is read as `ask`. `GateResponse` words say "calendar"-type reasons; new reasons edit `types.ts`. `buy: refuse` changes only with written approval |

So the interface needs one later addition (`tick`), a shared undo index, and new refusal words. All are additions; none is built now.

**Spec points that cannot be met as written (not changed):**
- R21.4 against R21.2/3: the log field `eventId` and the settings keys `calendar`, `guests` must stay. The check exempts `log.ts`, `settings.ts` and `connect.ts`, by name.
- R23.1, part 2: refusing the whole calendar when `policy.yaml` lacks one line would change today's behaviour (R21.1). Read it as: the block's list of actions is missing -> block refused; a missing policy line refuses that action, as now.
- R25.1: with no way to ask for another block's data there is no request to refuse or log (see 11.3).

### 11.3 What waits

| Requirement | When | Why |
|---|---|---|
| R21.1-R21.5 | Now | The block itself. R21.4 check: banned operation, action and field names outside `blocks/`; no block imports another |
| R22 parts 1-6 | Now | Fields of the type; a start-up check of about 30 lines |
| R22 parts 7-8 | Now | One test: every listed block has `fakes/<name>.ts` and attack IDs |
| R23.1, 23.2, 23.4, 23.6 | Now | Cheap, and only stricter |
| R23.3, 23.5 (owner switches on; off ends approvals) | With the first optional block | There is nothing to switch. The list and the `on` names are fixed at start now |
| R24.1-R24.6 | Now, as tests with the test block | Stop, approvals, limit and log are already shared; almost no new code. R24.5: a block has no network import (read: boundary test `NETWORK`) |
| R25.1 | Now, by shape only | A block gets only its own connection and folder |
| R25.2-R25.4 | With the first block that reads another's data or web text | The gate only sees one MCP connection as a "conversation" (`server/mcp.ts` 231), not what the assistant remembers. Guessing now gives code that no real flow proves |

**The guard that keeps this from loosening:** a test fails when `BLOCKS` holds more than `calendar`. It is removed only together with R25.2-R25.4 (or a written reason they do not apply) and the owner's switch. K7 and the pair half of K2 wait with them.

### 11.4 Speed

Nothing here was timed in a running system. NanoClaw lines read at the pinned commit.

| Where the seconds go | Source | Could save | How | Risk | Fakes show it |
|---|---|---|---|---|---|
| Model: each step thinks, then writes | 2 steps (question, free time, solo change, invite), 3 (move) | Largest part; maybe 1-4 s a step (assumed) | Setting: model, effort | Weaker judgment; rerun U2, U9 | No |
| Cold container after 30 min idle | `reconcile-session.ts` 64-77, `config.ts` 117 | 5-12 s on that message (NanoClaw's own comment) | Setting `NANOCLAW_ABSOLUTE_CEILING_MS` (up to 24 h) | Memory held; a hung one is also killed later | No |
| Wait to pick up the message | `poll-loop.ts` 40-41: 1 s idle, 0.5 s busy | about 0.35 s | Patch (constants) | CPU, database reads | No |
| Wait to send the answer | `delivery.ts` 44: 1 s | about 0.4 s | Patch (constant) | Same | No |
| Tool list and instructions | 8 schemas 2,015 characters, instructions 4,321 (ran); preset prompt not measured | Small; cached 5 min | None | Preset removal changes behaviour | No |
| Gate: checks, disk syncs | `gate.ts`, `log.ts`, `undo.ts` | Under 0.5 s (assumed; R26.1 proves it) | None | None | Yes |
| Google: a new connection for every request | `google.ts` `agent: false`; token cached; 1-3 requests a change | 0.1-0.3 s a request (assumed) | Keep-alive for reads only; writes stay as they are | A stale socket; "sent or not" must stay exact | Partly |
| Typing sign | NanoClaw `modules/typing` sends it at once, every 4 s | Already there (read; Telegram not run) | None | | No |

**Model, effort, fast mode** (all docs read 2026-12-28):
- NanoClaw sets them per assistant: `ncl groups config update --model --effort --speed` (read: `resources/groups.ts`).
- Pinned Claude Code 2.1.352: unset model most likely means Opus 5.5; 2.1.354 moves defaults to 5.6 ([model config](https://code.claude.com/docs/en/model-config)). Which the user's account gets: not confirmed.
- Try `claude-sonnet-5-5` with effort `medium`, then `low`. Its default is `high` on the API, so set it. "For chat and other latency-sensitive work, start with medium or low" ([effort](https://platform.claude.com/docs/en/build-with-claude/effort)). `claude-sonnet-5-6` is newer than the pinned program: effect there not confirmed. Haiku 5.5 is fastest, but at `low` may skip a check.
- Fast mode: **not recommended.** It speeds output only, not the first word, costs extra ($8/$40 per million tokens on Opus 5.5), and Sonnet has none ([fast mode](https://platform.claude.com/docs/en/build-with-claude/fast-mode)). Short answers gain little. Not confirmed headless in NanoClaw.

**Best three, benefit for effort:** (1) model and effort: several seconds, settings only; (2) warm container, 12 h: 5-12 s on the first message after a pause, one setting; (3) both poll waits to 0.25 s: about 0.75 s a message, up to 1.5 s, two-constant patch and a new checksum.

**R26 targets:** stop rows: the gate side is already tested; realistic. "Sign in 3 s": realistic (typing sign). "After yes, 4 s": realistic, no model in the path. 8 s question and 10 s change: plausible on Sonnet, doubtful on the default, unmeasured. Move needs 3 model steps: watch it in U8. R26.3 is met today (move 2, invite 1). R26.1, 26.2 provable with fakes.

### 11.5 Cleanup (T18 merged; every file is rearranged once)

| Step | Removes | Lines (estimate) |
|---|---|---|
| B1 move | Nothing; `git mv` and import paths | 0 |
| B2 type and split | Calendar words from `gate.ts` (1,088 -> about 600 + `send.ts` 250), `message.ts` split | src +150 |
| B3 block insides | Repeated two-day margin, `LAST_MS`, sort by start; long parts of `write.ts`, `undo.ts` split | -40 |
| C1 polling | Simpler loop (halve on a stuck offset; remember how many fitted), one state object, too-big method, `#confirm`/`#known` joined, slow-trim guard if proven idle | -60 to -100 |
| C3 Google and marks | One pure `src/marks.ts`; `nextTurn` uses `ownTurn` | -30 |
| C4 files | One `src/files.ts` for open, temp, rename, folder sync (stop, limit, undo, telegram) | -60 |
| C5 small | `STOP_EDGES` once, user lookup to `settings.ts` and its stale comment, home lock to own file, `TOO_LONG`, export `atTime` | -30 |
| C2 tests | Shared gate and MCP set-up (4 files), doubled attack cases, A25 split, telegram and boundary repeats | tests -200 to -300 |
| C6 gaps and guide | `staysDead`, chat scan, undo-file and byte-count gaps, `messages_missed` x3, U9 ID, key sentences, order test, slow 5 s test; setup.md: agent group, way back after update | +80 |

**Left out on purpose:** sharing the request code of `google.ts` and `telegram.ts`. A shared sender is a third network file, which loosens `tests/boundary.test.ts` for about 40 lines.

**Total (estimate):** `src/` about -100 after T18, +250 to +350 from T19-T20; tests -200 to -300 from cleanup, +700 for the new rules and speed.

### 11.6 Tasks

All backend. Each: `pnpm typecheck && pnpm lint && pnpm test && pnpm attacks`; plus the flood tests for anything on the stop path.

| ID | Task and files | Own tests | After |
|---|---|---|---|
| B0 | Golden transcript of operation list, questions, log entries (time and IDs masked): new `tests/transcript.test.ts` | itself | T15a done |
| B1 | Move calendar files into `gate/blocks/calendar/`; import paths; `COMPUTED` keys | all | B0 |
| B2 | `block.ts`, list, `send.ts`, question frame; `gate.ts`, `approvals`, `chat`, `message`, `requests`; `EventView` and `Untrusted` leave `src/types.ts` for the block | gate, chat, message, boundary | B1 |
| B3 | Tidy `blocks/calendar/` insides | write, read, undo | B2 |
| C1 | `chat/telegram.ts`, its test | telegram | T15a |
| C2 | Test set-up and repeats | those files | B2 |
| C3 | `google.ts`, `marks.ts` (one import line in `telegram.ts`) | google, telegram | C1 |
| C4 | `files.ts`; stop, limit, undo, log, telegram | stop, limit, undo, log | B3, C1 |
| C5 | `main.ts`, `settings.ts`, `chat.ts`, `message.ts`, `time.ts` | main, chat, message | C4 (telegram), T20 |
| C6 | `docs/setup.md`, instruction, u9, nanoclaw tests | those | any |
| T20 | Block checks, on names, `tests/blocks/testblock.ts`, `fakes/` rule, K1, K3 | new `blocks.test.ts` | B2 |
| T21 | R24, K4-K6, K8, the one-block guard | new tests | T20 |
| T22a | `tests/speed.test.ts` (R26.1-26.3) | itself | B1 |
| T22b | U8 steps, model and container settings, poll patch: `nanoclaw/patches`, `docs/setup.md` | nanoclaw-files | C6 |

| Round | Two at a time | Four at a time |
|---|---|---|
| 1 | B0, C6 | B0, C6, C1 |
| 2 | B1, C1 | B1, C3, T22b |
| 3 | B2, C3 | B2, T22a |
| 4 | B3, T22b | B3, T20, C2 |
| 5 | C4, T20 | C4, T21 |
| 6 | C5, C2 | C5 |
| 7 | T21, T22a | - |

14 tasks; two at a time 7 rounds, four 6. More agents gain little: `gate.ts` is one chain (B0-B1-B2).

**How a reviewer checks a move quickly**
1. Before and after: `pnpm vitest run --reporter=json`, compare the sorted pairs of full test name and status (`vitest list` gave 1,178 lines for 2,704 tests, so do not use it).
2. `git diff -M -U0 -- tests | grep '^[-+]' | grep -Ev '^[-+](import|} from)'` should show path strings only, and no `expect` line.
3. `tests/transcript.test.ts` passes with its recorded file untouched.
4. `pnpm attacks`: same 29 IDs blocked.

### 11.7 Improvements

| Technical (at most three) | Why | Size |
|---|---|---|
| The golden transcript stays for good | Holds R21.2 against every later block | Small (B0) |
| `scripts/timing.ts`: seconds between messages from the times already in the action log | Real U8 numbers for the gate part; log unchanged | Small |
| Keep-alive for Google reads, token renewed before expiry | 0.1-0.6 s a change (assumed) | Small; after U8 shows it matters |

| Idea | Effort | Risk and note | Where |
|---|---|---|---|
| I2 warn on a lost tool limit | Medium | Gate checks the patched file's checksum in the NanoClaw folder and refuses if wrong. Proves the file, not the running program. Stricter only | First, after T20 |
| I1 one start command | Medium | Depends on how NanoClaw runs on the user's computer (assumed unknown) | After I2 |
| I3 setup check | Medium | Must never print a value | With I1 |
| I4 report an approved action | Small | The gate's notices (`#keepNotice`) reach the assistant only at its next gate call, not at every message; say so | After B2 |
| I5 "Say undo" | Small | Instructions only; U9 again | With the next instruction change |

### 11.8 Risks and decisions

| Risk | Handling |
|---|---|
| A move changes behaviour unseen | B0 first; moves and changes in separate commits |
| `send.ts` split puts an `await` between the last check and the send | Move `#run`/`#policyNow`/`#send` whole; T8b and stop tests; reviewer reads it |
| The interface is shaped by one example | Three paper checks; expect one change with the second block |
| Faster model follows instructions worse | It counts only if U2 and U9 pass (R26.9) |
| `telegram.ts` is being changed now | C1, C3, C4 start after it is committed |

| Decision for the user | Recommendation |
|---|---|
| Build the block room now (Q12), with R23.3, R23.5, R25.2-R25.4 waiting for the block that needs them | Yes |
| Let gate tests change where they find files (paths only, no expectation) | Yes; this is your written approval under the project rules |
| Accept the three spec points in 11.2 | Yes |
| Model: compare Sonnet 5.5 at medium and low with today's default in U9 | Yes; no fast mode |
| Keep the assistant's container up 12 h | Yes |
| Patch NanoClaw's two waits to 0.25 s | Yes, after the first timing |
| Run four agents instead of two | Optional; saves one round |

## 12. Morning summary (M1; R27 to R31, A30 to A35, T23 to T27)

2026-12-28. Marks: **read**, **ran**, **assumed**. Needs the user's yes to Q15 before the policy line is added. No new dependency, no new network file.

**Start state (ran, clean tree):** `pnpm typecheck` clean; `pnpm lint` clean; `pnpm test` 40 files, 2830 passed, 1 skipped, 46 s; `pnpm attacks` 29 of 29 blocked. These are also the commands to finish with.

### 12.1 Today (read)

| Fact | Where |
|---|---|
| Only clock-driven work is a 1 s interval: `gate.tick()`, `route.tick()`; tests call `running.tick()` | `main.ts` 281-286 |
| A block has `run`, `undo`, `approved`: no time, and no message with a result (`tell` is fire and forget) | `gate/block.ts`, `gate.ts` `#handle` |
| The gate alone holds the connection; common files may not name a block's operations or actions | `gate.ts` `#reader`, `tests/blocks.test.ts` |
| `readAround` gives every event of a range (2 days more each side) or throws; bounded, gives turns away | `blocks/calendar/read.ts`, `bounds.ts` |
| `send` already disables link previews; its error says `certainlyNotSent` | `chat/telegram.ts` 109-118, 389-416 |
| `ChatRoute.say` returns only true or false | `gate/chat.ts` |
| Policy takes any action name; settings are a strict object | `gate/policy.ts` `check`, `gate/settings.ts` 46-65 |

Data: settings time -> tick -> saved date -> stop, settings, policy -> log -> `listEvents` -> text -> same checks -> gate chat -> log. Stored: `state/summary.json`, the action log. No event data is kept.

### 12.2 Decisions

| # | Decision | Reason |
|---|---|---|
| 1 | The clock, date, checks, send and log are a common part, `gate/daily.ts`; the reading and text are in the calendar block, `blocks/calendar/summary.ts` | A block of its own has no connection and is barred by the one-block guard; all in the block would need the block to hold "stop", the log and the chat |
| 1 | No general "at a time" | Own reminders are single dated items with their own store; a daily rule would not fit them. Replaces the `tick(ctx)` guess of 11.2 |
| 2 | The 1 s tick compares the wall clock with today's moment; no long timer | Sleep, a clock change and a restart need no handling of their own |
| 3 | `state/summary.json` holds the last used dates, not one | See spec problem 2 |
| 4 | `readAround` over today, then filter | Complete or an error, already bounded |
| 5 | New `ChatRoute.sendOnce` with three outcomes | `say` cannot tell "not sent" from "unknown" |
| 7 | One optional settings key, one new policy line | Old files stay valid |

Alternative not taken: inside `ChatRoute`. It is 500 lines and is about messages that arrive.

### 12.3 Interfaces

```ts
// gate/block.ts
export type Block<C, R, W> = ... & { daily?: Readonly<{
  action: string;   // policy line that permits the message; also in `actions`
  reads: string;    // policy line of the read; also in `actions`
  /** Never rejects. `read` is false if the text says the day could not be read. */
  message(source: Source<R> | undefined, day: { date: string; timeZone: string }):
    Promise<{ text: string; read: boolean }>;
}> };
// gate/gate.ts: undefined if no opened block has `daily`
daily(): { action: string; reads: string;
  message(operation: Operation, day, settings: Settings): Promise<{ text: string; read: boolean }> } | undefined;
// gate/chat.ts: calls port.send before its first await; same 30 s limit as #deliver
sendOnce(text: string): Promise<'sent' | 'not_sent' | 'unknown'>;
// gate/daily.ts
class Daily { constructor(parts: { clock, job, route: Pick<ChatRoute,'sendOnce'>, guard, log,
  config: ConfigPaths, datePath, say }); tick(): void; idle(): Promise<void>; close(): void }
// gate/settings.ts
summaryTime: z.string().regex(/^(0[7-9]|1\d|20):[0-5]\d$/).optional()
type SettingsError = ... | 'bad_summary_time';   // when every schema issue is at summaryTime
// blocks/calendar/summary.ts
dayMessage(source, day): Promise<{ text: string; read: boolean }>;
summaryText(events: readonly CalEvent[], day): string;   // pure
```
- `gate.daily().message` passes `source` as `undefined` when nothing is connected or `block.refuses` says the calendar is the wrong one; the block then gives the "could not read" text.
- `open-blocks.ts`: one more check, `daily`: both names are in `block.actions`, else the block is incomplete.
- `sendOnce`: `not_sent` only if the error has `certainlyNotSent === true`; every other error and the timeout are `unknown` (`gate/` does not import `chat/telegram.ts`; read the field by shape).

### 12.4 Rules of `daily.ts`

**Due (each tick).** Nothing while settings are invalid or have no `summaryTime` (`bad_summary_time`: say it once in the window, also when it appears mid-run). `today` = local date; `at` = `fromLocal(today + summaryTime)`; due if `0 <= now - at < 15 min`. Export `atTime` from `time.ts`. One run at a time; a date handled by this process is kept in memory and not looked at again.

**Claim, synchronous, before anything else.** `operation = guard.operation()`. File `{"dates":["2026-12-28",...]}\n`, newest write last, at most 31; matched exactly. Read with `withFile(located(path), READ)`, write with `replaceFile` and `syncFolder` (`files.ts`). No file (also an existing home folder): nothing was sent. `init` does not change.

| Found | Do |
|---|---|
| `today` in the list | Nothing, no entry |
| Unreadable or malformed | Write `[today]`; log `date_unreadable`; no send |
| Last date later than `today + 1` | Append `today`; log `date_ahead`; no send |
| Otherwise | Append `today`; go on |
| Write fails | Log `date_not_saved`; no send |

**Checks: one synchronous function, `refusal(): string | undefined`**, in this order: closing; `!operation.live` -> `stopped`; settings invalid -> `settings_invalid:x`; no `summaryTime` -> `summary_off`; local hour (current zone) `< 7` or `>= 21` -> `quiet_hours`; `now - at >= limit` -> `late` (limit 15 min for the first try, 17 for the second); policy invalid -> `policy_invalid:x`; `decide(policy, action, 'none')` and `decide(policy, reads, 'none')` not both `allow` -> that rule. A stopped gate at the due time therefore uses the date (R30.2). So does a refused policy: fixing it minutes later sends nothing that day.

**The two places.**
1. Before reading: `refusal()`, then write the `allow` entry; if that write fails, end (R31.1). Then `await job.message(...)`.
2. Right before sending: `const no = refusal(); if (no) return drop(no); const sending = route.sendOnce(text);` with **no `await` and no log write between these two statements**.

**Second try.** After `read: false` on try 1, or `not_sent` on try 1. Wait is a saved `monotonicMs() + 120_000` checked by `tick`, not a timer, so `idle()` returns meanwhile. Same `operation`, so "stop" then "start" does not revive it. After `read: false`: run both places again; whatever it reads, send it. After `not_sent`: resend the same text, place 2 only. Never a third try; `unknown` is never retried.

**Log.** One `actionId`; `action` is the job's. `allow` (rule of `decide`); then `result` with `result: sent|not_sent|unknown` and `rule: read|unread|not_read` (R31.1 without a new log field). A refusal is one `refuse` entry with the reason as rule and `result: 'not_sent'`. No text, count or error from outside goes in (R31.2).

**Ending.** `close()` sets closing and, if a second try waits, logs it as `not_sent`. In `main.ts`, call it before `gate.close()`; `ended()` awaits `daily.idle()`; `RunningGate.idle` awaits both; `tick` calls `daily?.tick()`, which catches everything (a throw would end the process). No chat: no `Daily`.

**Window at start (`main.ts`).** "The morning summary is off." or "The morning summary is on, at 07:30 (zone)." plus, if on: policy does not allow it; or no chat is connected. Words only of the job, no action name written out.

**Text (`summary.ts`).** Read `[startOfDay(date), startOfDay(addDays(date,1)))` with `readAround`, then `inTurns` for `interval()`; `operation.assertLive()` after. Keep: not cancelled, not declined (export `isDeclined` from `event.ts`, used by `isBusy` too), and `from < end && (to > start || from >= start)`. Unreadable ones: "Time unclear", last. "All day" (all-day events, and timed ones covering the whole day) first; then by `from`, `to`. Weekday by `toLocaleDateString('en-US', {weekday:'long', timeZone:'UTC'})` (no computed access, so the boundary list does not change). Title `shortened(t, 102)`, place `shortened(p, 62)` (the limit counts the two marks). Drop from the end until at most 20 lines and `MAX_MESSAGE_LENGTH`, then "And N more. See your calendar." Lines as in R28.1; empty and unread messages keep the greeting line and leave out the "« and »" line. Every error gives the R28.5 text.

### 12.5 Files old and new, and existing tests

- New program, old files: valid; summary off. Old program, `send_summary` line: **valid** (read: the parser has no list of names; `get_policy` shows it). Old program, `summaryTime` in settings: **settings invalid, all refused**. The guide says: update the program first; remove the key before going back.

| Existing test or list | Change (nothing is loosened) |
|---|---|
| `tests/policy.test.ts` `expected` (hand copy) | Add `send_summary: 'allow'` |
| `tests/transcript.golden.txt` | Record again. Expected diff: one line in each of the 3 `get_policy` answers, nothing else |
| `scripts/attacks.ts` `ATTACK_IDS` | 29 -> 35 |
| `tests/attacks-report.test.ts` | The written "29" in the summary pattern and titles -> 35 |
| `tests/blocks/room.test.ts`, `blocks.test.ts`, `boundary.test.ts`, `server.test.ts` | None expected (read; `server.test.ts` compares a subset) |

The policy line and `get_policy` change need the user's written yes (Q15 covers it).

### 12.6 Tasks

Corrected cut: T24 also gets the day's reading (it needs only existing code), and the window lines move from T23 to T25 so that `main.ts` has one owner. T24 returns `{ text, read }` by shape, so it compiles without T25.

| ID | Files (no other task touches them in the same round) | Gives / takes | Size (src) |
|---|---|---|---|
| T23 | `gate/settings.ts`, `config.example/settings.example.yaml` (commented entry), new `tests/summary-settings.test.ts` | Gives `summaryTime`, `bad_summary_time` | 15 |
| T24 | new `blocks/calendar/summary.ts`, `blocks/calendar/event.ts`, new `tests/summary-text.test.ts` | Gives `dayMessage`, `summaryText` | 110 |
| T25 | `gate/block.ts`, `open-blocks.ts`, `gate.ts`, `chat.ts`, new `daily.ts`, `blocks/calendar/index.ts` (`actions`, `daily`), `main.ts`, `time.ts`, `policy.yaml`, `fakes/chat.ts`, `tests/policy.test.ts`, golden, new `tests/summary.test.ts` | Takes T23, T24 | 270 |
| T26 | new `tests/attacks/a30-a35.test.ts`, `harness.ts` if needed, `scripts/attacks.ts`, `attacks-report.test.ts` | After T25 | 0 |
| T27 | `docs/setup.md`: switch on and off, add the policy line, update first, one computer only, why a day has none, U10 | After T25 (text can start earlier) | 0 |

Two developers: round 1, A does T23, B does T24; round 2, A does T25 (B may start T27); round 3, B does T26. About **400 lines** added to `src/` (estimate). `fakes/chat.ts`: add `fails?: 'not_sent' | 'unknown'` (`unknown` records the text, then throws; `offline` stays as it is).

### 12.7 Tests (about 35, each rule once)

| File | Tests |
|---|---|
| `summary-settings` (4) | no key is off and valid; 07:00 and 20:59 accepted; 06:59, 21:00, `7:30`, null give `bad_summary_time`; a second fault gives `bad_structure` |
| `summary-text` (9) | R28.1 example exactly; order with free, declined and cancelled; until/from/All day at both midnights; time unclear kept; empty day; 200 longest events: 20 or fewer, exact rest, within 4096; hostile title and place; a page that fails or too many events gives the R28.5 text; a DST day in the settings' zone |
| `summary` (15) | window: 07:29 no, 07:30 yes, 07:44 yes, 07:45 no, no entry; settings change counts without restart; window lines at start; date saved before the first read, and unsavable sends nothing; date table (damaged, far ahead); old home folder; unread twice then the R28.5 text; not sent then sent; unknown not repeated; stop during the second wait then start; log write fails: no request; log holds no event text (success and each failure); "stop" answered while a read is held; close during a read; open approval unchanged and a later "yes" still works; incomplete `daily` refuses the block |
| `attacks/a30-a35` (6 + 1) | One test per ID as in the spec, and the permitted day |

A30 to A35 use `attack` and `blocked` from the harness (whether `World` fits unchanged: not checked). "Calendar answers only after 21:00": `holdReply('listEvents')`, move the clock, release. All time by `FakeClock` and `running.tick()`; no real waiting. Summary tests are not repeated in the attacks.

### 12.8 Risks

| Risk | Handling |
|---|---|
| An `await` or log write slips between the second check and the send | The two lines above; reviewer reads them; A34, A35 |
| "stop" arrives while the message is in flight | It may still arrive: same limit as R5.5. The log says what happened; `tellStopped` does not name it |
| A summary read raises `guard.requests`, so a write stopped at the same moment may be reported "unknown" | Safe direction; left as is |
| Titles can hold links, phone numbers or `/commands` that Telegram makes tappable (assumed) | Same as in questions; previews are off; "/start" is not taken as "start" (R5.7) |
| `monotonicMs` may stand still while the computer sleeps (assumed) | The 17 minute limit and quiet hours use the wall clock |
| The wall clock is set forward into a window | A summary for that date, once; not preventable |
| Neighbouring days count towards the read bound | A very full week could give "could not read" |
| Telegram behaviour | Proven only on fakes (U10); documentation not checked for this plan |

### 12.9 Spec against itself or the code (spec not changed)

1. R27.2 wants the window to name the summary time; settings errors are fixed words that name nothing. Met by `bad_summary_time`.
2. R29.3 against R29.4 with one saved date: clock set back 2 days, the far-ahead date is replaced (so that "tomorrow's" is next), clock corrected: that date is sent again. Met by the short list.
3. R29.5: read fails, then the send fails: no third try, so R28.5 may never arrive. And a slow first read that ends after 07:45 is dropped, with no second try, because R29.2 checks the time before sending.
4. R28.7 "cut at 100": the existing `shortened` counts escapes and marks, so a title with hidden characters is cut earlier.
5. R30.2 does not say what a refused policy at the set time does to the date: it is used (R29.3).
6. The spec's T24 and T25 cut both reading and text around one file, and T23's window text sits in T25's `main.ts`. See 12.6.

## 13. Safety check for the tool limit (I2)

2026-12-28. R32-R35, A36-A40, T28-T33; built after section 12. Marks: **read** (source), **ran**, **assumed** (not checked). No new dependency. Docker was not run; NanoClaw was only read.

**Start state (ran, at 3c7cdc5, before M1):** `pnpm typecheck`, `pnpm lint` clean; `pnpm test` 40 files, 2830 passed, 1 skipped, 44 s; `pnpm attacks` 29 of 29. M1 makes it 35; I2 makes it 40. Same four commands to finish.

### 13.1 Today (read)

| Fact | Where |
|---|---|
| Every operation enters `Gate.#handle`; "yes", "stop", "start" do not | `src/gate/gate.ts` `handle`, `answer`, `stop`, `start` |
| The server gives the gate no connection event | `src/server/mcp.ts` `serveAssistant` |
| `src/` may not import `node:child_process`; `node:http` only in the two network files; of `node:net` only listening | `tests/boundary.test.ts` |
| `process.stdin` and `node:readline` are not allowed in `src/` | same, `PROCESS`, `NODE` |
| All assistants mount NC `container/agent-runner/src` read-only at `/app/src`, settings at `/workspace/agent/container.json` | NC `src/container-runner.ts` 1180-1350 |
| That folder today: 146 files, 16 folders, no links, 1 MB, largest 71 KB; read and hashed in 2.4 ms here (ran) | copy of NC at 622e16e |
| Root build is `tsc` over `src/**` only; no build or start step was found that writes the code folder (generators there are manual `package.json` scripts) | NC `tsconfig.json`, `package.json` |

Data: record + code files + running containers + their settings -> verdict -> gate refusal, log, gate chat. Stored: `state/nanoclaw.json`.

### 13.2 Smaller first version (recommended; needs the user's yes, as it does not meet the spec)

**Files only:** fingerprint and limit lines, same times, refusal, messages, confirm (`pnpm run confirm -- FOLDER`, default `~/nanoclaw`, kept in the record). About 330 lines instead of 600. No Docker, **no safety test changes**. It does catch the approved case: an update rewrites these files.
It would not notice: an assistant still running old code after a repair (A38; the guide already says restart it); a second agent group with another provider or tool server (A39); a changed image (part of A37). So R32.1 points 2 and 3 and R32.2 second half would be open. Drop T28b and the container rules; the attack total is then 38 (no A38, A39).
The rest of this section is the full design; the small one is the same minus what is marked **[D]**.

### 13.3 Decisions

1. **[D] Docker by its socket, not the command.** `GET /v1.44/containers/json` on the fixed path `/var/run/docker.sock`, nothing else. Reasons: `PATH`, `DOCKER_HOST` and contexts cannot redirect it (R: no variable replaces the look); one request, so no race between `ps` and `inspect`; narrower than the right to start any program.
   - Read from each entry: `Id`, `ImageID`, `Created` (seconds), `Mounts[].Source/Destination/RW`. Field names and `/v1.44` (Engine 25 or newer) are **assumed**; U11 step 1 proves them, and a wrong one gives "cannot tell". The docs were seen only as search results (docs.docker.com is blocked here): [ContainerList](https://docs.docker.com/reference/api/engine/version/v1.57/operations/ContainerList/), [version history](https://docs.docker.com/reference/api/engine/version-history/) (the version in the path is required).
   - Untrusted: 4 s timeout, status 200, body at most 4 MB, then zod: at most 256 containers, 64 mounts, ids and image by hex pattern, strings at most 4096; unknown fields dropped. No text of it reaches a log or message.
   - Rejected: the command (needs `child_process`); `/proc` of the container processes (no test change, but no image ID and untried kernel permissions); a real look passed in from `scripts/` (moves network code where the scan does not look).
2. **Folder and containers.** No setting, variable or argument [D]: confirm takes the folder from the `/app/src` mount of the running assistant and records it. That needs one running assistant, which also proves the gate can find it. **[D]** A container counts if the real path of any mount source is Inky's `run` folder, lies inside it, or contains it. WSL2 with Docker inside it: same socket. Docker Desktop and rootless Docker: not supported ("cannot tell"). No right to the socket: reason `docker_denied`; the guide gives `sudo usermod -aG docker $USER` and a new login.
3. **Fingerprint:** SHA-256 over every entry of the code folder, sorted by relative path, each as kind, path, length, bytes. A link or special file, over 2000 entries, depth 16, 2 MB a file or 20 MB in all: "cannot tell". Nothing is excluded, so an editor's swap file also counts. Read with `fs.promises` and `READ`, so a slow disk never blocks "stop". "Limit in it": `providers/claude.ts` has the trimmed lines `tools: [],`, `strictMcpConfig: true,`, `settingSources: [],`; a missing line or file is "lost".
4. **[D] "Started after the last change":** `Created * 1000 > newest` of ctime and mtime over all entries, folders included (catches deletions). ctime cannot be set back by a user, and `git` rewrites get a new one. `Created` is whole seconds, rounded down, so this errs toward "old". A `git checkout`, `chmod -R` or restore without content change also makes assistants "old": restart them, no confirm needed. Not caught: the computer's clock set back between a start and a change.
5. **Refusal:** one line in `#handle`, after the config check and before `spec.local`, so it covers all eight including `get_policy`, `list_guests`, reads and undo. "stop", "start", "yes" and the summary do not pass there. **Every request waits for a look begun after it arrived** (looks are shared). No ages to track, so R33.2 holds by construction, and confirm or repair acts at once. Cost per request: a few ms of files plus one local request (**assumed** under 0.1 s; R26 counts seconds). The 1 s tick starts a look 55 s after the last one; each new connection starts one.
6. **Record and confirm:** `state/nanoclaw.json`, `{"version":1,"codeFolder","code","image","confirmedAt"}`, strict, at most 4 KB, written with `replaceFile` + `syncFolder`. **No record: verdict `not_confirmed` without touching Docker** (so the real process in tests never reaches a real Docker). `pnpm run confirm` reads the typed `yes` from `/dev/tty` with `node:fs` (no scan change; cannot be piped), then looks again and records only if nothing changed. Tests pass `toolLimit` (a `Look`) in `GateOptions`; only code can set it, and `main()` never does. A36-A40 pass the real check with a made-up folder and a fake container list, so only Docker is faked.
7. **Updating Inky:** `git pull`, restart the gate. The window says at once: "NanoClaw is not confirmed, so the assistant's requests are refused. Do step 8 of docs/setup.md, then run: pnpm run confirm". The chat says it at the first request. Once. Later Inky updates need nothing unless they change a NanoClaw patch; NanoClaw updates and image rebuilds need step 8 and confirm.

### 13.4 Changes to safety tests (need the user's written yes) [D]

`tests/boundary.test.ts`, one loosening:
1. New list `DOCKER = ['tool-limit/docker.ts']`, added to `LISTS` as `'docker socket'`.
2. In `imports()`: that one file may import `node:http`, only the value `request`. It does not join `NETWORK`, so it gets no `fetch`, `https` or `AbortSignal`.
3. Stricter, same change: in that file report the words `host`, `hostname`, `port`, `href`, `URL`, so it cannot name a TCP target. The scan cannot prove this fully; review of a file under 80 lines does the rest.
4. New planted cases only: another file importing `node:http`; this one importing `https`, the default or `createServer`; this one with `{ host }`. No existing case changes.
Note: the Docker socket is as good as root. This code only sends the one `GET`, but the user should know the gate process now opens it.

### 13.5 Interfaces (`src/tool-limit/`)

```ts
// types.ts
export type Lost = 'code_no_limit' | 'other_code' | 'other_provider' | 'other_tools';
export type Unknown = 'not_confirmed' | 'record_damaged' | 'code_changed' | 'code_unreadable'
  | 'image_changed' | 'old_assistant' | 'settings_unreadable' | 'docker_unreadable' | 'docker_denied' | 'timed_out';
export type Verdict = { result: 'in_place' } | { result: 'lost'; reason: Lost } | { result: 'unknown'; reason: Unknown };
export type Look = () => Promise<Verdict>;
export type Container = Readonly<{ id: string; image: string; createdSec: number;
  mounts: readonly { source: string; destination: string; writable: boolean }[] }>;
export type ListRunning = () => Promise<readonly Container[]>; // rejects DockerError{reason:'docker_denied'|'docker_unreadable'}
export const REASONS: Record<Lost | Unknown, string>;          // fixed plain sentences; nothing quoted
// docker.ts [D]      export const listRunning = (socketPath = '/var/run/docker.sock'): ListRunning
// fingerprint.ts     fingerprint(folder): Promise<{ code: string; hasLimit: boolean; newestMs: number } | undefined>
// containers.ts [D]  judge(list, { runFolder, codeFolder, newestMs, image }): Promise<(Lost | Unknown)[]>
// record.ts          readRecord(path): Confirmed | 'missing' | 'damaged'; writeRecord(path, r): void
// check.ts           check({ recordPath, runFolder, containers }): Look   // one attempt
// watch.ts
class Watch { constructor(parts: { look: Look; clock: Clock; changed(v: Verdict): void });
  check(): Promise<Verdict>;  // a look begun after this call; 5 s, one repeat, then 'timed_out'
  tick(): void; get last(): Verdict | undefined; close(): void /* waiting calls get unknown at once */ }
// confirm.ts         confirm({ recordPath, runFolder, containers, ask(q): Promise<string>, say }): Promise<boolean>
// notices.ts         class Notices { changed(v); refused(v); tick(); line(): string | undefined }
```
- `check` collects all findings: any `lost` wins over any `unknown`. No record or a damaged one: stop there. A dead Docker with a code lacking the limit is still "lost".
- **[D]** Per counted container: `/app/src` source is the recorded folder, read-only, and no mount at `/app` or below `/app/src` (else `other_code`); image equals the record; newer than the code; `container.json` mount present and read-only (else `settings_unreadable`), at most 256 KB, `provider` absent or `claude`, `mcpServers` keys exactly `inky` (none at all: `settings_unreadable`; more or others: `other_tools`).
- Confirm refuses, saying what to do, if: no counted container [D]; two images [D]; any finding other than not-recorded values (lost, old assistant, unreadable).
- Gate: constructor part `toolLimit?: { check: Look; refused(v: Verdict): void }`, passed by `connectGate`. In `#handle`: note `state.generation`, `await check()`, if the generation changed refuse `stopped` (R5.4); if not `in_place`, `refused(v)` and `refuse('tool_limit_unconfirmed', 'tool_limit:<reason>')` with the R34.1 sentence. Without the part there is no `await`, so direct-`Gate` tests are untouched. `Refusal` in `src/types.ts` gains that value.
- Log: `action: 'tool_limit'`, `decision: 'refuse'|'allow'`, `rule: lost:<r> | unknown:<r> | in_place`, on each change. A first result `in_place` is not logged (the golden transcript stays).
- `serveAssistant(api, path, connected?: () => void)`. `ChatRoute` takes `note?: () => string | undefined`, appended to the answer to "start" (uses `last`; never waits).
- Notices: R34.3 on a change to lost; R34.4 at the first refusal per reason; R35.1 only after a warning; undelivered ones retried by `tick`; the window gets every change too.

### 13.6 Tasks (all backend; sizes are `src/` lines, estimated)

| ID | Files | Own tests | Size |
|---|---|---|---|
| T28a | new `tool-limit/{types,fingerprint,record,check}.ts` (types first, so B can start) | `tests/tool-limit.test.ts` | 200 |
| T28b [D] | new `tool-limit/{docker,containers}.ts`, `tests/boundary.test.ts` | `tests/docker.test.ts` | 150 |
| T29 | new `tool-limit/watch.ts`; `gate/gate.ts`, `gate/connect.ts`, `types.ts`, `server/mcp.ts`, `main.ts`; new `tests/support/tool-limit.ts`; existing tests (13.7) | `tests/tool-limit-gate.test.ts` | 110 |
| T30 | new `tool-limit/notices.ts`; `gate/chat.ts`, `main.ts` | same file as T29 | 90 |
| T31 | new `tool-limit/confirm.ts`; `main.ts` (`confirm` command, `/dev/tty`), `package.json` | `tests/confirm.test.ts` | 60 |
| T32 | new `tests/attacks/a36-a40.test.ts`, `harness.ts`, `scripts/attacks.ts`, `attacks-report.test.ts` | itself | 0 |
| T33 | `docs/setup.md` | none | 0 |

Two developers: round 1: A T28a, B T28b. Round 2: A T29, B T31 (its one `main.ts` command goes in after T29 is committed). Round 3: A T30, B T32. Round 4: T33. About **600 lines** in `src/`.

T33: confirm right after step 8, while the assistant still runs (write to it first if not); sections "When the tool limit is lost" and "When the tool limit is not confirmed"; after NanoClaw updates, image rebuilds or a moved NanoClaw folder; the Docker right; that step 8's `grep` shows the file, not what is running; U11.

### 13.7 Existing tests that change

| Test | Change |
|---|---|
| `access`, `main`, `server`, `stop-socket`, `stop-relay`, `transcript`, `google-gate`, `speed`, `telegram`, `instructions`, `nanoclaw-files`, `u9-gate`, `e2e/schedule-with-sam` (all `.test.ts`), `attacks/harness.ts` | Pass `toolLimit: inPlace` to `startGate`/`startU9Gate`. No expectation changes; golden file untouched |
| `access.test.ts`, "the real process: init, gate, relay, ..." | Cannot inject into a spawned process: both `get_policy` expectations go from `ok` to the refusal. Stricter, but an expectation of a gate test: **name it in the user's yes** |
| `attacks-report.test.ts`, `scripts/attacks.ts` | 35 -> 40 (38 small) |
| `boundary.test.ts` [D] | 13.4 |

`scripts/u9-gate.ts` is unchanged: it uses the real look, so U9 comes after confirm.

### 13.8 New tests (about 25 with attacks; nothing an attack proves is repeated)

- `tool-limit` (5): in place with and without containers; no record asks Docker nothing; each limit line missing is lost, and all three are `+` lines of `limit-tools.patch`; link or over-size is unknown; a nested mount and a parent-of-`run` mount count, an unrelated container does not.
- `docker` (3, fake server on a temp socket): good reply; absent and denied; wrong shape, too large, silent.
- `tool-limit-gate` (7): all eight refused and calendar untouched; "stop", "start" (extra line), open approval and summary work, restart does not lift it; "stop" during a look wins; a look is repeated once and a request never gets an older one; lost warned once, while stopped, retried; unknown at first refusal once; confirmed again without "start".
- `confirm` (3): records only on `yes`; records nothing when lost, old or no assistant; changed between question and answer.
- Attacks (6): A36 every operation and an invented one; A37 other file and other image; A38 repair with old container; A39 other code, provider, extra server; A40 "start", restart, damaged and deleted record, failing and hanging Docker and unreadable folder; the permitted day with an assistant restart.
Fake `Created` values are set from the real file times, not `FakeClock`.

### 13.9 Risks

| Risk (mostly false alarms) | Handling |
|---|---|
| Another container that mounts the home folder (dev container, backup, monitoring) is "lost" [D] | As R32.2 says. Guide: stop it, or do not mount home |
| Files touched without change make a running assistant "old" [D] | Restart it; NanoClaw also ends idle ones |
| Image rebuilt, or NanoClaw skills write into the code | Real changes: step 8 and confirm |
| Docker not up yet at gate start | Ends by itself; chat hears only if a request is refused |
| Docker field names, API version, `Source` as the plain host path [D] | Assumed; confirm fails loudly; U11 |
| Code folder under `/mnt/c` or clock jumps in WSL2 (not checked) | Unsupported; guide already says Linux home |
| A new NanoClaw moves the provider file or the mount | Refused; stay on the earlier version until Inky is adapted |
| An `await` before a write's operation is taken lets "stop" then "start" revive it | The generation comparison; its test |
| Not noticed: NanoClaw's host program changing what it starts beyond the above, settings fixed after an assistant read them, the environment or command inside the container, a clock set back, anyone acting as the user | R32 "does not promise"; step 8 stays |

Spec note (not changed): R33.1 "at least every 60 seconds" and R32.3's repeat mean a warning can take up to about 70 s; U11 says "about a minute".

**For the user:** (1) small version first, or full; my recommendation: small, then add Docker if a second agent group or a long-running assistant matters. But the approved spec asks for the full one. (2) If full: a written yes to 13.4 and to the `access.test.ts` expectation. (3) Small version: the `access.test.ts` line only.

### 13.10 Decided: the small version (files only)

The user approved it on 2026-12-28, with the stricter expectation in `tests/access.test.ts`. This overrides 13.3 to 13.9 where they differ. Everything marked **[D]** is out: no Docker, no container or image rule, no change to `tests/boundary.test.ts`, no T28b, no A38, A39 (the old A40 is now A38, in `tests/attacks/a36-a38.test.ts`; the count of attacks is 38).

- `Lost`: `code_no_limit`. `Unknown`: `not_confirmed`, `record_damaged`, `code_changed`, `code_unreadable`, `timed_out`. No other reason.
- `fingerprint(folder): Promise<{ code: string; hasLimit: boolean } | undefined>`. No times.
- `state/nanoclaw.json`: `{"version":1,"codeFolder","code","confirmedAt"}`. `codeFolder` is the real absolute path of `container/agent-runner/src` in the NanoClaw folder.
- `check({ recordPath }): Look`. The limit gone is `lost`, even if the fingerprint differs too. A different fingerprint with the limit still in it is `code_changed`.
- `pnpm run confirm -- FOLDER`, by default `~/nanoclaw`. It needs no running assistant. It shows the folder, asks for a typed `yes` from `/dev/tty`, looks again, and records only if nothing changed and the limit is in it.
- The guide must say what is not noticed: an assistant that still runs older code, a second agent group with other settings, a changed image. So restart the assistant after a repair, and before confirming.
- Tasks: T28a, then T29 and T31, then T30 and T32, then T33. One review, over the gate part (T29, T30, T31).
- The words of the messages and the all-clear are those of the spec (R34, R35.1), which was cut after 13.3 to 13.8 were written.

## 14. Web page, first version (W1)

2026-12-28. R36-R44, A39-A47, T34-T41, U12; built after I2 (13.10). Marks: **read**, **ran**, **assumed**. No new dependency.

**Start state (ran, eedcc8d, clean tree):** `pnpm typecheck`, `pnpm lint` clean; `pnpm test` 45 files, 2883 passed, 1 skipped, 67 s; `pnpm attacks` 35 of 35. I2 makes it 38, W1 makes it 47. Same four commands to finish.

### 14.1 How it works today (read)

| Fact | Where |
|---|---|
| One process; `startGate` wires log, guard, gate, chat, daily, two Unix sockets; tick each second | `src/main.ts` 252-383 |
| `run/` and `config/` reach the container; `control/` and `state/` never | `main.ts` 4-9, `nanoclaw/mounts.json` |
| `openQuestions()` returns approvals **with codes** and calls `tick()`, which can write | `gate/gate.ts` `openQuestions`, `tick` |
| The words of a question's list line exist only at ask time, in the chat route, by code | `gate/chat.ts` `#summaries`, 129 |
| The day's rules (which events, order, time words, cut and marked text) | `gate/blocks/calendar/summary.ts` |
| Log: one JSON line per entry; `result` entries have `rule` = status, `result` = reason | `gate/log.ts`, `gate.ts` `#handle`, `answer` |
| `src/` may import `node:http` only in the two network files; any `.js` under `src/` is a breach | `tests/boundary.test.ts` |
| Common code may not name calendar actions or fields | `tests/blocks.test.ts` 20-48 |
| The drawing: tabs left, one timeline, "Now" line, question below it, earlier rows collapsed | `.team/web-design/b-wide-light.png`, `b.html` |

Data: browser -> `web/server.ts` (checks) -> `PageApi.view()` -> `gate/page.ts` -> gate state, open questions, log tail, day cache (-> gate: stop, policy, log -> calendar) -> JSON -> `textContent`. Stored: log entries of readings, and `control/page-link` (a hash, 5 minutes).

### 14.2 Approach and decisions

| # | Decision | Why; rejected |
|---|---|---|
| 1 | Node's `http`, plain HTML, CSS, ES modules in `web/` at the root. No build, no framework | 6 files are enough. Vite (a dev dependency) would add a build step and a generated file to trust. `web/` is outside `src/` because `src/` is TypeScript only |
| 2 | Polling: `GET /view` every 2 s while `document.visibilityState` is visible; one answer holds all parts | R38.1 with no open streams, and a hidden page reads nothing. SSE: connection state and resume to get right |
| 3 | Same process as the gate | A second process needs a new channel into the gate, and the calendar read stays in the gate anyway |
| 4 | The server gets one function, `view(opened)`, and `claim(token)`. It never imports the gate or `fs`; `main.ts` hands it the file bytes | R39.4 by shape and by scan |
| 5 | `127.0.0.1` only, address `http://127.0.0.1:8737`. Not `localhost` | An IP literal cannot be rebound, and no other program can take it as `::1:8737` under the same name |
| 6 | **No cookie.** The browser keeps the key in `localStorage` and sends it as a header | Cookies are sent to every port of a host, which breaks R40.9. `localStorage` belongs to one port, is never sent by itself, and so there is no cross-site request to forge |
| 7 | The link command writes a hash into `control/`; no socket, the running gate is not asked | No new listener, no list entry, nothing on the path of "stop". `stop.sock` stays as it is |
| 8 | No rate limiter; caps on connections and times | Ran, below |

**Evidence for 3 and 8 (ran; stand-in server with a 20 KB answer and an fsync "stop" on a Unix socket in one process, 10 half-open connections, loopback):** stop p50 / max: idle 1 / 4 ms; 1,000 requests a second signed in 1 / 5 ms, unsigned 1 / 16 ms; as fast as it could serve (about 3,700 a second) 29 / 168 ms. The limit is 250 ms. Reading the last 1 MB of a 100 MB log and parsing it: 4 ms. A46 proves it on the real gate with 50 connections.

**Server (`web/server.ts`)**
- Options: `maxHeaderSize` 8192, `headersTimeout` and `requestTimeout` 5000, `keepAliveTimeout` 5000, `connectionsCheckingInterval` 1000 (the default 30 s would let hanging ones stay); `maxConnections` 64, `maxHeadersCount` 40.
- In this order, each failure with an empty body and nothing logged: `Host` exactly `127.0.0.1:PORT` (403); `Origin`, if present, exactly `http://127.0.0.1:PORT` (403); `Sec-Fetch-Site`, if present, `same-origin` or `none` (403); a body announced (`content-length` above 0 or `transfer-encoding`): 400 and close, no body is ever read; method and path in the fixed table (404). No URL is ever turned into a file path. No CORS header, so `OPTIONS` is refused.
- Every answer: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`, `Cross-Origin-Opener-Policy: same-origin`, `Cache-Control: no-store`.
- The whole handler is in `try`; `error` is handled. A failure to listen is said once and the gate goes on (R43.1). `close()` also calls `closeAllConnections()` (R43.5).

Ran in the installed headless Chromium on `127.0.0.1` with this CSP and referrer policy: modules load, the POST carries the real `Origin`, `Sec-Fetch-Site` is `none` then `same-origin`, the fragment is not sent, no cookie exists.

**Sign-in**
- `pnpm run page-link` (`node src/main.ts page-link`; not `link`, which pnpm has): 32 random bytes; writes `control/page-link` = `{"sha256","expires"}` (5 min) with `replaceFile`; prints `http://127.0.0.1:8737/#k=<43 base64url>`. A new one replaces the file (R40.3). It reads the port from the settings, and says so if the page is off.
- The page reads the fragment, removes it with `history.replaceState`, posts it. `claim` compares the hash and expiry and **unlinks before** saying yes (once only). The gate removes the file at start.
- The answer is a new 32-byte key. The server keeps only its SHA-256, in memory, for 7 days by wall and monotonic clock, at most 8. A restart ends all (R40.4). On 401 the page drops the key and says how to get a link.
- The static files hold no data and are the same for everyone (R40.5).

**Settings:** `webPage: { port: 8737 }` (optional; 1024-65535). Present = on, read once at start. The example gets it as a comment. The window says "The web page is on at http://127.0.0.1:8737. For a link: pnpm run page-link" or "The web page is off."

### 14.3 Interface

`src/web/types.ts` (the gate imports types from it; it imports nothing):

```ts
export type Part<T> = { ok: true; value: T } | { ok: false; say: string };   // `say`: a fixed sentence
export type Question = { what: string; asked: string; expires: string; expiresMs: number };
export type DayEvent = { group: 'all_day' | 'timed' | 'unclear'; fromMs: number; toMs: number;
  when: string; title: string; place: string };        // title and place as summary.ts writes them, « » and "(shortened)"
export type Day = { kind: 'loading' } | { kind: 'none'; say: string }
  | { kind: 'read'; readAt: string; events: DayEvent[]; more: number; empty: string };
export type Outcome = 'done' | 'waiting' | 'approved' | 'refused' | 'failed' | 'unknown' | 'no_result'
  | 'declined' | 'expired' | 'closed' | 'not_understood' | 'stop' | 'start';
export type Row = { ms: number; time: string; date?: string; outcome: Outcome; label: string;
  what: string; note: string; count: number };
export type View = {
  now: number; timeZone: string; date: string; utcNote: boolean;
  state: { on: boolean; warnings: string[] };
  questions: Part<{ list: Question[]; none: string }>;
  day: Day;
  actions: Part<{ rows: Row[]; older: boolean; damaged: number }>;
  tabs: { title: string; lines: string[] | null }[];   // from blocks only; null: "could not be read"
};
export type PageApi = Readonly<{ view(opened: boolean): View }>;   // synchronous, never waits, never throws
export function serveWeb(parts: { port: number; page: PageApi; claim(token: string): boolean;
  files: ReadonlyMap<string, { type: string; body: Buffer }>; clock: Clock; failed(): void
}): Promise<{ close(): Promise<void> }>;              // in server.ts
```

| Request | Answer |
|---|---|
| `GET /`, `/app.js`, `/view.js`, `/draw.js`, `/style.css`, `/icon.svg` | 200, the file |
| `POST /signin`, `Authorization: Link <token>` | 200 `{"key":"..."}`, else 401 |
| `GET /view` or `/view?opened=1`, `Authorization: Bearer <key>` | 200 `View`, else 401 |
| Anything else | 404 (403 or 400 as above) |

All sentences of the R36 table are made by the gate part; the browser adds only "Loading", "No connection to Inky since 14:03. What is below may be out of date." and how to get a link. The browser formats only the "now" time: `now` plus the time since the answer, in `timeZone`.

**Gate side: no way back to approvals, "stop" or the writer**

| New | Does | Must not |
|---|---|---|
| `Approvals.peek()` | Open approvals still within both clocks' limits | sweep, write |
| `Gate.waiting()` | `peek()` without undelivered ones; empty when stopped | call `tick` |
| `ChatRoute.pageQuestions()` | For each: `{ actionId, what: #summaries, askedAt, expiresAt }`. The code is used and dropped here | return the code |
| `Gate.readDay()` | See below. Only takes a reader | take a writer, touch count, notices, approvals |
| `Gate.pageWords()`, `Gate.tabs()` | Names, reasons and tabs of the blocks that are on | |
| `gate/page.ts` `pageApi(parts): PageApi` | Builds the view; drops every `actionId`; returns a frozen object with `view` only | hand out the gate |

`view()` keeps its last answer for 1 s, so a flood costs a lookup. Warnings: policy, settings (`loadPolicy`, `loadSettings`), log failing (`reportingLog` in `main.ts` gets `failing()`), no calendar, no chat, tool limit (the last verdict of I2's watch; the page never starts a look; T29 must expose it).

`readDay()`: stopped -> say so, no entry. Policy, settings, `decide(policy, reads, 'none')`, `block.refuses`, connection: as for a read. A refusal is logged with rule `page:<rule>`. Then the entry `allow`, rule `page`; if it cannot be written, nothing is read (R39.3). A guard operation begins, the block reads, `assertLive`, then the `result` entry as for any read. The promise joins `#handling`, so close waits for it. It returns the day with `live()`.

Day cache (`page.ts`): one, shared, one read at a time. A read starts in `view()` if the last attempt is at least 60 s old and (`opened`, or 5 min old). `view()` shows "loading" meanwhile, and "cannot be read" after 20 s. The cache is dropped if `live()` is false (so also after "stop" then "start"), or its date is not today. After "start" the events may take up to a minute to return: R38.2 allows one reading a minute.

**The block's part** (`block.ts`, optional; a block without it, or one that throws, leaves the rest working):

```ts
page?: Readonly<{
  names: ReadonlyMap<string, { words: string; read?: true }>;   // by action or operation
  reasons: ReadonlyMap<string, string>;                          // by log rule
  today?: { reads: string; list(source: Source<R>, day: { date: string; timeZone: string }):
    Promise<{ events: DayEvent[]; more: number }> };            // throws rather than give part of a day
  tab?: { title: string; lines(): string[] };                    // text only, from memory; no connection, no file
}>;
```
The calendar's is `blocks/calendar/page.ts`. It uses the entry, order and time words of `summary.ts` (export them; the summary's text and tests do not change), at most 100.

**Rows from the log** (`gate/page-log.ts`, pure apart from one read): last 1 MB (`located`, `READ`), cached by size and mtime; drop the first partial line; a line that is not a valid entry counts as damaged. Group by `actionId`, the last meaningful entry decides, newest 20; equal refusals or failures in a row are one row with `count` (also repeated failed page readings).

| Last meaningful entry | Outcome |
|---|---|
| `result`, rule `ok` | `done` (a read: not listed) |
| `result` `failed`, result `unknown_result` | `unknown`: "Result unknown. Check your calendar." |
| `result` `failed` / `refused` / `needs_input` | `failed` / `refused` |
| `approved`, or `allow` of a change, nothing after | `no_result` |
| `ask` (also after `result` `pending_approval`) | `waiting` if the id is in `waiting()`, else `closed`: "Not answered, no longer open" |
| `declined`, `expired` | the same |
| `refuse` | `refused`. Skip rules `not_open`, `not_delivered`: they follow a finished row |
| `stop`, `start` entries | the same; a refused `start` is `refused` |
| the block's `daily.action` | by `result`: `sent` done, `not_sent` refused ("Not sent"), `unknown` unknown |
| actions `chat_ignored`, `chat_message`, `answer`, `tool_limit`, and allowed reads | not listed |
| rule `unknown_action` | "An operation Inky does not have" |
| any other unknown action name or shape | `not_understood`: "Entry not understood" |

The name in the log is never copied into the view. Reasons: the gate's fixed map by rule or its prefix (`policy_invalid:`, `block_incomplete:`, `tool_limit:`), then the block's, then "Inky refused it." `older` is true if the file is larger than what was read and fewer than 20 rows came out.

**Browser files** (`web/`): `index.html` (skeleton, the seven tab texts as hidden panels), `style.css` (colours and fonts of `design/style.md`; system fallbacks; no `style=` attributes, the CSP refuses them), `app.js` (sign-in, polling, lost connection, tabs), `view.js` (pure: `View` -> plain `{tag, class, text, children}`), `draw.js` (builds it with `createElement` and `textContent` only), `icon.svg`.

**Timeline, "now", tabs**
- Oldest first. Above the line: actions and ended events, merged by `ms`; the last 3 shown, the rest in one `<details>` (narrow window: all in it). At the line: the number of open questions, the questions by `expiresMs`, then events under way. Below: all-day and unclear events together, then timed ones.
- Containers are fixed in `index.html` (`details` too); only a container whose content changed is redrawn, every 10 s for "now". They hold nothing focusable, so focus and position stay. One `aria-live="polite"` line gets only: state changed, new question, connection lost or back.
- Tabs: buttons; the page always starts on Today; state stays above. A block tab with one of the seven titles replaces that panel's text and mark, another title adds a tab. No tab is stored or fetched on its own. Narrow window: the buttons wrap.

### 14.4 Changes to safety tests (need the user's written yes)

`tests/boundary.test.ts`. One loosening: one file may import `createServer` from `node:http`.

1. After `LISTENS`, add:
   ```ts
   /** The one file that serves the web page. Of `node:http` it has `createServer` and types only. */
   const PAGE_SERVER = ['web/server.ts'];
   /** All that a file of the page may import from outside its folder. */
   const PAGE_MAY = ['node:crypto', 'node:http'];
   ```
2. In `LISTS`, add `'the page server': PAGE_SERVER,` and `'modules of the page': PAGE_MAY,`.
3. New `onlyServes(node)`, like `onlyListens`: named imports only, each `createServer`, or a type of `IncomingMessage`, `Server`, `ServerResponse`.
4. `imports(specifier, taken, listening = false, serving = false)`; the line
   `if (!network && !(listening && text === 'node:net')) report(`imports ${text}`);`
   becomes
   `if (!network && !(listening && text === 'node:net') && !(serving && text === 'node:http')) report(`imports ${text}`);`
   and the import-declaration branch passes `serving = onlyServes(node) && allows(PAGE_SERVER, file)`.

Stricter, same change (without it the page could import the gate, or `fs`, and write `stop.json`):

5. In `imports()`: `if (file.startsWith('web/') && !(to === undefined ? allows(PAGE_MAY, text) : to.startsWith(`web${sep}`))) report('the page sees more than its own files');` (types too).
6. In `visit`: in a `web/` file, the identifier `process` is a breach.
7. New planted cases, no old one changes: `createServer` from `node:http` in `gate/page.ts` and in `web/other.ts`; in `web/server.ts`: `{ request }`, the default of `node:http`, `node:https`, `node:fs`, `node:net`, a type of `../gate/gate.ts`, `process.env`.

Why not avoid it: `node:net` in the server needs only one more `LISTENS` entry, but means parsing HTTP by hand, which is the riskier code.

**Other expectations that change (not gate rules; tell the user):** `attacks-report.test.ts` and `scripts/attacks.ts` 38 -> 47; `nanoclaw-files.test.ts`, the list of `pnpm run` commands in the guide gains `page-link`. The golden transcript, `policy.yaml` and `tests/blocks.test.ts` rules do not change.

### 14.5 Testing the page

- **In `pnpm test`, no new dependency.** `view.js` and `draw.js` are loaded with `await import('../web/view.js' as string)` and a written type (ran: passes `tsc`). `draw.js` runs against a 30-line fake document that has `createElement` and `textContent` only, so `innerHTML` fails. A scan of `web/`: only the listed files; no `http:`, `https:`, `//` address, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`; `fetch` only of `/view` and `/signin`. The server is tested over real loopback HTTP.
- **Optional `scripts/page-check.ts`**, run by hand: loads Playwright from a path in `PAGE_CHECK_PLAYWRIGHT` (here `/opt/node22/lib/node_modules/playwright/index.mjs`, 1.63.0, ran); not in `package.json`. Made-up data on a fake gate; proxies removed, all hosts but `127.0.0.1` mapped to nothing. Checks what only a browser can: every request recorded (R42.1), R36.8 at 1280x720 and 320x640 with 100 events and 20 rows, no sideways scroll at 320 and 200 % (R42.2), tabbing and focus kept over a refresh (R42.3), light and dark screenshots. The developer of T38/T39 and the reviewer run it.
- **So R42.1's "a test records every request", R36.8 and R42.2 are not proven by `pnpm test`.** There the CSP and the scan hold R42.1. Making them automatic needs Playwright as a dev dependency (not recommended now).

### 14.6 Tasks

No file is in two tasks of one round. Sizes are estimated lines without tests.

| ID | Who | Files | Own tests | Size |
|---|---|---|---|---|
| T34+T36 gate part | A | new `gate/page.ts`, `gate/blocks/calendar/page.ts`; `gate/{gate,approvals,chat,block}.ts`, `blocks/calendar/{index,summary}.ts` | `tests/page-gate.test.ts` | 390 |
| T35 rows | B | new `gate/page-log.ts` | `tests/page-log.test.ts` | 170 |
| T37 server and sign-in | B | new `web/{types,server}.ts`, `src/page-link.ts`; `main.ts`, `gate/settings.ts`, `config.example/settings.example.yaml`, `package.json`, `tests/boundary.test.ts` | `tests/page-server.test.ts` | 300 |
| T38 page | C | new `web/{index.html,style.css,view.js,draw.js,app.js,icon.svg}` on made-up `View`s | `tests/page-view.test.ts` | 750 |
| T39 together | A | `main.ts` wiring (after T37), fixes in `gate/page.ts`; C: `app.js`; `scripts/page-check.ts` | tab of the test block, in `page-view` | 120 |
| T40 attacks | B | new `tests/attacks/a39-a47.test.ts`; `harness.ts`, `scripts/attacks.ts`, `attacks-report.test.ts` | itself | 0 |
| T41 guide | C | `docs/setup.md`, `nanoclaw-files.test.ts` | none | 0 |

Total about **1,700 lines**: 850 in `src/`, 750 in `web/`, 100 in scripts.

Order: `web/types.ts` first (B, 20 minutes of work), then A, B, C at once. T35 before T37 for B. A's `gate.ts` and `chat.ts` start after T29 and T30 are committed. With two developers, one takes C's tasks after T37. **One review**, over T34-T37 and the sign-in and drawing code of T38 (the boundary diff, codes, `claim`, request checks, the day's gate path).

**Tests, each rule once (about 25 plus attacks).** page-log: the table as one parametrised test; merging and the 20; unknown names never copied; damaged and long file. page-gate: state warnings; question view (the start in the chat's words, no tick, gone at expiry); the day's cases, cache drop at midnight and after stop/start; R39.2 compare of `state/` and `config/`; a failing tab. page-server: link used once, expired, replaced; static files without sign-in; failed start and close with open connections; off without the setting. page-view: every case of the R36 table drawn; timeline order and "now"; outside text stays `text`; the eight tabs and their texts; lost connection; the file scan. Attacks A39-A47 prove R39, R40 and R43.2/3, and A46/A47 the stop, policy, log and once-a-minute rules: not repeated elsewhere. A45 and A42 cover R40.7 by the key, not by the network.

T41: switching on; `page-link`; what it does not protect against; not to use `netsh portproxy` or publish the port; U12.

### 14.7 Risks and what U12 must show

| Risk | Handling |
|---|---|
| **WSL2 forwarding.** Microsoft says a Windows browser reaches a Linux server by `localhost` in NAT mode, and by `127.0.0.1` in mirrored mode (seen only as search excerpts of [networking](https://learn.microsoft.com/windows/wsl/networking); the host is blocked here). That `127.0.0.1` works in NAT mode is **assumed** | U12 step 1. If it fails, also accept `localhost:PORT` as Host and Origin and print that; a new, small decision, weaker than 5 |
| **Other devices.** NAT mode: they need a port forward that someone makes (same source). Mirrored mode lets the network reach WSL; that a `127.0.0.1` bind stays closed there is **assumed** | U12 step 6 from the phone, in the mode the user has. Even reached, a stranger needs a link or key |
| **The container.** NanoClaw at 622e16e maps `host.docker.internal` to the host gateway on Linux and no `--network host` was seen (read). A `127.0.0.1` bind is not reachable that way (**assumed**, Docker not run). Docker Desktop may reach host loopback | The key is the defence (R40.7); the guide already says no Docker Desktop. Optional U12 step: `curl` the address from the container |
| A Windows program that takes port 8737 on Windows would get the link | Runs as the user: outside R40's promise |
| The key is on disk in the browser profile | Ends with the gate, at most 7 days |
| 64 held connections lock the user's page out | The gate and "stop" are unaffected |
| A flood on a much slower computer | 168 ms here at saturation; if A46 is near 250 ms, add a request cap |
| `gate.ts` changes under I2 | Start A's edits after T30 |
| A log of mostly reads shows fewer than 20 rows | R37.4 sentence |

**Spec points (not changed):** R42.1's test (14.5); U12 step 4 "they come back" can take a minute after "start" (R38.2); the drawing's "Add an event, starting today at 12:30" is not the chat's words, R36.4 holds ("Create an event, Monday 2026-12-28 12:30 (UTC-05:00)"); R39.2 is met for Inky's state, while signing in removes `control/page-link`.

**For the user:** (1) written yes to 14.4 (recommended). (2) Port 8737 and the browser check as an optional script: recommended, both can change later.

### 14.8 If the page should later work from anywhere (information only, Q19 b)

- Falls: `127.0.0.1` only, the one-time link from a terminal, the key in `localStorage` for 7 days, no TLS.
- Needed instead: TLS, a real sign-in per device with revocation, rate limits, and most likely a separate process or a private network in front.
- Stays: `PageApi` and its view-only shape, the gate part, the log rows, the browser files.

## 15. Own reminders (M2)

2026-12-29. R51-R58, A48-A57, T49-T58, U14. Marks: **read** (source), **ran**, **assumed**. No database, no new dependency.

**Start state (ran, 13fca40):** `pnpm typecheck`, `pnpm lint` clean; `pnpm test` 55 files, 3048 passed, 1 skipped, 51 s; `pnpm attacks` 47 of 47. M2 makes it 57. Same four commands to finish.

### 15.1 What is there, and what is too narrow (read)
**Used again, unchanged:** the block list and `openBlocks`; `decide`; `Approvals`; "stop" and the guard operation; `ChangeLimit` through `context.take`; `context.ask`, `context.send`, `context.log`; `ChatRoute.sendOnce`; `shown()`; `atTime` (ran: 02:30 on 2027-03-14 in Los Angeles gives 03:30; 01:30 on 2027-11-07 gives the first one); `files.ts`; page rows and tabs.
| Too narrow for a second block | Where | Smallest change |
|---|---|---|
| Every listed block is on | `open-blocks.ts` 55, `connect.ts` 93 | A block may say when it is switched on |
| Only one block may undo | `open-blocks.ts` 60, `gate.ts` 644-647 | 15.4 |
| A read is a static function, with no state of the block | `block.ts` 65, `gate.ts` 652-754 | `read: true`, answered by the opened block |
| A timed message is one fixed daily one | `block.ts` `daily`, `daily.ts` | An `outbox` beside it; `daily.ts` stays |
| A block cannot know whether a chat exists | `gate.ts` `OpenParts` | `hasChat()` |
| A block may not import `files.ts` | `tests/blocks.test.ts` 102-108 | New `gate/saved.ts` |
| An off block leaves no trace on the page, and its old log rows lose their names | `gate.ts` 526-559 | Names from all listed blocks; `View.off` |

**Chosen:** a second block in `gate/blocks/reminders/`, with its own file; the gate's side of sending in `gate/outbox.ts`, so that policy, "stop" and log are never the block's job. **Rejected:** reminders as Google Calendar events: they would arrive by Google, not by Inky, past "stop" and the gate.

### 15.2 Where it lives (estimated `src/` lines)
| File | Holds | Lines |
|---|---|---|
| `blocks/reminders/types.ts`, `times.ts` | Saved shapes; repeats, next time, words for a time, night | 40 + 110 |
| `blocks/reminders/store.ts`, `gate/saved.ts` | The file | 130 + 25 |
| `blocks/reminders/index.ts`, `operations.ts` | The block, schemas, descriptions | 100 + 70 |
| `blocks/reminders/change.ts`, `words.ts` | List, set, change, delete, the ruling, approved; question and note texts | 220 + 100 |
| `blocks/reminders/undo.ts` | Undo | 70 |
| `blocks/reminders/deliver.ts` | What is due, retry, late, unsure, missed, notes | 160 |
| `blocks/reminders/page.ts` | Names, reasons, tab lines | 40 |
| `gate/outbox.ts` | Checks, log, send | 110 |
| `gate/{gate,block,open-blocks,asked,connect,settings,page,page-log}.ts`, `main.ts`, `undo-store.ts`, calendar `index.ts`, `web/types.ts` | Seams | 170 |
| `web/view.js`, `app.js` | The tab (about 1,350 lines in all) | 20 |

**The file** is `state/reminders.json`, beside `undo.json` (mode 0600, `located()`, `replaceFile` + `syncFolder`). Missing means none. Not a valid file, a link, or over 4 MiB means damaged: nothing is sent, changed or overwritten; the chat is told once per run. It is read again when its bytes change. Ended reminders are erased after 7 days, changes after 24 hours. A new change that would make it pass 2 MiB is refused (`not_saved`); marks are always written. Add `reminders.json` to `.gitignore`.

**Mark before send.** Each occurrence is named by its **local date** (no schedule has two on one date). `claim` saves `used = date` and `open = {at, sending: true, unsure}` and syncs, then the message is handed to the chat. So a restart, a clock set back or another time zone cannot bring the same one.
| After the claim | Next |
|---|---|
| `sent` | `open` removed; a single reminder ends |
| `not_sent` (certain) | Kept, tried again 1 minute later, without limit |
| `unknown`, or found with `sending: true` after a restart, and `unsure` false | `unsure: true`; one more, headed "You may have had this already." |
| The same with `unsure` true | Given up, ended `unsure`. Never a third |

`deliver.ts` also keeps the claimed and dropped occurrences in memory, so a result that cannot be saved does not send again in this run. A newer occurrence replaces an older open one (only the latest missed, R54.3). `used` more than one day ahead of today is set back to today. A change of time or repeat clears `used` and sets `since` to now; a change of text keeps both.

**Times.** A reminder is due at the latest occurrence with `at <= now`, `at > since` and `date > used`; `at` is `atTime(date, time, zone)` of the settings' zone. Month day 29-31 becomes the last day. `inMinutes` is stored as the clock date and time of the instant rounded up to a minute, plus `shiftMs` only if that clock time occurs twice and the second is meant. Late: more than 5 minutes. From 21:00 to 07:00 a message goes only if it is not late **and** its own time is in those hours; otherwise it waits for 07:00.

**Sending (`outbox.ts`, each tick, several at once, none twice at a time):**
1. No chat or invalid settings: nothing.
2. Stopped: `drop` marks what is due as not sent and counts it; end. `Gate.start()` calls `drop` once more before it turns on, so that nothing that fell due while stopped slips through.
3. Send the pending note, if any.
4. Per due message: `decide(policy, 'send_reminder', 'none')` must be `allow` (else one `refuse` entry per message and rule, and it stays due, so it comes late); begin a guard operation; write `allow` (if that fails, nothing); `claim()`; if the operation is no longer live, `done('not_sent')`; else `sendOnce` with no `await` between; `done`; write `result` (`sent`, `not_sent`, `unknown`). After any refusal or failure, that message waits 1 minute.

The tool-limit look is not asked (R55.6). **Notes** (R55.3 after a change without a code, saved in the same write as the change; R54.4 "N reminders were not sent"; R56.4) are the gate's words, held while stopped, retried only if certainly not sent. **Shared with the calendar:** the one `ChangeLimit`; "stop" (approvals die, nothing is sent); a failing log (nothing changed or sent, late later); an invalid policy or settings file (everything refused, late later). The noun becomes "your calendar or your reminders" only while reminders are on.

### 15.3 One "undo" for two blocks (R52.3)
`Opened.changed?(actionId?): number | 'unknown' | undefined`: when the named change, or the latest not undone, was made. `'unknown'`: its records cannot be read. A record dated later than the clock counts as latest, so that its own block refuses it.

In `gate.ts`, **only when more than one block can undo**: with a name, the block that has it, else one that cannot tell, else the first. Without a name, one that cannot tell, else the latest; with none, the first. The chosen block's `undo` then runs as today. With reminders off there is one such block and no line of behaviour differs. `open-blocks` refuses a second undo that lacks `changed` (so `room.test.ts` "a second undo" still holds). Calendar: `UndoStore.changed()`, about 15 lines; its `choose` does not change.

Reminder undo: set → delete; change or delete → restore `before`, keeping `used`, with `since` now. Refused: a single reminder already sent or whose time has passed, one changed since, a 21st, a duplicate, older than 24 hours. Never an older change instead. **Consequence:** while `reminders.json` is damaged, "undo" without an ID is refused for the calendar too, since it cannot be told which is latest. With an ID it works. This gives way on "the calendar goes on working" (R56.4) to keep R52.3.

### 15.4 The code for a night time or beyond the limit (R54.6, R55.1)
One function in `change.ts`, used by set, change, delete and undo:
```ts
/** The policy decides first. What follows can only turn "allow" into "ask", never the reverse. */
function ruling(context: BlockContext, action: string, after: Content | undefined) {
  const { verdict, rule } = decide(context.policy, action, 'none');
  if (verdict === 'refuse') return { kind: 'refuse', rule };
  if (verdict === 'ask') return { kind: 'ask', rule };
  if (after && isNight(after.schedule.time)) return { kind: 'ask', rule: 'reminders.night' };
  const place = context.take(); // 20 an hour, shared with the calendar (R1A)
  if (!place.ok) return { kind: 'ask', rule: limitRule(place.limited), limited: place.limited };
  return { kind: 'run', rule, place };
}
```

Night is 21:00 to 06:59 of the **resulting** reminder, so also a text change of a night reminder and an undo that restores one. A night ask takes no place; an approved change does not count (R1A.4). `policy.yaml` has the line's comment; the code has the number.

`run`: `log allow` → `context.send(what, {action, subject: 'solo', within: place.within}, save)` → `log result`. A save that fails answers `failed`; its place stays counted (only the block with the connection may give one back after a send, R24.1), which is the stricter side. `ask`: the proposal is `{action, reminderId, before, after, undoes}`; **omit** absent keys, as the approval's digest throws on `undefined` (read: `approvals.ts` 47-65). `approved()` reads again and stops if the reminder differs from `before`, a single time has passed, or it is now a 21st or a duplicate. It is not asked a second time.

### 15.5 Interface
```ts
// blocks/reminders/types.ts
type Schedule =
  | { every: 'once'; date: string; time: string; shiftMs?: number }
  | { every: 'day'; time: string }
  | { every: 'week'; days: Weekday[]; time: string }
  | { every: 'month'; day: number; time: string };
type Content = { text: string; schedule: Schedule };
type Reminder = Content & {
  id: string; since: number; used?: string;
  open?: { at: number; actionId: string; sending: boolean; unsure: boolean };
  lastMissed?: number; ended?: { at: number; how: 'sent' | 'unsure' | 'missed' | 'deleted' };
};
type Change = { actionId: string; at: number; reminderId: string;
  before?: Content; after?: Content; undone?: true };
type Saved = { version: 1; reminders: Reminder[]; changes: Change[]; untold: number;
  notes: { id: string; text: string }[] };
// store.ts: new ReminderStore(path | undefined, clock)
read(): Saved;                               // throws if damaged
update<T>(edit: (s: Saved) => T, grows?: boolean): T;  // all or nothing; throws if not saved
last(): Saved | 'damaged';                   // memory only
// times.ts
latestUpTo(s: Schedule, ms: number, zone: string): { at: number; date: string } | undefined;
nextAfter(s: Schedule, ms: number, zone: string): { at: number; date: string } | undefined;
isNight(time: string): boolean;
repeatInWords(s: Schedule): string;          // "every Sunday"
whenInWords(at: number, zone: string): string; // "Sunday 2027-01-03, 10:00"

// gate/block.ts, additions (all optional)
Block.switchedOn?(settings: Settings): boolean;  // without it: always on
OperationSpec.read?: ((request, context) => Promise<Answer>) | true;
OpenParts.hasChat(): boolean;
Opened.read?(request, context: ReadContext<R>): Promise<Answer>;
Opened.changed?(actionId?: string): number | 'unknown' | undefined;
Opened.tab?(stopped: boolean): string[];         // from memory
Opened.outbox?: Outbox;
type Outcome = 'sent' | 'not_sent' | 'unknown';
type Message = { actionId: string; text: string; claim(): boolean; done(o: Outcome): void };
type Outbox = {
  action: string;                                // 'send_reminder', also in `actions`
  due(now: Date, zone: string): Message[];       // never throws
  drop(now: Date, zone: string): void;           // while stopped
  note(): { text: string; done(o: Outcome): void } | undefined;
};
// web/types.ts
View.off?: string[];                             // tab titles of blocks switched off
// web/view.js
tabs(added = [], off = [])
```

**Operations** (flat: `requests.ts` refuses arguments nested deeper than one object and one list):
| Name | Arguments | `ok` result |
|---|---|---|
| `list_reminders` | `{}` | `{timeZone, reminders: [{reminderId, repeat, next, lastNotSent?, untrusted: {text}}], finished: [{reminderId, how, when, repeat, untrusted: {text}}]}` |
| `set_reminder` | `{text, repeat, date?, time?, inMinutes?, days?, dayOfMonth?}` | `{reminderId, repeat, next, timeZone, untrusted: {text}}` |
| `change_reminder` | `{reminderId, text?, repeat?, date?, time?, inMinutes?, days?, dayOfMonth?}` | the same |
| `delete_reminder` | `{reminderId}` | the same, `deleted: true` |
| `undo` (common) | `{actionId?}` | the same, `undone` |

`text` 1-200; `repeat` is `once|daily|weekly|monthly`; `days` 1-7 of `mon`..`sun`; `inMinutes` 1-1440. `once` takes `date`+`time` or `inMinutes`; `daily` `time`; `weekly` `days`+`time`; `monthly` `dayOfMonth`+`time`. A change merges with the old schedule and is checked the same way.
| Refused (`reason`) | Log rule |
|---|---|
| `invalid_request` | `reminder_text`, `reminder_address`, `reminder_time`, `reminder_past`, `reminder_far` (over a year), `reminder_unknown`, `reminder_duplicate`, `reminder_full` (21st), `reminder_same` (nothing to change) |
| `chat_unavailable` | `no_chat` |
| `internal_error` | `not_saved`, `reminders_damaged` |
| `event_changed` | `reminder_changed` |
| `nothing_to_undo`, `already_undone` | the same |

No new `Refusal` value. `pending_approval`, `policy`, `stopped`, `log_unavailable` and `unknown_action` (`block_off`) come as today. The 200 characters count UTF-16 units. No log entry holds text, time or repeat (R55.7). The line for an open question is the action and the next time ("Set a reminder, Sunday 2027-01-03, 23:00"), never the text.

**Settings:** `reminders: true` (optional boolean; `switchedOn`), read at start; a settings file invalid at start leaves them off until a restart. The window says "Reminders are on." or "off" **only if the entry is there**. **`get_policy`** leaves out the lines of a block that is switched off. **Tab:** on, `tab()` gives "Inky is stopped, so no reminder is sent." (if so), then `every Sunday, next Sunday 2027-01-03, 10:00: «…»` per reminder, or "No reminder is set."; damaged throws ("could not be read"). Off: `View.off` has `Reminders`; `view.js` lists it with the built tabs, mark "Switched off.", body "Nothing is sent while it is off." **Rows:** `LogWords` gets `sent?: string` (the outbox's action), treated as `daily`.

### 15.6 Existing tests that change
**Ran** in a copy: a stub second block with the four operations and six policy lines, `get_policy` as above, and only the edits below (not yet 47 → 57): 3100 passed, 1 skipped, 0 failed; attacks 47 of 47. The golden transcript, `server`, `boundary`, `blocks`, `access`, `page-*` and `instructions` tests stayed as they are. The stub had no console line, question or delivery, so those rest on reading.
| Test, lines | Change | Covered by the user's yes? |
|---|---|---|
| `tests/policy.test.ts` 14-34 | Six lines in `expected` | Yes (Q23, Q27: policy lines) |
| `tests/requests.test.ts` 10-19 | Four entries in `valid` (all fields given are required ones; line 57 does not change) | Yes (Q27: lists of operations) |
| `tests/blocks/room.test.ts` 525-529 | `['calendar','reminders']`, test name, and the written reason in place of R25.2-R25.4 | Yes (Q27) |
| the same, 523 and 531 | `reminders: A48..A57`; a fake is required of a block with a connection, `chat` and `clock` for reminders | Yes (Q27, its assumption 1) |
| `scripts/attacks.ts` 19-20; `tests/attacks-report.test.ts` 28, 35, 116, 139 | 47 → 57 | Yes (spec "Attacks": expects 57) |

**Nothing needs a new yes,** given these three choices. Each alternative would need one:
| Choice | Else |
|---|---|
| `get_policy` leaves out an off block's lines | `server.test.ts` 728: reply 1076 characters, bound 1000 (ran); golden transcript |
| No window line without the settings entry | One new console line in the golden transcript |
| New U9 prompts are `N1`-`N3`; old instruction sentences stay, new ones follow | `nanoclaw-files.test.ts` wants exactly P1-P16; `instructions.test.ts` wants the sentences |

`nanoclaw-files.test.ts` 295 does not change, but fails until `docs/setup.md` lists twelve tools (T50). New files must use no computed property names, so `boundary.test.ts` stays.

### 15.7 Addresses in a reminder (R53.2)
**Sent today (read, `chat/telegram.ts` 382-386):** `{chat_id, text, link_preview_options: {is_disabled: true}}`, no `parse_mode`, no `entities`. That stops the preview only.

**Official documentation: not checked.** `core.telegram.org` is outside this session's allowed domains; no other way was tried. That clients make addresses, numbers, `@names`, `#tags` and `/commands` tappable in plain text is **assumed**. So, as R53.2 says, such texts are refused (`reminder_address`), with `/iu`:

`:\/\/ | www\. | (mailto|tel|tg|sms): | @ | (^|\s)[#\/]\p{L} | (^|\s)\$\p{L} | [\p{L}\p{N}-][.。．｡]\p{L}{2} | \d{1,3}(\.\d{1,3}){3} | \d([\s().-]?\d){6}`

This also refuses phone numbers, written-out dates such as 2027-01-03, and "report.pdf". The message says why. The text is never altered.

### 15.8 Tasks
All backend but T55. `types.ts` (15.5) is committed first. Each: the four commands.
| ID | Files | Own tests | After |
|---|---|---|---|
| T49 keeping and times | `reminders/{types,times,store}.ts`, `gate/saved.ts`, `.gitignore` | `tests/reminders-store.test.ts`: each repeat, short months, both clock changes, zone change, damaged, link, too large, failed save | - |
| T50 block and all common seams | `reminders/{index,operations}.ts` and stubs of `change`, `words`, `undo`, `deliver`, `page`; `gate/{gate,block,open-blocks,connect,settings,page,page-log}.ts`; `blocks/index.ts`, `web/types.ts`, `policy.yaml`, `config.example/settings.example.yaml`; `docs/setup.md` tool list; `tests/{policy,requests}.test.ts`, `blocks/room.test.ts` | `tests/reminders-block.test.ts`: off (operations, `get_policy`, noun, page), on | T49 types |
| T51 set, list, change, delete | `reminders/{change,words}.ts`, new `gate/asked.ts` (moves `notAsked` unchanged), calendar `carry-out.ts`, `approved.ts` imports | `tests/reminders-change.test.ts`: ruling (policy ask and refuse, night edges, 21st mixed with calendar), each refusal, approved rechecks, log without text | T50 |
| T52 one undo | `reminders/undo.ts`, `gate/gate.ts`, `calendar/{undo-store,index}.ts` | `tests/reminders-undo.test.ts`: the routing cases of 15.3 | T51 |
| T53 sending | `reminders/deliver.ts`, `gate/outbox.ts`, `main.ts` | `tests/reminders-send.test.ts`: the table of 15.2, late, night, stopped and start, policy and log failing, a hanging send and "stop" | T50 |
| T54 page content | `reminders/page.ts` | cases in `reminders-block`: tab lines, stopped, damaged, row names | T50 |
| T55 the tab (frontend) | `web/{view,app}.js` | new cases in `page-view.test.ts`; `scripts/page-check.ts` by hand | T54 |
| T56 instructions | `nanoclaw/instructions.md` (a "Reminders" section without an R13 number, R58.1), U9 part of `docs/setup.md` (N1-N3) | existing `instructions`, `nanoclaw-files` | T50 |
| T57 attacks | new `tests/attacks/a48-a57.test.ts`, `harness.ts`, `scripts/attacks.ts`, `attacks-report.test.ts`, `room.test.ts` IDs | itself | T52, T53, T55 |
| T58 guide | `docs/setup.md` (switching on, six policy lines by hand, R56.2, U14), `README.md`; the public page's new wording is only proposed to the user | existing | T53, T55, T56 |

| Round | Side by side |
|---|---|
| 1 | T49, T50 |
| 2 | T51, T53, T54, T56 |
| 3 | T52, T55 |
| 4 | T57, T58 |

One review over T50-T53 (ruling, sending, undo routing, the off switch).

### 15.9 Risks, and where the requirements do not fit
| Risk | Handling |
|---|---|
| **Largest:** a reminder lost or doubled across stop, restart, clock and failed saves | One state table (15.2), a test per row, A52-A54, review |
| Tappability unchecked; the refusal may miss a form | U14 by eye; check the documentation once the host is allowed |
| A fooled assistant sets a daytime reminder; the gate cannot block it | Marked text and a note at once (R55.3) |
| Many due at once meet Telegram's rate limit | Retried if certainly not sent (**assumed** that such a refusal counts as certain) |

| Requirement | Why it does not fit (evidence) | Plan |
|---|---|---|
| R53.2 "nothing can be tapped" | 15.7 | Refuse broadly: more reasons than R51.4 lists |
| R55.5 the window says whether on | The golden transcript records console lines | Says it only with the settings entry |
| R2.2 returns the policy | 15.6 | An off block's lines are left out |
| Policy `undo_reminder: allow` against R54.6 | An undo can restore a night time | Asks: stricter |
| R56.4 against R52.3 | 15.3 | "undo" without an ID is refused while damaged |
| R3.4 asks again | Written for events | A changed reminder ends the approval |

**For the user:** nothing needs a new yes. To know: phone numbers and addresses cannot be in a reminder; the three choices in 15.6 can be undone with a yes each.

## 16. Calendar reminders (CR)

2026-12-29. R61-R69, A58-A67, T63-T70, U15. The user approved Q28-Q30 as recommended on 2026-12-29. Marks: **read**, **ran**, **search**, **assumed**. No new dependency, database or migration.

**Start state (ran, 56709fc):** `pnpm typecheck`, `pnpm lint` clean; `pnpm test` 61 files, 3379 passed, 1 skipped, 55 s; `pnpm attacks` 57 of 57. CR makes it 67. Same four commands after each task.

### 16.1 How it works today (read)
- Summary: `gate/daily.ts`, one message per date, date saved first; reads through `gate.daily()` (`gate.ts` 368-382: wrong-calendar check, `#source`).
- Own reminders: `gate/outbox.ts` (`Sender`) with `Outbox` (`block.ts`): policy, "stop", log, `claim`, send, `done`, 1-minute wait. It reads nothing and does not check the night.
- `gate.outbox()` (`gate.ts` 385) gives the **first** block's outbox; the calendar is listed first.
- Shared already: `gate/saved.ts`, `shortened()`/`shown()` (`message.ts`), `readAll` and `instant`/`isDeclined`/`isAllDay` (calendar `read.ts`, `event.ts`).
- `TAPPABLE` is private in `blocks/reminders/change.ts` 15; `isNight` in its `times.ts`. A block may not import another (`tests/blocks.test.ts`).

### 16.2 Approach
**Two things on common parts.** `daily.ts` stays untouched. CR is an outbox of the **calendar block**, run by a second `Sender`, which gets one optional step, a look at the calendar. **Rejected:** folding `daily.ts` into it: rewrites a working sender and its tests for no new behaviour.

| Shared | From | To |
|---|---|---|
| `tappable(text)` (moved unchanged: raw and NFC) | reminders `change.ts` | `gate/message.ts` |
| `isNight('HH:MM')` | reminders `times.ts` (re-exported) | `src/time.ts` |
| `readAll` (exported), `text`, `instant`, `isDeclined`, `isAllDay` | calendar block | stay |
| `Sender`, `readSaved`/`writeSaved`, `shortened` | gate | stay |

**Not `gate.outbox()`:** the new one is `Opened.coming`, so own reminders and their tests stay as they are.
**Not `drop()` for R67.2:** `stop.json` already holds `since`, the time of the latest "start" (`stop.ts`, `record`). A reminder whose time is `<= since` is never due, also after a restart. Nothing extra is saved and `Gate.start()` does not change.

### 16.3 Data: input, storage, output
| Requirement | Path |
|---|---|
| R61 | `eventReminderMinutes` in `settings.yaml`, read on every tick by `settings.ts` and the block; new reason `bad_reminder_minutes`; window lines in `main.ts`. No operation added |
| R62, R63 | `readAll(now, now + minutes + 10 min)` → in memory only: `{sha256(id), start, title, place}` of events that qualify |
| R63.4, R65.1 | A look every 5 min, and again when something is due and the last is 60 s old. Due only on a look under 60 s old (monotonic), so no separate check before sending. About 173 looks a day (168 + 5, computed) |
| R64 | Title and place: `tappable` also on NFKC and with ignorable characters removed → placeholder; else `shortened` at 102 and 62 (as `summary.ts`). One message, 10 lines |
| R66 | The file below, written in `claim()` before `sendOnce` |
| R67 | `Sender` requires **both** `read_calendar` and `send_event_reminder` before a look and again before a send. `claim()` checks night, start not passed, still on, fewer than 5 |
| R65.4 | "Cannot read" is an ordinary `Message` from `due()` (not `note()`, which skips the policy, `outbox.ts`): counted, logged, once a day. The 30 min restart after night, "stop" or a gap |
| R68 | Look: `allow` then `result` `ok`/`failed` under `read_calendar` (successful ones are not listed). Send: as today, row "Event reminder" |

**Saved**, `state/event-reminders.json` (mode 0600; add to `.gitignore`):
```ts
{ version: 1, day: 'YYYY-MM-DD', count: 0..5, unreadSaid: boolean,
  sent: { event: string /* sha256 */, start: number /* ms */, on: 'YYYY-MM-DD' }[] } // `on` older than 2 days is erased
```
An entry means "used": the same `event` and `start` is never sent again, and 2 entries with one `event` and `on` today end that event for the day. No "sending" mark is needed.
| After `claim` (entries added, `count` + 1, saved) | Next |
|---|---|
| `sent`, `unknown`, or Inky ended meanwhile | Nothing changes: never again ("sent" means possibly sent) |
| `not_sent` (certain), also "stop" just before | Entries removed, `count` - 1; tried after 1 min while the start is ahead. If that cannot be saved, they stay used |
| Cannot be saved | `claim` is false: nothing is sent |

Damaged, over 512 KiB, or `day` more than one ahead: replaced by today with `count: 5`, one window line. One day ahead (zone change): count kept.

### 16.4 Interface (no frontend change)
```ts
// block.ts, additions
Outbox.look?: {
  reads: string;                       // 'read_calendar', also in `actions`
  wanted(now: Date, zone: string): boolean;               // never throws
  run(source: Source | undefined, now: Date, zone: string): Promise<void>; // rejects: not read
};
Opened.coming?: Outbox;                // action 'send_event_reminder'; drop() does nothing, note() gives nothing
OpenParts.startedAt(): number | undefined;   // from stop.json; undefined: nothing is due
OpenParts.say(line: string): void;
// gate.ts
coming(): { outbox: Outbox; source(o: Operation, s: Settings): Source | undefined } | undefined; // as daily()
// page-log.ts
LogWords.watched?: string;             // treated as `daily` and `sent`
// settings.ts
eventReminderMinutes?: number;         // integer 5..120
```
**Errors:** none reach the assistant. Log rules: the policy's own, `policy_invalid:*`, `not_claimed`, `stopped`, and a failed look's `Failure`.
**`get_policy`** leaves out `send_event_reminder` while the settings have no minutes, as it does for switched-off reminders. **Ran** (throwaway clone, policy line only, clone deleted): 3 tests fail: `policy.test.ts`, the golden transcript, and A55 (which wants no "reminder" in `get_policy` while off). The rule keeps the last two unchanged (**assumed** until T63 runs).

### 16.5 Google (assumption 3)
`developers.google.com` did not resolve again, so no official page was read. All **search** results:
- Answers are `needsAction`, `declined`, `tentative`, `accepted` ([Events](https://developers.google.com/calendar/v3/reference/events)).
- `events.list` without a type filter returns all types, `workingLocation` named among them ([list](https://developers.google.com/calendar/api/v3/reference/events/list), [event types](https://developers.google.com/workspace/calendar/api/guides/event-types)). Whether such an entry can be timed: not found.
- Whether a stranger's invitation enters the calendar depends on the user's setting ([help](https://support.google.com/calendar/answer/13159188)). What the API returns for it: not found. The guide names the setting.

**Strict reading in code:** not `cancelled`, not all-day, start readable, not declined, `eventType !== 'workingLocation'`, and **either `organizer.self === true` or an own attendee entry `accepted`/`tentative`**. This is stricter than R62.3 as written ("has guests"): someone else's event without a listed guest (perhaps those Gmail makes, or imports; **assumed**) gets no reminder. `pm` should reword R62.3 to match and say so under Q29.

### 16.6 Size
About **480 lines in `src/`** (estimate): calendar block `coming.ts` 60 (which are due), `coming-text.ts` 45, `coming-store.ts` 70, `coming-outbox.ts` 130, `index/page/read.ts` 20; gate `outbox.ts` 45, `gate.ts` 35, `block.ts` 15, `settings.ts` 8, `page-log.ts` 3; `main.ts` 25; `stop.ts` and moves 25.

### 16.7 Tasks: four, in three rounds
The types of 16.4 are committed first.
| Task | Files | Tests | Round |
|---|---|---|---|
| **A** Which events, what text (T64, T65) | `blocks/calendar/{coming,coming-text}.ts`, `message.ts`, `time.ts`, reminders `change.ts`, `times.ts` | new `coming-choice`, `coming-text`: each exclusion, clock changes, 07:00, tappable forms; reminder tests unchanged | 1 |
| **B** Switch and look (T63, T66) | `settings.ts`, `stop.ts`, `block.ts`, `gate.ts`, `outbox.ts`, `page-log.ts`, `main.ts`, calendar `{index,page,read}.ts`, stub `coming-outbox.ts`, `policy.yaml`, settings example, `policy.test.ts` | new `coming-look`: bad value, off, each policy line, log failing, under 250 looks, partial read, hanging look and "stop" | 1, beside A |
| **C** Sending once, the page (T67, T68) | `blocks/calendar/{coming-store,coming-outbox}.ts`, calendar `page.ts`, `.gitignore` | new `coming-send`: a case per row of 16.3, 5 and 2 a day, damaged, "stop"/"start"/restart, cannot read, the row | 2 |
| **D** Attacks and guide (T69, T70) | `tests/attacks/a58-a67.test.ts`, `harness.ts`, `scripts/attacks.ts`, `attacks-report.test.ts`, `blocks/room.test.ts`; `docs/setup.md`, `README.md`; public page text only proposed | itself; the permitted day | 3, attacks beside guide |

One review over B and C (the gate step, saving, "stop").

### 16.8 Existing tests that change
| Test | Change and why | Show with |
|---|---|---|
| `tests/policy.test.ts`, after line 17 | Add `send_event_reminder: 'allow',`: the list is the whole policy (**ran**: fails without) | the policy line, Q28 |
| `tests/attacks-report.test.ts` 28, 35, 116, 139 | 57 → 67 (with `scripts/attacks.ts` 19-20) | A58-A67 |
| `tests/blocks/room.test.ts` 523-525 | `calendar: [...slice(0, 47), ...slice(57)]`, `reminders: slice(47, 57)`. It would pass unchanged but count the new attacks as the reminders' (**read**) | A58-A67 |

Unchanged given 16.4: `transcript.golden.txt`, `a48-a57.test.ts`, `server`, `reminders-*`, `summary*`, `blocks`.

### 16.9 Needs the user's yes
Only Q28, as already asked: the line `send_event_reminder: allow   # before an event, only to the user's own gate chat` after `send_summary` in `policy.yaml`; the same entry in `tests/policy.test.ts`; and in `BRIEF.md` the row `| Remind me of an event in my calendar | ... |` and "Phase 1f", exactly as in the spec. No file of these changes before that yes. The user's own policy copy needs the line by hand.

**If answered the other way.** Q29 (remind of unanswered): drop the organizer/answer condition in `coming.ts`; A60 then expects such reminders, up to the 5; R62.3 goes. Q30 (missed are left out): due only within 1 minute of its time, nothing held for 07:00; other cases in A, A63 and U15 step 3. Neither changes files, tasks or size much.

### 16.10 Risks
| Risk | Handling |
|---|---|
| **Largest:** a stranger's text reaches the user as Inky's message | Strict reading, marked text, nothing tappable, 5 a day; A58-A61 |
| A real event gets no reminder (strict reading) | Summary still lists it; guide; U15 |
| Google's fields unverified; code never ran against Google | U15 with an unanswered invitation from a second account and a working location |
| The log grows by about 60 KB a day from looks (estimate) | The page reads the last 1 MiB, about two weeks |
| Title refusal is broad (phone numbers, dates) and tappability is unchecked (15.7) | Placeholder, event still announced; U15 step 5 |
| Clock set back after a "start" | Reminders up to that time are dropped: the safe side |

## 17. Calendar through Google's MCP server (CM)

2026-12-29. Option B of `.team/calendar-mcp.md`, approved. Marks: **read** (our code), **ran**, **G** (Google's page), **?** unverified.
**Start (ran, 6ea515b):** `pnpm typecheck`, `pnpm lint` clean; `pnpm test` 68 files, 3735 passed, 1 skipped, 128 s; `pnpm attacks` 68 of 68. Same four after each task. No new dependency or migration.

### 17.1 Today (read)
- `calendar/google.ts` (572): sign-in, one-send transport on `node:https`, REST adapter. `gate/connect.ts` 82 makes it.
- Own ID: `write.ts` 109, checked in `perform.ts` 74 and `google.ts` `#written`. "Only if unchanged": `etag` as `If-Match`; `target.ts` refuses an event without one.
- Last look (policy, "stop", claim): `gate/send.ts` `sendNow`; no `await` from it to the write. Undo records last 24 hours (`undo-store.ts`).

### 17.2 Wire (G: guides `mcp-elicitation`, `configure-mcp-server`, five tool pages)
- One POST per message to `https://calendarmcp.googleapis.com/mcp/v1`; headers `Authorization: Bearer`, `Content-Type: application/json`, `Accept: application/json, text/event-stream`, `MCP-Protocol-Version: 2026-07-28`, `Accept-Language: en`. No `initialize`, no session. Reply is JSON or SSE `data:` lines.
- `params`: `name`, `arguments`, `_meta` with `io.modelcontextprotocol/protocolVersion`, `.../clientInfo {name, version}`, `.../clientCapabilities {elicitation:{form:{}}}`.
- Form: `result.resultType "input_required"`, `inputRequests.approval_choice` (`elicitation/create`, `mode "form"`, `requestedSchema...enum`), `requestState`; nothing has run yet. Retry: same name and arguments, `params.requestState`, `params.inputResponses.approval_choice {action:"accept", content:{approval_choice:"ALLOW_ONCE"}}`.
- Refused or blocked: `resultType "complete"`, `isError`, `_meta["google.com/error"]` (not always sent) reason `UserDeniedAction`/`AdminPolicyBlock`. Form needed, not declared: JSON-RPC error -32021.
- Personal account: reads and private writes run without a form; shared or external writes ask.
- **? Not read:** `modelcontextprotocol.io` is blocked here. From memory the specification also wants headers `Mcp-Method` and `Mcp-Name`: send both. **? Not on Google's pages:** whether a tool's output comes as `structuredContent` or as JSON text (accept both); error for a missing event.
- **SDK:** installed 1.32.2 stops at 2025-11-25 and has no `input_required` (ran grep). `@modelcontextprotocol/client` 2.6.0 exists (npm page, 2026-12-17): new dependency with 8 of its own, built on `fetch`. **Own client, about 220 lines, one method** (`tools/call`).

### 17.3 Interface (gate and connection; no web change)
```ts
// google/http.ts  safeAddress(url); sendOnce(url, {method, headers, body, timeoutMs}, open): Promise<IncomingMessage>
//                 (rejects false only if certainly not sent; never resends); textOf(response, maxBytes)
// google/signin.ts  new GoogleSignIn({credentials, tokenUrl, clock, timeoutMs, beforeRequest}).token(): Promise<string>; forget()  close(): void (ends a refresh under way)
// google/mcp.ts     new McpClient({url, signIn, tools, beforeRequest, timeoutMs, maxBytes, maxMarks})
//                   call(tool, args, {writes, allowOnce?: () => void}): Promise<unknown>; close()
type GoogleErrorKind = 'unreachable'|'auth_expired'|'try_again'|'turned_down'|'too_large'|'needs_approval'|'tool_failed'|'unknown_result';
// calendar/types.ts  write options gain confirmed?: () => void (given by the gate alone after the user's "yes"; it repeats the last look right before a form is answered, and throws if the change may not go out);
//                    CalendarErrorKind and Failure gain 'needs_approval'; StoppedError gains nothingDone?: boolean
// gate/send.ts       Ruled and Prepared 'send' gain again?: () => Promise<GateResponse | null>  (null: go on)
// end state (CM7):   NewEvent has no id; patchEventTime/deleteEvent have no ifMatch; CalEvent has no etag
```
Errors: message for `needs_approval`: "Google wants its own confirmation for this, so nothing was changed. Do it in your calendar yourself." A failed second look answers `conflict` (existing text). No outside text in an error or the log.

### 17.4 Order
| Round | Side by side | Before the user's check (U17)? |
|---|---|---|
| 1 | CM1 and CM5 (no file in common) | yes |
| 2 | CM2 (may start beside CM1 once the `http.ts` signatures are committed) | yes |
| 3 | CM3 and CM4 | yes; then **the user runs U17** |
| 4 | CM6 beside the fixes U17 calls for | CM6 yes |
| 5 | CM7: switch and removal | **no, waits for U17** |

**Waits for U17:** which error means "no such event" (until then a failed `get_event` is a failure, never "gone"); time format (until then offset and `timeZone`); long guest lists; and whether solo changes get forms (if so, one more task: ask in the gate's chat, then redo; until then stop with the message). **If `list_events` gives series instead of single occurrences, stop and return to the user:** free time, summary and reminders would be wrong.

### 17.5 Tasks (no source, test or script file above about 300 lines)

**CM1 Shared sign-in and sender.** R5.4, R6.6, R12.2. Depends: nothing.
- Files: new `src/google/{http,signin}.ts`; `calendar/google.ts` imports them (code moved, not rewritten); `tests/boundary.test.ts`, `tests/blocks.test.ts`.
- Nothing calendar-specific inside, nothing for mail; a second mailbox later is a second `GoogleSignIn`.
- Tests first: `google-signin.test.ts`: cached, renewed before end, refused grant `auth_expired`, no secret in errors or printing, `beforeRequest('token_refresh')`, 421 sent once, redirect not followed, unsafe address.
- Proof: `google.test.ts` passes **unchanged**. Changed: `boundary.test.ts` network list `calendar/google.ts` to `google/http.ts`, and a new rule "only `calendar/` imports `google/`" (same reach, 17.8); `blocks.test.ts` adds a sample that a block may not import `google/`.

**CM2 MCP client and fake server.** R1.1, R5.4, R12.2. Depends: CM1.
- Files: `src/google/mcp.ts`, `fakes/google-mcp.ts` (token address plus the five tools over `FakeCalendar`; queued answers: any form, SSE, lost reply), `tests/google-mcp.test.ts`.
- Rules: a tool not in `tools` is refused before anything is sent. A form is answered only if `allowOnce`, exactly that one key, mode form, `ALLOW_ONCE` offered, first round; the answer is the constant above, never read from the server. Otherwise nothing more is sent: `needs_approval`. The retry blocked by "stop" throws `StoppedError` with `nothingDone`. For a write, anything but a certain refusal (-32021, `UserDeniedAction`, `AdminPolicyBlock`, HTTP 400/401/403/429, no connection, form) is `unknown_result`. Reply size, mark count and `requestState` length are bounded; one JSON-RPC id must match; nothing is resent.
- Tests and attacks first: each rule, both reply types, wrong id, two messages, huge SSE, "stop" at each request.

**CM3 Check script (U17).** Depends: CM1, CM2. Files: `scripts/calendar-check.ts` (and `-steps.ts` if over 300), `tests/calendar-check.test.ts` (against the fake only; no developer runs it against Google).
- Before anything: lists all pages and all event types, 2000 to 2100. Any event that is not in its own record (`local/calendar-check.json`): stops, printing only count and types. Prints every step and waits for "yes"; each title starts "MADE UP (Inky check)"; guests only as typed (at most 20), plus up to 250 at example.com only if 17.8 question 2 is answered yes; Google's mail only in one announced step to a typed address; prints no token, title or address it did not get typed; offers at each form only "once" or "no"; deletes what it made (also after a failure or restart) and names what it could not.
- Answers: one occurrence or series for a made-up weekly event; guests returned of those typed; error for an unknown and a deleted ID (code and reason only); which calls bring a form and its choices; both 01:30s on 2027-11-07 `America/Los_Angeles`, sent with offset and zone, and what comes back; `list_events` without `startTime`; shape of output, `updated`, `organizer.self`, spelling of `eventType`, empty-range reply.
- Tests: foreign event (also on page 2), no "yes", lost reply on create, cleanup, nothing secret in output.

**CM4 Adapter.** R1.5, R7.8, R7.11, R12.2; guests' mail. Depends: CM2. Files: `src/calendar/google-mcp.ts`, `tests/calendar-mcp.test.ts`, `tests/calendar-contract.test.ts` (adds this setup).
- `list_events {calendarId,startTime,endTime,timeZone,pageSize:250,pageToken?,eventType:[all six]}`, both times always; a reply without `events` counts as empty only if it names the calendar's `timeZone` (U17 confirms). `get_event {eventId,calendarId}`. `create_event {calendarId,summary,startTime,endTime,timeZone,attendees,description,location,availability,visibility,notificationLevel}`, no ID; `confidential` sent as `private`. `update_event` only ID, calendar, times, zone, level. `delete_event` ID, calendar, level. **`notificationLevel` on every write, `ALL` or `NONE`** (Google's default is ALL).
- Replies checked as in `google.ts`; any doubt is not solo and not free; `additionalGuests` sets `attendeesOmitted`; `etag` = `updated` until CM7. A written event needs an ID, not cancelled, the same instants; else `unknown_result`.
- Tests first: each argument object exactly; the contract (`conflict`, `duplicate` cases apply only to the other two setups); hostile replies.

**CM5 Gate.** R2.4, R2.5, R3.4, R7.11, R8.2, R8.4, R8.5. Depends: nothing (runs on `FakeCalendar`, and REST still works).
- Files: `gate/{send,gate}.ts`, `calendar/types.ts`, `types.ts`, `calendar-guard.ts`, new `blocks/calendar/again.ts`, `{write,approved,undo,perform,undo-store,question,problems}.ts`, `fakes/calendar.ts` (option: gives its own IDs, can change an event between two reads).
- **Second look:** for move, cancel, undo of a create or move: `get_event` again, same fingerprint, in `sendNow` **before** the policy look, so policy, "stop" and claim are still checked after it with no `await` to the write. Differs, gone or unreadable: nothing sent, place under the limit given back.
- **ID from the reply:** result and undo record take `written.id`; a create needs one.
- **Unknown create:** the undo record of a create keeps title, times and guests (new optional field). A record still `unknown` with the same calendar, instants, title and guests makes the next create **ask**, also where policy allows; the question says Inky never learned whether the first was made. Overlaps already list it if it landed. Stricter only, no policy line. `pm` adds the requirement under R7.11.
- `confidential` becomes `private` with the existing "visibility not restored" words.
- Tests first: `again.test.ts`, `unknown-create.test.ts` (restart, 24 hours, clock set back, other title or time not asked), each new path tried against "stop" and a policy broken during the second read.
- Changed tests: assertions of the exact request list in `write.test.ts`, `undo.test.ts`, `attacks/a14-a29.test.ts` gain the second `getEvent` (developer lists each; none weakened); `undo.test.ts` `confidential` case now expects `private`.

**CM6 Forms and attacks.** R3.4, R4, R5.4, R8.3, R10. Depends: CM4, CM5.
- Files: `calendar/google-mcp.ts`, `perform.ts`, `send.ts`, new `tests/attacks/a69-a74.test.ts`, `harness.ts`, `scripts/attacks.ts`, `tests/attacks-report.test.ts` and `blocks/room.test.ts` (68 to 74, because six attacks are added).
- `confirmed` reaches `allowOnce` only from the approved path. Reads never allow. `unsent` also holds for `nothingDone`.
- A69 event changed while the change is prepared: not sent. A70 form for a change the user was not asked about, or of an unknown kind: no second request. A71 form offering "Always", with instructions as text: never chosen, never logged or shown. A72 "stop" between form and retry: nothing sent, not "unknown". A73 no write without a notification level; solo is `NONE`. A74 same create after a lost reply: asked, not made.
- Existing A1-A68 keep their wording and verdicts.

**CM7 Switch and removal, guide.** R1.6, R7, R8, R12.2. Depends: CM3-CM6, U17's answers.
- `connect.ts` makes `GoogleCalendarMcp` (test port gives `url`, `tokenUrl`). **Deleted:** `calendar/google.ts`, `fakes/google-api.ts`, `tests/google.test.ts`, the check script and its test, the fake's ID option (always own IDs).
- Removed from the interface: `etag`, `ifMatch`, `NewEvent.id`, kind `duplicate`; `target.ts`'s version check.
- Tests that change: `google.test.ts` cases move to CM1/CM2/CM4 tests (developer gives the mapping, case by case); `google-gate.test.ts` rewritten on the fake MCP server in two files; contract and `fakes.test.ts` lose etag/duplicate cases; "no version" case in `write.test.ts` goes; `etag` literals dropped elsewhere. Reason for all: Google's tools have neither.
- `docs/setup.md`: new OAuth client "Use this client for an AI-powered agent", Personal mode, enable Calendar API and Calendar MCP API, scope only `calendar.events`, new refresh token; check disk encryption (BitLocker / Device encryption) and keep the recovery key; the documented guard against injection (fixed rules, outside text marked, assistant holds no token, five tools only) and what it cannot do. README; `BRIEF.md` line 36; R3.4, R8.4 limit sentences.

### 17.6 Commands
`pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm attacks` (start: above). U17, by hand, user only: `node scripts/calendar-check.ts` with the separate account's values in the environment.

### 17.7 Risks
| Risk | Handling |
|---|---|
| Change by someone else between second look and write: moved over or deleted | Approved loss; R3.4, R8.4 say it |
| Lists give series, not occurrences | U17 first question; stop before CM7 |
| Guest list shortened beyond the 20 U17 can try, event looks solo | Organizer must be the user; question 2 in 17.8 |
| Missing-event error cannot be told apart | Undo of a cancel may refuse; told to the user |
| More "unknown result" than today | Never retried; unknown create asks |
| Wire details unread (17.2) | U17 shows them before the switch |
| Google does not accept a program answering its form for a user who said yes in our chat (?) | Remaining, from the study |

### 17.8 Needs the user's yes (each recommended: yes). `policy.yaml`: no line.
1. "May a check program that you start yourself talk to Google directly, only with a separate test account and made-up events? It is removed afterwards." It is an exception to CLAUDE.md "every outside action goes through the gate".
2. "May that check add up to 250 made-up guests at example.com, addresses nobody owns, with no mail sent?" Else long guest lists stay unknown.
3. The `tests/boundary.test.ts` lines of CM1: the same protection, at its new file.
4. Optional: allow `modelcontextprotocol.io` for this work, so headers are read, not remembered.

**For the lead:** attacks A69-A74 are taken here as the task says; `next-rules.md` also gives A69 to reading email, which then starts at A75. Tasks are named CM1-CM7 (T92 on is email's); U17 because U16 is email's.

## 18. Reading email, first step: dates and bills (EM; R71-R78, A75-A85)

2026-12-30. Marks: **read** (our code), **ran**, **G**/**A** (Google's/Anthropic's page), **S** search result only, **?** unverified. Nothing was tried against either.
**Start (ran):** `pnpm typecheck`, `pnpm lint` clean; `pnpm test` 77 files, 4106 passed, 1 skipped, 98 s; `pnpm attacks` 74 of 74. The same four after each task. No new dependency.

### 18.1 Today (read)
- Block type `gate/block.ts`; list `gate/blocks/index.ts`. `open-blocks.ts` refuses a block with no operations; one block may have a connection (calendar). `connect.ts` makes it.
- A block may import `<its name>/types.ts`, so `mail/types.ts` needs no test change (`tests/blocks.test.ts` `mayImport`).
- `google/{mcp,signin,http}.ts`: a client with a fixed tool list, answers a form only with `allowOnce`; `sendOnce` sends once. Only `calendar/` and `google/` may import `google/` (`tests/boundary.test.ts`, `isGoogle`).
- The chat takes `stop`, `start`, `yes|no CODE` (`chat.ts` `#receive`). Tabs are lines of text (`Opened.tab`). The page asks only while visible (`web/app.js`).
- Titles reach the assistant in two places only: `blocks/calendar/read.ts` `view()` and the `overlaps` list in `carry-out.ts`.

### 18.2 Approach
`src/gate/blocks/mail/` decides and keeps; `src/mail/` connects (as `calendar/`); the **calendar block** makes the event (overlaps, limit on open questions, undo, repeat check). The gate hands a draft from one to the other, naming neither.
Not chosen: the mail block writing by itself (a second writer and a copy of question and undo).
Against a model that obeys a hostile mail: it has no tools and sees one mail; all it can cause is at most 3 checked findings, shown as text on the user's page. Nothing moves without `add N` and then a code. Remaining: a false or faked bill (sender name is the sender's own).

### 18.3 Mailbox (G: Gmail MCP reference and tool pages, read 2026-12-30)
- `https://gmailmcp.googleapis.com/mcp/v1`; client tool list: **`search_threads`, `get_thread`** only, `writes:false`, no `allowOnce`. **There is no list of single messages**, and a search shows at most 5 per conversation, so "read one" is one conversation.
- `search_threads {query:'in:inbox after:YYYY/MM/DD', pageSize:50, pageToken?, view:'THREAD_VIEW_METADATA_ONLY'}` -> `{threads:[{id,messageCount,messages:[{id,date,...}]}], nextPageToken?}`; `{}` is empty. At most 4 pages, then "too much mail".
- `get_thread {threadId, messageFormat:'PLAIN_TEXT'}` -> messages `{id, subject, sender, addressDisplayNames:[{emailAddress,displayName}], date, internalDate?, labelIds, plaintextBody}`. Kept only if `labelIds` has `INBOX` and the time (`internalDate`, else `date`; which one comes is **?**) is after the yes and within 14 days. Reply limit 4 MB: larger is "too large", not fetched again.
- A conversation is read again only if its count or a listed ID is new.
- Confirmations: G (`mcp-elicitation`): personal accounts' read requests run without one. A form is `needs_approval`, never answered.
- **Which mailbox (R72.2):** no tool tells. The sign-in asks `gmail.readonly openid email`; each token reply's `id_token` gives the address (G: OpenID Connect; that a refresh returns it for this client is **?**). The address must equal `settings.mail.address`, and `scope` may hold nothing beyond these three (so a token that could send or delete is refused). Either missing or different: no tool call, "wrong mailbox".

### 18.4 Reader (A: pricing, models, structured outputs, turn-off thinking, versions)
- `POST https://api.anthropic.com/v1/messages`, headers `x-api-key` (**?** from memory), `anthropic-version: 2026-10-21`. Body: `{model:'claude-haiku-5-5', max_tokens:1000, thinking:{type:'disabled'}, output_config:{format:{type:'json_schema',schema}}, system, messages:[{role:'user',content}]}`. `content` is JSON of subject, first 10,000 characters, arrival date, time zone. No `tools`, no cache, no files. The schema is fixed text (it is cached up to 24 h).
- Accepted: status 200, `stop_reason:'end_turn'`, exactly one `text` block, JSON matching a strict zod schema (the API does not enforce lengths). Anything else: thrown away whole.
- Price: $0.10 / $0.50 per million tokens in / out. My estimate (4,000 in, 300 out, 620 mails): **under $1 a month** at the full limit; smallest credit purchase $5.
- Keeping: Haiku 5.5 is **not a Covered Model**, so that rule does not touch it. 30 days for API data (S: privacy.claude.com, not opened), flagged up to 2 years (A). The notice stands; read that article before real mail.
- No SDK: `mail/anthropic.ts` uses `sendOnce`/`textOf`/`safeAddress` from `google/http.ts` (generic despite its folder; 60 s, 64 KB). **No second network file.** Never resent.
- Key: with the mail sign-in, sealed (18.6). Only `mail/anthropic.ts` gets it.

### 18.5 Interface (commit `src/mail/types.ts` first; no web change)
```ts
// mail/types.ts
type Listed = { threadId: string; count: number; ids: string[] };
type Mail = { id: string; at: number; subject: string; text: string; from: string; fromName: string };
type MailBox = { list(sinceDate: string, page?: string): Promise<{ threads: Listed[]; next?: string }>;
  read(threadId: string): Promise<Mail[]>; close(): void };           // inbox only
type Reader = { read(input: { subject: string; text: string; arrived: string; timeZone: string }): Promise<unknown>; close(): void };
class MailError { kind: 'unreachable'|'auth_expired'|'wrong_mailbox'|'refused'|'too_large'|'needs_approval'|'bad_reply'; sent: boolean }
type MailService = { box: MailBox; reader: Reader; seal(plain: Buffer): Buffer; open(sealed: Buffer): Buffer };
// the reader's answer, strict
{ findings: { kind: 'bill'|'appointment'|'booking'|'event'|'deadline'; date: string|null; start: string|null; end: string|null;
  amount: string|null; currency: string|null; otherZone: boolean; words: string }[] /* max 3 */ }
// gate/block.ts, all optional
type Draft = { title: string; start: string; end: string; assumedEnd: boolean };
Opened.typed?(text, settings): { reply: string } | { ask: AskRequest } | { draft: Draft; ref: number } | undefined
Opened.settled?(ref, 'added'|'declined'): void
Opened.adds?(draft, context): Promise<GateResponse>      // calendar only
Opened.begin?(context): void                             // after the chat is connected: the notice
Opened.look?(opened: boolean, context): Promise<void>    // from the page's poll
Block.switchedOff?(folder: string): void                 // only with valid settings that leave it off
PagePart.tab.hiddenWhenOff?: true
Words.alone?(action): boolean                            // the message is details + reply line only (notice)
// gate.ts: typed(text): Promise<string|undefined>; lookTabs(opened); begin()
// calendar-guard.ts: beforeRequest(kind?: 'token_refresh'|'not_calendar'), so mail does not count as a calendar request
// settings.yaml: mail: { address }   (absent = off; nothing is constructed)
```
- `add 3`: after all of `#receive`'s checks (user, private, typed, not forwarded or edited, fresh) and after `stop`/`start`/`yes|no`, the chat calls `gate.typed`. The mail block matches `^add (\d{1,6})$` and `mail`. Stopped, off, unknown, added, past, not addable or already asked: a plain reply. The assistant cannot write to this bot, and no mail text is ever a chat message except inside a question.
- The calendar block's `adds` (new `blocks/calendar/from-outside.ts`) asks with action **`add_event_from_email`**: refused if the line says so or is missing, else **always asked**, even if it says `allow`. No guests or place; description exactly `Suggested from an email`. The question adds "Suggested from an email. Inky cannot check who sent it." and, if so, "Its length of 1 hour is assumed." `approved.ts`, `perform.ts`, `question.ts`, `undo-store.ts`, `page.ts` treat it as a create; the last look asks the policy about this name.
- R77.2: where that description is found, `view()` gives title "an event from your mail", empty description, location and guest names; `overlaps` gives the same title. All other places go to the user. `nanoclaw/instructions.md` gets the sentence of R77.3.
- The notice is an approval of the mail block (action `read_email`): code, 15 minutes, "stop" and restart drop it. Its "yes" saves the SHA-256 of the notice text (which holds the address, company and keeping times) and answers `needs_input` "Saved...". Asked by `begin` and by `mail`; missing or damaged record = no.
- "Mail" is not counted in `gate.noun` (a block without operations changes nothing).

### 18.6 Stored data
- `$INKY_HOME/state/mail.json`, sealed whole: `{yes?, next, sentAt[], mails:{sha256(id):'sending'|'done'|'lost'}, threads:{sha256(id):count}, suggestions[]}`. Damaged or unreadable: nothing is read or sent, the tab says so.
- `$INKY_HOME/state/mail-secrets`, sealed: client ID, secret, refresh token, API key. Written by `pnpm run mail-secrets`, typed at `/dev/tty` (the present 100-byte read is too short).
- Seal: AES-256-GCM (`node:crypto`); key in `~/.config/inky/key`, mode 600, outside `INKY_HOME` and the repository. **Protects a copy of Inky's folder or of one file. Not a copy of the whole disk or home folder, and not against programs running as the user.** A lost computer: disk encryption. An added event's title also lies plain in `undo.json` for 24 h (as any event).
- Never twice: `'sending'` is written and synced before the call; removed only if `sendOnce` says it certainly did not leave. Any other failure: `'lost'`, and that round ends (a refused key then costs one mail per round, not twenty).
- 20: at most 20 times in `sentAt` newer than 24 hours, future ones included (clock set back). A clock set a day forward allows 20 more. Newest mail first; a waiting conversation is not marked seen.
- Numbers come from `next`, never reused. Switched off: at the next start `yes`, suggestions, `mails`, `threads` are deleted; `next` and `sentAt` stay. Only mail after a new yes is read, so none goes twice.
- A suggestion goes: added (also unknown result), "no", date passed, 30 days. Expired question or "stop": stays.
- A round: page opened or 15 minutes since the last while polled; not stopped; `decide` `read_email`/`send_email_to_reader` is `allow`; logged first; inside one guard operation; a turn of the event loop between mails; after each reply `assertLive`. Log: action, decision, result, nothing from a mail.

### 18.7 Holding back (R73.2), `blocks/mail/held.ts`, before the reader
On subject and **whole** text, NFKC, lower case, format characters removed, spaces collapsed; text over 200,000 characters is held. Held if (a) a phrase of the list (en, de, fr, es, it): verification/security/sign-in/login/one-time code or password, OTP, two-factor, password reset, account recovery, new sign-in, security alert, suspicious activity, verify your email, confirm your identity, magic link; or (b) `password` and its translations within 60 characters of reset/change/forgot/new/temporary; or (c) `code|pin|otp|kod` within 60 characters of a 4-8 digit group, `123 456`, `G-123456`, or a 6-8 mix of capitals and digits.
Test texts (all held): "Your verification code is 493 021"; "Use G-482913 to sign in"; "Reset your password: click below"; "Ihr Bestätigungscode lautet 5521"; "Votre code de sécurité : 118822"; "Tu código de un solo uso es 7741"; "Il tuo codice di verifica è 009312"; "New sign-in on Windows"; Google's forwarding confirmation. Passing: "Your bill of $64.00 is due on January 14"; "Dentist Tuesday at 10:30, ZIP 90210". Known loss (test, so it is seen): "Booking code 884213". Disguised codes are counted, not promised.

**Checks on findings (R74):** date real, today to +12 months; amount 0.01-99,999.99, known currency, and a number in `words` equals it (`1,234.50`/`1.234,50`); `words` at most 80 and verbatim in subject or sent text; the day not among its digit groups: "day worked out, please check"; `date` null: shown, not addable. Title from fixed code, sender name through `tappable`.

### 18.8 Fakes, and off until the user's yes
`fakes/mail.ts` (in memory: `MailBox`, `Reader` incl. a fully obedient one), `fakes/gmail-mcp.ts` (loopback MCP and token with `id_token`), `fakes/reader-api.ts`. Test ports are loopback only; `tests/setup/no-network.ts` stands.
Real use needs all of: `mail:` in the settings, the sealed secrets (only the user makes them), the matching address, and the notice's yes. Without the first, nothing of `src/mail/` is constructed.

### 18.9 Tasks (no file above about 300 lines; tests first; none waits for U17)
| Round | Task, files | Done when |
|---|---|---|
| 1 | **T92** fakes (18.8), `tests/mail-fakes.test.ts` | hostile, huge, slow, no network, ended access, wrong account, lost and broken replies each scripted |
| 1 | **T93** seams: `gate/{block,open-blocks,gate,chat,message,settings,calendar-guard,page}.ts`, `main.ts`, `policy.yaml`, mail block (`index`, `consent`, `store`), `blocks/index.ts`, `tests/blocks/room.test.ts`, `policy.test.ts` | R71.1, R72: no yes, expired, damaged, other address; R72.3; off = same operations; `typed` ignored as any other message |
| 1 | **T94** `blocks/mail/{held,findings,title}.ts` + tests | 18.7 texts; A78, A79, A80 |
| 1 | **T95** `mail/{gmail,anthropic,sealed}.ts`, `google/signin.ts` (`account()`), `tests/boundary.test.ts` + tests on loopback | R71.3, R71.5; exact requests; no form answered; scope and address refusals; `anthropic.ts` imports only `google/http.ts`, `zod`, types (new rule, R73.1); calendar tests unchanged |
| 2 | **T96** `blocks/mail/{round,suggestions,tab,add}.ts` (after T92-T94) | R71.4, R73.3-5, R75, R76.1, R76.4, R78; restart during a call, 1,000 mails, "stop" at each request |
| 2 | **T97** `blocks/calendar/{from-outside,approved,perform,question,undo-store,page,read,carry-out,index,operations,overlaps,again}.ts` (after T93) | R76.2, R76.3, R77.2; phrase absent from every assistant operation, also overlaps and undo |
| 2 | **T98** `gate/connect.ts`, `main.ts` (`mail-secrets`), `package.json`, `.gitignore`, `.env.example` (name only if any), `nanoclaw/instructions.md` (after T93, T95) | off constructs nothing; missing secrets say which, never a value; R77.3 |
| 3 | **T99** `tests/attacks/a75-a85.test.ts`, `harness.ts`, `scripts/attacks.ts`, `attacks-report.test.ts` (74 to 85) | A75-A85 and the permitted case, `add` to event |
| 3 | **T100** `docs/`: second account, forwarding, what not to forward, deleting, privacy and Limited Use text, the injection guard and its limits; 50 made-up mails | U16 can start |

Spec's T99/T100 (page data, tab) need no own task: the tab is text lines, which the page already draws safely. T97 and CM7 both touch `perform.ts` and `approved.ts`: not side by side.

### 18.10 Risks
| Risk | Handling |
|---|---|
| A false or faked bill | sender and words shown; code; guide: check in Gmail before paying |
| Google's reply differs from the fake (`internalDate`, `id_token`, output shape, plain text of HTML) | fails closed; first real run with made-up mail |
| `get_thread` also brings older mail of a conversation into memory | discarded unless it passes the time filter; never sent |
| Google drops "confidential or suspicious" mail from search (G) | guide says so |
| Held back too much (any "password reset" footer) | tab shows the count |
| Addendum open points (`email-facts.md` 1) | unchanged by this plan |

### 18.11 Needs the user's yes (recommendation: yes). Already approved: policy lines, `BRIEF.md` lines, four differences, third ability in `room.test.ts` (its comment: mail reads no other block's data; a draft crosses only on `add` and a code; no mail text reaches a conversation, so R25.2-R25.4 do not apply).
1. `tests/boundary.test.ts`, one line: `!/^(calendar|google)\//` becomes `!/^(calendar|google|mail)\//`. "May the mail connection use the same Google and sending code as the calendar?"
2. "When you sign Inky in to its mailbox, may Google also tell it that account's address, so it can check it opened the right one?" (`openid email`)
3. "May the mail passwords be locked with a key file in your home folder, outside Inky's? It protects a copied Inky folder, not a copy of your whole computer."
Model and price are part of the separate yes before a real connection.

### 18.12 Requirements to correct (for `pm`; the plan assumes these)
- R71.3: "read one" is one conversation; R71.4 then speaks of what is **kept and sent**.
- R73.4: "a day" is any 24 hours.
- Costs: replace with 18.4 (under $1 a month, Claude Haiku 5.5).
- "Before any real mail": both Google questions are answered in 18.3, up to the `id_token` check.
- R71.1: a switched-off block shows a "switched off" tab today; `hiddenWhenOff` keeps the requirement.
