## I6: private words leaving through the assistant's own chat messages (2026-12-29)

Marks: **read** (file), **search** (search result, page not opened), **assumed/unverified**. Nothing was run, installed or changed.

### Recommendation
Open as far as the code shows. Repair before real use, and before email reading: **patch NanoClaw so the assistant's messages can hold no working address**, inside the code `pnpm run confirm` checks. Weak extras: one instruction line and one guide line.
Question for the user: "Web addresses the assistant writes would arrive broken, with a space in them, so nothing opens them by itself or by a tap. That includes real meeting links, which stay usable in your calendar. All right?" Recommended: yes. No change to `policy.yaml` or `BRIEF.md`.

### 1. How a message reaches Telegram
- Model text in `<message>` blocks, and failure notices, become outgoing rows through `writeMessageOut` (read: `container/agent-runner/src/poll-loop.ts` 915, 1041-1076, 1492; `db/messages-out.ts`). The host posts them as `adapter.postMessage(chat, {markdown})` with no preview option (read: `src/channels/chat-sdk-bridge.ts` 1350-1381).
- Telegram adapter: added at setup from the `channels` branch (read at `5538605`: `src/channels/telegram.ts`), using `@chat-adapter/telegram` 4.41.1. It passes only the token and `mode: 'polling'`; markdown becomes MarkdownV2 (its own comment).
- **The library is not in the copy.** Whether it turns previews off, or can be told to, is **unverified**. Search found no such option in its docs; `chat-sdk.dev` and `core.telegram.org` are blocked here. No NanoClaw setting was found.
- Telegram previews are on unless a message sets `link_preview_options.is_disabled` (search: [Bot API](https://core.telegram.org/bots/api)). Agents on Telegram have leaked this way with no tap (search: [The Register](https://www.theregister.com/security/2026/02/10/ai-agents-can-spill-secrets-via-malicious-link-previews/4606257)). So treat previews as **on** (assumed for this adapter).
- Markdown also lets a link hide behind a label, `[see details](address)` (assumed from the conversion).

### 2. Other ways out, with our tool limit
| Way | State | Closed by (read unless marked) |
|---|---|---|
| Web search, fetch, shell, files, sub-agents | closed | `tools: []`, `strictMcpConfig`, `settingSources: []` (`limit-tools.patch`); SDK effect not run |
| Files, images, cards, reactions, edits, messages to others, new tools or agents | closed | `mcp__nanoclaw__*` disallowed; no file tool |
| Scheduled tasks, admin commands | closed | no scheduling tool; `--cli-scope disabled` (setup step 7) |
| Container network | open by default, but the model has no tool that uses it | tool limit; egress lockdown recommended. Lockdown does **not** stop previews: Telegram, not the container, would fetch |
| Another chat | only wired chats are destinations | NanoClaw destinations; setup says add none |
| Text to the AI model service | open by design | - |
| Guest invites and changes others see | asked first | gate. Solo events run without asking: others see them only if the calendar is shared (assumed) |
| Gate chat (questions, summary, reminders) | previews off; addresses in questions may still be tappable (assumed) | `src/chat/telegram.ts` 384; reminders refuse addresses (plan 15.7) |
| **Assistant chat text** | **open** | nothing |

### 3. Was it known?
No. Plan 8.1 names leaking calendar text only if the tool limit **fails**. Previews are handled only for Inky's own bot (R28.7, plan 535, 15.7). No requirement, attack or accepted limit in `spec.md` covers the assistant's chat. R16.1 and G15 (email) treat links, but not this.

### 4. How bad
- **High, though it needs the model to be fooled.** It can know: titles, descriptions, places and guests of events (up to 31 days per read, any dates, repeatable), the guest list with addresses, reminder texts, and the chat so far (read: `blocks/calendar/read.ts`, `operations.ts`, `index.ts`). No keys or tokens (setup step 8 checks this; not run). Later: mail.
- Who can plant text: anyone who can get an invitation onto the calendar, so probably anyone with the address (Google's auto-add setting, unverified). Descriptions work as well as titles.
- What must go wrong: the user asks something that makes the assistant read that event; the model follows it despite the `untrusted` mark and R13.10; previews are on. Then **no tap** is needed. With previews off, one tap is still enough.

### 5. Repairs, in the order asked
**a. Setting: none found.** NanoClaw has none seen; a BotFather or Telegram-app setting for bot previews is not known to me (unverified). Nothing to rely on.

**b. Patch (recommended).** In `db/messages-out.ts`, `writeMessageOut`: for every row whose `kind` is not `system`, rewrite `text` and `markdown`, in this order:
1. delete `\`; replace `&` with `＆` and `<` with `‹` (stops escapes and entities such as `&#46;` rebuilding an address);
2. `](` becomes `] (`, `]:` becomes `] :`, `//` becomes `/ /`, `@` becomes `@ `;
3. add a space after each `.` `。` `．` `｡` that has non-space on both sides, except between two digits; also break any `n.n.n.n`.
- Closes: previews and taps for web addresses, bare domains, hidden-label links and `tg://` links, on every model route above, whatever the adapter does.
- Leaves: the user retyping an address; what Telegram links beyond these rules (**unverified**: `/commands`, phone numbers, a scheme without `//`). Costs: "e.g." shows as "e. g.", file names are spaced.
- **Inky checks it:** the file is already in the fingerprint, so any change refuses requests. That alone would let a user confirm an update that dropped the patch. So `src/tool-limit/fingerprint.ts` (with `limitGone`) must also require the patch's call line in `db/messages-out.ts`: missing means `lost`. This makes the check stricter.
- Work: `nanoclaw/patches/limit-tools.patch`, `fingerprint.ts`, their tests (including one that tries each bypass above), `docs/setup.md` steps 7 (`git add`, `diff --stat`) and 8 (`docker exec ... grep` for the line; ask it to repeat `https://example.com`: no card, not tappable), and a new requirement and attack in `spec.md`.
- Not preferred: turning previews off in the adapter. Its send code is not in the copy, the adapter file comes from a moving branch outside the confirm check, and hidden-label links stay tappable. Worth adding as a second layer once the library has been read.

**c. Instruction line** ("Never write a web address, link or email address; say it is in the calendar"): weak. A fooled model ignores it. It only cuts broken-looking replies.

**d. Guide advice** ("Do not tap anything in the assistant's chat that looks like a link"): stops no preview. Until (b) exists, say in the guide that this path is open.

**Still to check:** read `@chat-adapter/telegram` 4.41.1 (preview behaviour, markdown conversion), and the user's live test in step 8, which alone shows what Telegram does.

### Added by the lead, 2026-12-29
The library was read after this was written: `@chat-adapter/telegram` 4.41.1 from registry.npmjs.org, downloaded for reading only, not installed or run. `dist/index.js` sends with `sendRichMessage` (1938, 2461) and `sendMessage` (3539) and names no preview option anywhere; its README names none either. So the assistant's messages leave previews to Telegram's default, which is "on" by search results; Telegram's own page could not be opened. What a rich message does with previews is unverified.
