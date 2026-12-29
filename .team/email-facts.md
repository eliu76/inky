## Reading email: facts that limit what can be offered (read on Google's pages 2026-12-29)

### What this means for the plan
1. Google's Addendum says AI-driven tools must use Google's MCP servers, not the REST API, from 2027-02-01. No sentence excludes a personal account; none names one.
2. **Built calendar connection: at risk** (my reading, the text leaves room): an assistant drives a gate that calls REST. Nothing else built is named by this rule; see token storage in 3.
3. Also new: Google's policy asks for tokens encrypted at rest. Ours sit in a plain file (`~/inky-secrets.env`, mode 600). Disk encryption may meet it; open.
4. Mail for one person works without review or assessment, with a sign-in that does not end after 7 days ("Personal mode", new finding).
5. Plan mail reading on Gmail's MCP server with the gate as its only client; ask the user about the calendar before any real Google account is connected (U7 not done).

Marks: **[G date]** = read on Google's page, with the date the page names (read 2026-12-29). **[A]** = read on Anthropic's page. **[read]** = our or NanoClaw's code, not run. **[S]** = search result only. **[unverified]** = memory or inference.

Pages: AD [Addendum](https://workspace.google.com/terms/ai-tools/) · TI [tiers](https://developers.google.com/workspace/guides/quota-usage-tiers) · WP [Workspace data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy) · UP [API user data policy](https://developers.google.com/terms/api-services-user-data-policy) · AU [audience](https://support.google.com/cloud/answer/15549945) · NV [no verification needed](https://support.google.com/cloud/answer/13464323) · OA [OAuth](https://developers.google.com/identity/protocols/oauth2) · SC [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes) · MCP [servers](https://developers.google.com/workspace/guides/configure-mcp-servers), [approvals](https://developers.google.com/workspace/guides/mcp-elicitation), [tools](https://developers.google.com/workspace/guides/mcp-server-tools) · FW [forwarding](https://support.google.com/mail/answer/10957), [filters](https://support.google.com/mail/answer/6579)

### 1. The AI Tools Addendum
- AD [G 2026-12-21, previous 2026-11-24] binds "you": "If you use or authorize any GWS Access Tool to access or interact with any GWS Access Point, the following terms apply". It supplements the Google APIs Terms, which anyone using the APIs accepts. The maker of a private OAuth client does.
- "GWS Access Tool" = "any AI Agent, AI Harness, software, application, AI model, service employing an AI model, or other tool that can be used to obtain or access user data via a GWS Access Point".
- The rule: "The GWS Access Tool must use a Google MCP where the GWS Access Tool is or is driven by an AI Agent, an AI Harness or an AI model, or systematically retrieves user data for indexing, embedding, or querying by an AI model. You may not obfuscate or otherwise allow any GWS Access Tool to avoid classification as a GWS Access Tool or to circumvent this requirement".
- Only exception: certified by a GWS **administrator** as internal use. TI: needs super-admin and one organization. A personal account cannot [G].
- Start: **2027-02-01**, "External AI agents or similar access tools accessing Google Workspace data must use Google Workspace MCP servers or the Google Workspace command-line interface" (TI [G 2026-12-09]). The Addendum's own text names no start date.
- **Personal @gmail.com: open.** "GWS Service" means a service listed on a page written for Workspace customers (Gmail and Calendar are on it). Against reading that as "Workspace accounts only": Google offers its MCP servers and "Personal mode" to personal accounts, and limits the exception to organizations. Plan as if it applies.
- **What happens otherwise: two texts.** AD says "must"; its 3 lets Google restrict or suspend access for the activities (a) to (g), which do not list "used REST". TI says such tools calling REST "are limited to Standard Tier quotas, regardless of the tier selected" (far above one person's use). Neither promises that REST stays allowed.
- (a) Gmail reader with a model behind it: **reached** if it fetches by REST (tool driven by, or systematically retrieving for querying by, a model). The new wording covers a fixed-code fetch that feeds a model on a schedule.
- (b) Reading Gmail with no model: **not reached** by the rule's words, if no model or agent drives that path. Open: whether one gate program that an assistant also drives counts as a whole.
- (c) Calendar as built: **probably reached.** "AI Harness" = "the software layer that can deploy an AI Agent, invoke tools or APIs, or orchestrate tasks"; the gate invokes the API for the assistant. Open: the gate decides by fixed rules, and Google does not describe such a gate. The summary, page and reminders run without a model.
- Other demands (all tools): no use beyond "active, user-authorized tasks"; delete on disconnect; no training; "Google Technical Information" (derived from access, e.g. indexes, findings) at most **30 days**. It "does not include any user data": the old "data derived from mail, 30 days" was wrong. Whether a found bill date is one is open.

### 2. May mail text go to an AI model service?
- WP [G 2026-09-03]: transfers are not allowed except "To provide or improve your appropriate use case or user-facing features that are visible and prominent in the requesting application's user interface and only with the user's consent" (also security, law, sale). UP [G 2024-02-15] says the same. **So yes, for a feature the user sees, with consent.** Neither names AI model services.
- Banned: using it to "create, train, or improve" a model beyond the user's own; humans reading it without consent. WP lists "providing generative AI summaries" among approved Gmail uses.
- Must be shown and agreed, before access: a notice in the app (not only in a privacy policy, not mixed with other text) saying which data, how used and shared, then an action to accept; a privacy policy; help on deleting data; a published Limited Use statement. Plan: a notice naming Anthropic and its retention, plus a yes (fits R15.8).
- Also required by WP: tokens and data encrypted (in transit, at rest); "Protecting against prompt injection techniques by either using ... Model Armor or other prompt injection protection". Gmail's MCP page allows "your own solution if you document it so users can accept that risk" [G 2026-12-18]. NV: the policy applies verified or not.

### 3. One person, no verification
- **Personal mode** (new): "Personal mode apps do not require OAuth app verification, are not subject to the OAuth user cap or 7-day test user token expiration, and do not display the unverified app screen" (AU). Only the creator's own account; a new project only, no change either way. For a separate mailbox, create the project signed in as that account.
- Otherwise: "Testing" ends the sign-in after **7 days**; "In production" unverified shows a warning and caps at 100 users (AU, OA [G 2026-11-19]).
- Exceptions to verification include "personal use". Assessment is yearly and is "the final step of the restricted scopes review process"; no review, so none. But WP also says restricted-scope security measures "include following" CASA. No price on any Google page read: the old vendor figures stay [S]. Do not pay.
- Sign-in still ends: access withdrawn; six months unused; **password change (Gmail scopes)**; more than 100 tokens per account and client (OA).
- Replaces the old "Testing or publish" advice and the doubts about the exemption. Two projects and two tokens (calendar, mail) stays the advice.

### 4. Permissions and the API
- `gmail.readonly`, `gmail.metadata`, `gmail.modify`, `mail.google.com` (includes IMAP) are all **restricted**; `gmail.send` is sensitive (SC [G 2026-09-10]). **No permission limited to a label or sender is listed.** The MCP tool pages also name `gmail.messages.readonly`, which SC does not list; what it is stays [unverified].
- `messages.list`: `labelIds` means all of them; 100 by default, 500 at most; `q` is refused with `gmail.metadata` [G 2026-04-15]. Quota units: list 5, get 20 (60 for full or raw), 6,000 a minute per user [G 2026-12-12].
- Unread mark: changing labels is `messages.modify`, which `gmail.readonly` does not permit [G 2026-05-06]. So reading cannot remove UNREAD.
- App password + IMAP: still broad and unrecommended; needs 2-Step Verification, ends on password change; IMAP is always on. Using it to avoid the MCP rule may count as circumventing [unverified].

### 5. Google's MCP servers
- Gmail and Calendar ones are generally available, for personal accounts too (MCP [G 2026-12-18]): `gmailmcp.googleapis.com/mcp/v1` and `calendarmcp.googleapis.com/mcp/v1`. Standard tier: 5,000 requests a day, no billing account. The OAuth client must be marked "for an AI-powered agent". Google's `gwscli` calls the same servers.
- They allow much more than reading (send, forward, trash, filters; create and delete events). `gmail.readonly` keeps writes out [unverified: that each write tool is then refused]. `/mcp/v1self` omits tools that always ask.
- **The gate can stand before them**: it would be the MCP client and hold the token. Google asks for exactly that: client and tokens where the model cannot reach them. The server may pause a call with an approval form that the client answers (writes to shared things by default; reads "depending on" policy). The gate would have to answer after its own decision; whether Google accepts a program answering for the user is **not stated**. CLAUDE.md needs deny by default and our own tool list.
- **Calendar by MCP loses two things we use** (src/calendar/google.ts [read]): `create_event` takes no event ID of ours (no safe retry) and `update_event`/`delete_event` take no etag (no "only if unchanged") [G 2026-11-27 and the tool pages].
- **Gmail by MCP**: `get_message` returns sender, display names, date, labels, plain text; **no headers**, except `raw`, only for simple messages [G 2026-12-02]. So a sender check by `Authentication-Results` is not possible for all mail.

### 6. Separate mailbox and forwarding
- FW [G, no date]: the address is confirmed by a link; "We forward all new messages to the account, except for spam"; a filter can forward matching mail, and "only new messages will be affected". A label added by hand later is not said to forward [unverified: it does not].
- Original sender: Google pages read do not say. A community answer says From is kept and the envelope sender rewritten [S]; test it (U16). Forwarding often breaks SPF, DKIM usually survives; Gmail checks again on arrival ([help](https://support.google.com/mail/answer/175365) [G]).
- Second account: "sometimes phone verification is required", and one number serves a limited number of accounts ([help](https://support.google.com/accounts/answer/114129) [G]). Deletion possible after **2 years** unused ([policy](https://support.google.com/accounts/answer/12418290) [G]).
- Narrower alternatives: none. A delegate "can read, send, and delete" and is no API permission ([help](https://support.google.com/mail/answer/138350) [G]). "Plus" addresses and dots arrive in the same inbox ([help](https://support.google.com/a/users/answer/9282734) [G]); usable only as a filter mark.
- Still true: strangers can write to Inky's address, copies stay there, and the separate account is the only way Google itself limits what Inky can read. It is still Gmail, so section 1 applies to it too.

### 7. The AI model service (Anthropic)
- BRIEF.md names only "AI model, pay per use"; plan.md trials `claude-sonnet-5-5` for the assistant. No model is named for a mail reader.
- [Commercial terms](https://www.anthropic.com/legal/commercial-terms) [A, effective 2025-06-17]: "Anthropic may not train models on Customer Content from Services."
- [Claude Code data page](https://code.claude.com/docs/en/data-usage) [A, no date]: API and Team/Enterprise standard retention **30 days**; consumer plans 30 days, or **5 years** if training is allowed. A mail reader should use an API key, not a consumer plan.
- [API retention page](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention) [A, no date]: flagged content up to **2 years**; zero retention only by arrangement; "Covered Models" (Opus 5.6, Fable, Mythos) require 30 days. It also says conversation content "is not retained by default" (in its feature-storage sense): do not read that as zero retention.
- `privacy.claude.com` (the general retention article) is blocked here: [S] only.

### 8. Our code: received email and conversations (unchanged, [read], not rechecked)
- The gate's "conversation" is one ID per connection (src/server/mcp.ts:231), not the assistant's. NanoClaw resumes sessions across containers; `/clear` or size and age drop one, and the gate is told of neither. Replies are copied to sibling sessions.
- So the gate cannot confirm a new conversation. If mail text ever reaches the assistant, the G5 mark must never clear. Keep mail out of the assistant.

### Recommendation
1. Separate Inky mailbox fed by filters, `gmail.readonly`, its own Personal-mode project, no app password.
2. Read it through Gmail's MCP server, the gate as only client, two read tools on its list. Accept: no sender authentication check.
3. Ask the user about the calendar: move the gate to Calendar MCP (compliant; redesign of retry and "unchanged" checks) or keep REST against the Addendum's wording. I recommend deciding before the first real connection, and not treating the quota sentence as permission.

**Not settled:** personal accounts under the Addendum; a fixed-rule gate as "AI Harness"; a program answering MCP approvals; Anthropic's general retention article. Nothing was tried against Google.
**Blocked:** `knowledge.workspace.google.com` (where the redirect article `support.google.com/a/answer/4524505` leads) and `privacy.claude.com`.
