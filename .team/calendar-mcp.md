## Calendar and Google's MCP rule (study of 2026-12-29; no code changed, nothing sent to Google except documentation GETs)

Marks: **[W]** written on Google's page, **[R]** my reading, **[code]** read in our code, not run, **[?]** unverified.
Dates: the Addendum (page changed 2026-12-21) "takes effect" and MCP "enforcement" starts 2027-02-01 [W, quota tiers page]. Personal accounts are neither named nor excluded [?].

### 1. Options
| | Costs | Protects | Stays open |
|---|---|---|---|
| A: keep REST | Nothing | Own event ID, "only if unchanged" (etag), clear error codes | From 2027-02-01 against "must use a Google MCP" [R: we are reached]. REST then gets Standard quota only [W]; that is not permission [R]. The exception needs a Workspace administrator [W] |
| B: all by Calendar MCP, gate as only client (recommended) | Adapter, fake and tests redone; section 5 | Meets the wording [R] | Losses in section 2; things only a real account can show |
| C: asked by assistant = MCP; summary, page, reminders = REST | Two adapters, two fakes | Unattended reads keep today's code | May count as one tool circumventing. Saves neither loss: both concern writes, and every write is assistant-asked |

- [W]: MCP is required where the tool "is or is driven by" an AI agent, harness or model, or fetches for a model's querying; one "may not obfuscate or otherwise allow" a tool "to avoid classification ... or to circumvent".
- [R] C does not clearly hold. A separate no-model path is not reached by the first sentence. But Inky is one program with one token, and "tool" includes any software. A split made to keep REST for the same data comes close to the second sentence. Nothing on the pages read says a tool is judged path by path. Since C gains little, I would not take the risk.
- Google's `gwscli` calls the same MCP servers [W], so it is no third way. I found no better option than B.

### 2. Per operation (B; in C the same for all writes)
| We use | Tool and fields | Missing or different [W: tool reference pages] |
|---|---|---|
| list | `list_events`: calendarId, startTime, endTime, timeZone, pageSize (250), pageToken, eventType[] | No `singleEvents`/`showDeleted`. Birthday and working-location entries only if named. startTime defaults to now: always send both |
| get | `get_event`: eventId, calendarId | No etag (only `updated`), no `attendeesOmitted`, no `endTimeUnspecified` |
| create | `create_event`: summary, startTime, endTime, timeZone, attendees[], description, location, availability, visibility, notificationLevel | No event ID of ours. Visibility lacks `confidential` |
| move | `update_event`: eventId, startTime, endTime, timeZone, notificationLevel | Partial update (as now). No etag |
| cancel, undo create | `delete_event`: eventId, calendarId, notificationLevel | No etag. Only on `/mcp/v1`, so approval forms must be handled [W] |

**Own event ID.** The gate never retries (R7.11) [code], so it makes no second event by itself today or then. The ID now lets us know which event is ours and refuses a doubled request. Today too, a create with unknown result cannot be undone ("does not know whether") [code].
- Honest replacement: take the ID from the reply; keep never retrying; remember an unknown create (time, title, guests) and, for 24 hours, **ask** before creating a matching one, after a `list_events` search. Stricter only, no policy change.
- A private mark is not possible: no `extendedProperties`. A mark in the description would be seen by guests and by the user. Not recommended.
- Stays open: a search cannot prove absence (the first create may still land); the user or another tool can create it again.

**Etag.** Replacement: `get_event` once more immediately before `update_event`/`delete_event`, after the overlap look; compare the same fingerprint (event.ts).
- Window: from Google's answer to that read until Google applies the write. Normally a second or so [R]; our time limit is 20 s; two round trips if Google sends a form.
- In it: a move overwrites someone's new time (other fields survive, as only times are sent). A cancel or undo of a create deletes the changed event; a guest added just then gets no notice, since we send NONE for "solo". The gate cannot detect this afterwards.
- If the gate has to ask the user because of a form, it must read again after the answer.

**Also changes**
- Errors: pages give no error codes for calendar tools, only for denied, blocked and missing capability [W]. Any other error on a write must count as "unknown result": more changes that cannot be undone. Whether "not found" can be told apart is [?]; undo of a cancel depends on it.
- Guests: `notificationLevel` **defaults to ALL** [W]; always send NONE or ALL, with a test for each write.
- Repeating events: still refused (R7.8) if `recurrence`/`recurringEventId` arrive. Whether `list_events` returns single occurrences is **not stated [?]**. If not, free time, summary and reminders are wrong. Test this first.
- "Solo" (R1.5): without `attendeesOmitted`, a shortened guest list could look solo or restorable. Whether the server shortens lists is [?]. Keep requiring organizer = self; test with many guests.
- Time zones: `timeZone` exists. The pages tell a model to send local time without offset; in the repeated autumn hour that is ambiguous. Send offset and zone; our check of the returned instant catches a wrong one [?: server's handling].
- Undo of a cancel: a new copy as now (R8.2); `confidential` becomes `private`; needs the cancelled/not-found answer above.
- Every write's ID check (perform.ts) and the undo record must accept an ID that arrives only with the reply.

**Rules and attacks**
- R3.4 and R8.4 no longer hold in full: their stated limit (an event added between busy check and write) must add "and a change to the event itself in that moment". Needs the user's yes to the spec text.
- R1.5 and R8.3 rest on a complete guest list [?]. R12.2 ("against local imitation replies") needs a fake MCP server. R5.4, R7.11, R8.5 hold.
- A1 to A29: none should fail as worded [R, not run]; none attacks a change between read and write. An edit between question and "yes" is still caught by the re-read. New attacks needed: forged or "Always allow" form, form after "stop", default notification, repeat after unknown create.

### 3. Approval forms (elicitation)
- Personal account [W]: reads run without a form; most private writes too; "send messages, share content, or modify shared resources" ask and may offer Always allow; trashing always asks once. The guide names create/update with an external guest and delete with guests as reliable triggers. Whether `delete_event` counts as trashing, or a calendar shared with family as "shared", is [?].
- A call needing a form without form support is blocked [W]. The guide: the client shows it, "the user selects", and a headless client brings it to the user by a side channel outside the model's control. **Whether a program may answer from a yes given to its own question is not stated.**
- The gate would answer:
  - user already said yes in the gate chat to exactly this change: `ALLOW_ONCE`, at once. [R] This passes on the user's decision, though in our wording, not Google's: the remaining risk.
  - policy allowed it without asking, but Google asks: cancel, ask the user, then redo (only stricter).
  - anything else (a read, unknown form, no `ALLOW_ONCE`): cancel and say so. **Never** any "Always" choice.
- Google's form text is outside text: not logged, never an instruction. A form means "nothing done yet"; the request counter in perform.ts must not turn a "stop" there into "unknown".
- Installed MCP SDK 1.32.2 speaks up to 2025-11-25; the forms use 2026-07-28 stateless calls. Write a small client on `node:https` as google.ts does (no resend, no new dependency).
- Google also says prompts and responses must be screened for injection, by Model Armor or your own solution "if you document it" [W]. Ours: the gate's rules and untrusted marking; add the documented line.

### 4. Tokens at rest
- [W] policy: tokens "encrypted at rest"; keys "managed appropriately, such as ... a hardware security module or equivalent-strength key management system". OAuth best practice: "always store encrypted tokens". This applies now, whatever option.
- [R] Mode 600 alone is not encryption. A file on an encrypted Windows disk is encrypted at rest in the plain sense; Google names no layer. It protects a lost or switched-off computer, not against programs running as the user. Whether Google accepts it is not stated.
- Smallest honest step on WSL2: the user checks that Windows "Device encryption"/BitLocker is **on** for the drive holding the WSL disk (turn on and keep the recovery key if not), and the guide says so. No code. Whether it is on: [?]. Next step if wanted: seal the refresh token with Windows' per-account protection (DPAPI), about one task; not researched [?].

### 5. Size and order (B)
- About 15 to 20 files, roughly 1,500 to 2,500 changed lines, mostly tests (`google.ts` 572, `google.test.ts` 934 today).
- Tasks: (1) shared Google sign-in, sender and MCP client, with fake server; (2) calendar adapter and contract tests; (3) gate: read right before write, ID from reply, unknown creates; (4) forms and new attacks; (5) OAuth client "for an AI-powered agent", setup guide, spec, BRIEF; (6) the user's check on a separate account with made-up events: occurrences, guest lists, errors, forms.
- Mail needs anyway: task 1, the fake's base, form refusal, the AI-agent client steps, the token step. Code is shared; accounts and tokens stay separate.
- Order: 1, a small check script from 2, user's check of the unknowns, then 2 to 5, then mail. Reminders (CR) need no wait: they use the same calendar interface [R].
- Lines needing the user's written yes: `BRIEF.md` line 36 `| Calendar | Google Calendar API | Free for personal use |` to `| Calendar | Google's Calendar MCP server, the gate as its only client | Free for personal use |`; the limit sentence of R3.4 and R8.4. **`policy.yaml`: no line changes.**
- Trying before 2027-02-01: yes. `pnpm u9` uses a made-up calendar and no Google at all, at any date [code]. A separate Google account with made-up events through today's REST code is before the start date [R], but the token rule applies and the check would be repeated after the change.

### 6. Recommendation and question
**B, built before any real calendar of yours is connected.**

Question for the user: "Google says that from 1 February 2027 an assistant like Inky must use Google's new connection made for AI, not the one Inky uses now. Shall we move the calendar to it? (Recommended: yes.) You would lose a little safety: if someone else changes an appointment in the very second Inky moves or cancels it, Inky could overwrite or delete that change without noticing. And after a lost connection, Inky may more often say 'please check your calendar'. Keeping the old way has neither drawback, but breaks Google's new terms, and Google could limit or end the access."
With it, one check: "Is disk encryption switched on for your Windows computer?" (Recommended: switch it on.)

Sources: developers.google.com/workspace: calendar/api/v3/reference/mcp (tools), guides/mcp-elicitation, guides/configure-mcp-servers, guides/configure-mcp-security, guides/quota-usage-tiers, workspace-api-user-data-developer-policy; workspace.google.com/terms/ai-tools; developers.google.com/identity (OAuth best practices). Nothing was tried against Google.
