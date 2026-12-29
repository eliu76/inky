## Reading email: facts that limit what can be offered (researched 2026-12-29)

**No official Google page could be opened** (developers.google.com and support.google.com do not resolve here; they must be allowed in the session's network settings). So every Google fact is **[S] = search result only**. **[read]** = read in our code or NanoClaw's (commit 622e16e; nothing run). **[unverified]** = memory or my inference.

Sources: SC [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes) · OA [OAuth](https://developers.google.com/identity/protocols/oauth2) · NV [when verification is not needed](https://support.google.com/cloud/answer/13464323) · SA [security assessment](https://support.google.com/cloud/answer/13465431) · ML [messages.list](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list) · MG [messages.get](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/get) · QU [quota](https://developers.google.com/workspace/gmail/api/reference/quota) · AP [app passwords](https://support.google.com/accounts/answer/185833) · FW [forwarding](https://support.google.com/mail/answer/10957) · AD [AI Tools Addendum](https://workspace.google.com/terms/ai-tools/)

### New, and to be checked first
- Google published a "Workspace AI Tools Addendum" (2026-11-24), in force **2027-02-01**: tools driven by an AI model must reach Workspace data through Google's MCP servers or its command-line tool, not the REST API; one report says data derived from it may be kept 30 days at most. **Whether it covers a personal @gmail.com account is unconfirmed**; it may also touch our calendar connection. [S] AD, [quota tiers](https://developers.google.com/workspace/guides/quota-usage-tiers), [report](https://www.androidauthority.com/google-ai-agent-rules-gmail-drive-mcp-30-day-limit-3747088/)

### 1. Permissions
- `gmail.readonly`: read all messages and settings. **Restricted.** [S] SC
- `gmail.metadata`: headers and labels, no bodies, no search text (`q`). Also **restricted**. [S] SC, ML
- `gmail.modify` (changes mail) and `https://mail.google.com/` (everything, also permanent delete; the one IMAP sign-in uses [unverified]) are wider. `gmail.send` and `gmail.labels` are "sensitive" and read no mail. [S] SC
- **No permission found that is limited to a label or sender.** With our access to the user's mailbox, only the gate's code would limit what is read; a stolen token opens all of it. [S] SC; absence is not proof.

### 2. A private app with one user, not verified
- "Testing" with an external user type: the sign-in ends after **7 days**. [S] OA. Test users: up to 100 [unverified].
- "In production, unverified": no 7-day end; a warning screen to click through; cap of 100 users. A token made while in Testing keeps its 7 days, so sign in anew after publishing. [S] OA, NV. One result also describes a "Personal" mode (only the creator, no warning, one-way); check in the console. [S] NV
- Other ends: access withdrawn; six months unused; **password change, for tokens holding Gmail permissions**. [S] OA
- Security assessment: yearly, by an outside lab, for restricted data handled through a server. A one-user personal app appears to be exempt along with verification, but **no official sentence saying so was seen** ([forum answer](https://support.google.com/googlehealth/thread/473830953) only). No official price; vendors say about $540 to $1,000, others $15,000 to $75,000 a year. Recommendation below assumes none; do not pay for one. [S] SA
- Google's data rules bar using this data to train general AI models. Whether sending mail text to our model service is allowed for a private app: **unconfirmed**. [S] [policy](https://developers.google.com/terms/api-services-user-data-policy)
- Calendar today: `calendar.events`, a "sensitive" permission; the guide says publish unverified, then make the client (docs/setup.md step 5). One refresh token from `~/inky-secrets.env` (src/gate/connect.ts, src/calendar/google.ts). [read] **Never tried with Google** (U7).
- Gmail in the **same** project would likely worsen it: publishing state, user cap and review belong to the project [unverified]; withdrawing a combined grant, and by one guide any grant of a project, ends the other tokens too [S] OA; one combined token would die on a password change.
- So: **two sign-ins, two Google Cloud projects**, two tokens. The calendar's stays untouched.

### 3. Other ways to read chosen mail
| Way | What Google itself limits | Risks |
|---|---|---|
| API, `gmail.readonly`, main mailbox | Read only; **whole mailbox** | Stolen token reads all mail, including reset codes; our filter is the only limit |
| App password + IMAP | **Nothing**: a password for the account, mail can be changed and deleted [unverified] | Widest. Needs 2-Step Verification; Google advises against it; revoked on password change [S] AP |
| IMAP with "Show in IMAP" labels | Hides labels from mail programs [S, third party only] | A display setting, not a permission [unverified]; same password |
| Gmail filter forwards chosen mail to a **separate Inky mailbox** | **Inky's token cannot reach the main mailbox** | See below. **Narrowest** |
| User forwards single mails there by hand | Same, and nothing flows by itself | Most work; original sender is only text in the body, so a sender list cannot work |

- Forwarding: the address must be confirmed once; a filter can forward matching new mail; spam is not forwarded. [S] FW. Forwarding often breaks SPF; DKIM usually survives. [S] [Gmail Help](https://support.google.com/mail/answer/175365)
- Weak points: filters act on arriving mail, so **a label put on by hand later forwards nothing** [unverified]; strangers can write straight to Inky's address; copies stay there (read-only access cannot delete); that account still needs the restricted permission; it must never be a recovery address for anything.

### 4. The API, and how far a sender can be trusted
- `messages.list` takes `labelIds` (a message must have **all** of them, so ask once per chosen label) and `q` (such as `from:`). It returns only IDs; each message needs `messages.get`, whose `metadata` form gives headers and labels. Default 100, maximum 500 per list. [S] ML, MG
- `from:` matching is loose [unverified]: the gate must compare the parsed From address exactly, and refuse several From headers or addresses.
- Limits: current page says 6,000 units a minute per user, list = 5; an older page differs. Far above 50 messages a day. [S] QU
- Reading marks nothing as read: that takes `messages.modify`, which read-only access cannot call [unverified]. Google then enforces R15.2 and G7.
- Gmail writes SPF, DKIM and DMARC results into an `Authentication-Results` header marked `mx.google.com`; no separate API field was found. Trust only the topmost one of the receiving server. [S] [RFC 8601](https://www.rfc-editor.org/rfc/rfc8601), [blog](https://www.domainposture.com/blog/read-authentication-results-header); API returning it is [unverified]
- `dmarc=pass` for the From domain shows the domain, **not the person**. It does not stop look-alike domains, chosen display names or a taken-over account. The sender option should require it and withhold otherwise; some honest mail will fail.

### 5. Our code: when has a conversation received email, and when does it end?
- The gate's "conversation" is one random ID per connection (src/server/mcp.ts:231). [read] It is **not** the assistant's conversation.
- NanoClaw saves the model session and resumes it in later containers and queries (poll-loop.ts ~100-118, providers/claude.ts ~346). [read] A new connection therefore often carries the old mail text [unverified, not run]. **A mark per connection would be a hole.**
- The session is dropped by `/clear` (poll-loop.ts ~181), or before a resume when over 12 MB or 14 days old (claude-history.ts ~262). [read] The gate is told of neither.
- Text can also travel: replies are copied into sibling sessions of a chat (src/modules/cross-session-context), and the user can quote one back. [read] With our patch the assistant has no file tools and loads no settings files, so it likely writes and receives no memory. [unverified]
- **The gate can confirm nothing about a new conversation.** It knows only what it has itself handed out.
- Strict rule, if mail text goes to the assistant: before the first such reply the gate saves one mark for everything; connection, restart, `/clear` and time never clear it; while set or unreadable, every calendar change needs a code. **In practice: codes for good once mail is read.** Reminder set, change and delete came after G5 and should be covered too.
- Simpler and stronger: **mail text never goes to the assistant.** The gate shows mail and suggestions in the gate chat only. Then G5 is never triggered and solo changes stay instant.

### What this means for the user's choice
"Chosen labels or senders" can be enforced by Google only by keeping the other mail in a different account. On the main mailbox it is a promise made by our code. The "whole inbox" option is the riskiest either way.

### Recommendation
1. A **separate Inky mailbox**, fed by Gmail filters or by hand, read with `gmail.readonly` through its own Google Cloud project. No app password.
2. Mail shown **in the gate chat only**, never to the assistant; keep the G5 mark as the backstop.
3. Before building: open the official pages, above all the Addendum for personal accounts, "unverified" with a restricted permission, and the model service's terms (R15.8).

**Weak sides:** more setup and a second account; the label option of R15.4 works only as a filter rule for arriving mail, and the list in R15 would need rewording; a sender condition in a filter can be faked like ours; no talking about mail with the assistant; the gate chat needs a new way to ask for mail (today it takes answers, "stop" and "start"); finding dates (R16) would need a tool-less model call made by the gate, so a model key and cost there.
