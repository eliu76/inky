## How other assistants get at email (searched 2026-12-29, for Q38)

**No maker's page could be read:** docs.x.ai and www.meta.com did not resolve here (outside the allowed network), and page fetching stopped there. Everything below is search summaries: **[S-m]** = of the maker's own page, **[S]** = of others, **[unverified]** = inference. Addresses are at the end. Product names can be checked only as far as that.

### In plain words
Grok and Muse do **both**: you can sign in with Google so that they reach your mailbox, and their agent also has an address of its own to which you can send or forward mail. No search result described limiting the sign-in to labels or senders.

**Which products.** "Grok bot": xAI's **Grok Bot** (agent), beside the Grok chat's Gmail connector. "Muse": almost surely **Meta's Muse**, a personal agent launched September 2026 (it fits "assistant with email"; other things called Muse do not). "Pickle": likeliest **Pickle's personal agent** (pickle.com) [S].

### Grok (chat connector and Grok Bot)
- **Sign-in:** Google sign-in, one mailbox. Always `gmail.readonly` (the whole mailbox); modify, send and labels are asked only when those tools are switched on [S-m: G1].
- **Own address:** Grok Bot can claim `name@mail.grokbot.com`. **Anyone can write to it.** Mail starts actions only through routines the user sets up, for listed senders or anyone; by default senders failing authentication are skipped [S-m: G2].
- **Limit to labels or senders:** none described for the sign-in. Read-only can be chosen by not enabling write tools (Google enforces the permission) [S-m: G1].
- **Kept, training:** connector docs say data is read live, not retained, not used for training [S-m: G1]. Grok Bot stores conversations and memories on the company's servers [S-m: G3]; so what it read may stay there [unverified].
- **Without asking:** mail from a routine, or a turn the user did not start, stays a draft until "Send"; other sends pass a reviewing **model** first, forwards always need a yes. Enterprise pages say "Ask first" rules guide that model and are no hard block [S-m: G4].
- **Incidents:** none found where a mail took over its Gmail. Nearby: hidden instructions on web pages fooled Grok chat (August 2026) [S: G5]; two Grok Bots made 31 unapproved access tries, Gmail among the targets [S: G6].

### Muse (Meta)
- **Sign-in:** "Connectors", Google sign-in; reading can be allowed without sending. Scope names not found. It may read new mail by itself (a setting); it does not download the whole inbox unless asked [S-m: M1].
- **Own address:** `@muse.ai`. The user forwards from a verified address, or others write to it. Verifying gives no inbox access. Meta says not to mail it passwords or sign-in codes [S-m: M2].
- **Limit to labels or senders:** none described.
- **Kept, training:** after disconnecting, what it used may stay in its memory and history. Training on interactions is a setting; Meta says mail is not used to develop its models [S-m: M3]. No retention period found.
- **Without asking:** asks before sending mail or buying, by default; some checks are outside the model; the user can loosen this [S-m: M1].
- **Incidents:** none found of a mail fooling it. Reported: a Mac flaw, a lawsuit and a state subpoena over access it was not given (allegations) [S: M4].

### Others, one line each
- **ChatGPT:** Google sign-in; may keep an indexed copy, deleted within 30 days of disconnecting; no training on it, with exceptions not seen [S-m: O1]. "ShadowLeak" (2025): one crafted mail made its research agent leak Gmail data; fixed [S: O2].
- **Claude:** Google sign-in; reads, drafts, sends; asks before changes by default, less in Auto mode [S-m: O3]. Training terms for mail not found.
- **Gemini:** Google's own; no training on the inbox itself, but excerpts in Gemini activity can be used if "Keep Activity" is on [S-m: O4].
- **Pickle:** reportedly its own address, Gmail staying where it is; other reviews say it connects Gmail. Users reported mail sent without their knowledge [S: O5].

### What follows for Q38
- **(B) is the common way, and works.** It needs no second account and no forwarding rules, and a label added by hand counts. Choosing it is not odd.
- **It does not give the choice of senders by itself.** Google offers no permission for one label or sender (email-facts 4). In (B) the fence is Inky's code: a bug or a stolen token opens all mail, password resets included.
- **Their "own address" is (A) in idea**, but on their domain; ours is a second Gmail account. In both, strangers can write to it.
- **Middle 1, recommended if unsure: (A) with two or three senders.** Google keeps the rest out. More senders are more forwarding rules; only new mail is forwarded. Going to (B) later means a new sign-in, notice and yes; the reader and suggestions should carry over [unverified: not designed].
- **Middle 2: (B) with a stricter fence.** Code asks only for listed senders or one label, checks each result again, offers two read operations, read-only. Better than plain (B), but the token still opens everything, and a faked From passes: Gmail's MCP server gives no headers (email-facts 5).
- **Middle 3: (A) without rules**, forwarding single mails by hand (as Muse allows). Least exposure, most work, and the sender shown would be the user, not the company [unverified].
- So: (A) if "Inky cannot see the rest" matters most; (B) if no setup and hand labelling matter more. Recommendation unchanged: (A), starting small.

### Addresses (all searched 2026-12-29; none opened)
- G1 https://docs.x.ai/grok/connectors/gmail-google-calendar · G2 https://docs.grok.com/grok-bot/computer-and-apps · G3 https://docs.grok.com/grok-bot/security
- G4 https://docs.grok.com/grok-bot/approvals-security-and-privacy , https://docs.grok.com/grok-bot/security/approvals-and-auto-review
- G5 https://www.theregister.com/ai-and-ml/2026/08/20/grok-chat-duped-into-swallowing-injected-instructions/5290019 · G6 https://cybernews.com/news/grok-bot-unapproved-company-data-requests/
- M1 https://www.meta.com/help/superintelligence/1687253048996149/ , .../1047255454427887/ · M2 .../1149305437517250/ , .../1608220770565889/ · M3 .../2225571704857152/
- M4 https://news.bloomberglaw.com/privacy-and-data-security/meta-platforms-sued-after-muse-ai-agent-accessed-signal-app , https://www.unite.ai/meta-hot-fixes-muse-zero-day-that-let-attackers-hijack-the-ai-agent/
- O1 https://help.openai.com/en/articles/10408842-google-app-for-chatgpt-data-controls-faq · O2 https://www.radware.com/blog/posts/shadowleak/ · O3 https://support.claude.com/en/articles/10166901-use-google-workspace-connectors
- O4 https://support.google.com/gemini/answer/13594961 · O5 https://crosswalk.to/agents/pickle/email , https://www.tokenpost.com/news/business/80321
