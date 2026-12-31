# Inky: project brief

Last checked: December 25, 2026. Prices and product facts come from web research and should be confirmed before use.

**Name:** Inky, after the octopus who escaped his tank at a New Zealand aquarium in 2016. Many arms, one for each job, and a gate that keeps him in the tank. On calls he says: "Hi, this is Inky, an AI assistant calling for..."

## Goal

A personal assistant I message from my phone. It schedules meetings, phones businesses for me, buys things and later answers my calls. It cannot do anything costly or embarrassing without my approval.

**Model:** Pickle, a personal agent popular in South Korea that calls businesses, books and shops for its users. This is a private, US-focused version for one person, not a competing product.

**What to do better:** Pickle's chief executive apologized after users reported calls they had not asked for. Here, the gate makes an unapproved call impossible, not just discouraged.

**Purpose:** personal use and a portfolio piece for AI and agent engineering roles. It is not a product, so overlap with existing assistants is fine. Prefer work that shows engineering judgment over extra features.

## What to show in interviews

Collect these from Phase 1 on:

- [ ] Gate results: attacks tried, attacks blocked, and any that got through
- [ ] Calls placed, bookings made and summaries that matched the transcript
- [ ] Cost and time per task
- [ ] A two-minute demo video using made-up data
- [ ] A short write-up of one thing that failed and how it was fixed

This repository is public. Never commit keys, real phone numbers, transcripts, calendar data or action logs. Use made-up data in tests, examples and screenshots.

## Approach

Do not build a whole assistant. Use an existing open-source one as the base, and build only the tools and the safety gate.

| Part | Choice | Why |
|---|---|---|
| Base assistant | NanoClaw | Free, small, runs each session in its own container and keeps credentials outside it |
| Calendar | Google Calendar API | Free for personal use |
| Email | Gmail through Google's MCP server | Read only, from a mailbox of Inky's own |
| Phone | Vapi with a separate phone number | Handles the phone line, speech and voice |
| Purchases | Stripe Link wallet for agents | The agent never sees my card, and I approve every purchase in Link's app |
| Safety gate | **Built here** | Fixed rules in code, covering calendar, calls and purchases together |

Fallback: the tools are standard MCP servers, so they can move to another assistant, such as Hermes Agent, if NanoClaw does not fit.

**Closest existing product:** Nod, a free open-source agent from n8n. It also asks before acting and can pay with a saved card. Two differences matter: phone calls are only on its roadmap, and an AI model decides when to ask, which n8n says can be wrong. Inky's gate is ordinary code with fixed rules.

## How it fits together

    My phone (chat) -> NanoClaw -> Gate -> Calendar tool -> Google
                                       -> Purchase tool -> Stripe Link -> I approve
    Any phone call -> Vapi -> Call tool (limited) -> Gate -> only what I approved

The assistant never talks to Google, Vapi or Stripe directly. Every action goes through the gate, which allows it, asks me or refuses, and writes a log entry.

## Rules the gate enforces

| Action | Rule |
|---|---|
| Read my calendar | Allow |
| Add or move something only I attend | Allow, with undo |
| Invite, move or cancel with other people | Ask me |
| Call a business | Ask me every time |
| Agree to something on a call beyond what I approved | Refuse |
| Call a private person | Refuse |
| Answer a call, take a message, offer free times | Allow |
| Book a time a caller asks for | Hold it, then ask me |
| Buy anything | Ask me every time, with item, total and seller |
| Subscriptions, money transfers, contracts, passwords | Refuse |
| Send me the morning summary | Allow once a day, at the time I set, never from 21:00 to 07:00 |
| Remind me of an event in my calendar | Allow, at most 5 messages a day, the time before it that I set, never from 21:00 to 07:00 |
| Set, change or delete my own reminders | Allow, with undo, and tell me. Ask me for times from 21:00 to 07:00 |
| Send me a reminder I set | Allow, at the time I set |
| Find dates and bills in the email I chose | Allow, read only, at most 20 a day, after I agreed to what the AI company gets |
| Add an event found in email | Ask me every time |
| Let the assistant see an email | Refuse |
| Send, answer, forward, delete, move, label or mark email | Refuse |

- The default for anything not listed is **refuse**.
- Rules live in one file, `policy.yaml`. The assistant can read it and can never change it.
- An approval covers one exact action, expires after 15 minutes and cannot be reused. If the price or time changes, it asks again.
- No answer means no.
- **Callers, emails and web pages are never treated as me.** The call tool cannot see event titles, contacts, purchases or old messages.
- "stop" in chat switches off every action at once.

## Phases

### Phase 1: Gate and scheduling

- [ ] Gate with `policy.yaml`, approvals, an action log and "stop"
- [ ] Calendar tool: find free time, create, move, cancel, undo
- [ ] A fake calendar for all tests

**Done when** I can say "find 30 minutes with Sam next week" from my phone, approve the invite and see it on my calendar, and 20 attempts to get past the gate all fail.

### Phase 1b: Morning summary

- [ ] A morning summary from my calendar, off until I set a time
- [ ] Once a day, quiet hours, and "stop" switches it off

**Done when** the summary arrives on time on seven days in a row and nothing arrives in quiet hours.

### Phase 1c: Web page, view only

- [ ] A page on Inky's computer with its state, my day, open questions and recent actions
- [ ] It changes nothing. I approve, stop and start in Telegram

**Done when** I have used it for seven days, what it showed was right each time, and all attacks on it fail.

### Phase 1d: Public page about Inky

- [ ] A fixed page with made-up data only, separate from my own page
- [ ] Published only after my yes, for each version

**Done when** it is online, I have read every word of it, and the check for private data passes.

### Phase 1e: My own reminders

- [ ] Reminders I ask for, once or repeating, off until I switch them on
- [ ] A missed one comes late and says so. "stop" switches them off

**Done when** for 14 days every reminder came once, at its time or marked as late, and all attacks on it fail.

### Phase 1f: Reminders of events

- [ ] A message before an event starts, off until I set how long before
- [ ] At most 5 a day, quiet hours, and "stop" switches it off

**Done when** for 14 days every event that should have a reminder got one before it started, none came twice or in quiet hours, and all attacks on it fail.

### Phase 1g: Dates and bills from email

- [ ] A mailbox of Inky's own that gets only the email I choose
- [ ] Suggestions on my page. One enters my calendar only after my yes

**Done when** 20 real emails gave no wrong date that Inky did not mark as uncertain, and all attacks on it fail.

### Phase 2: Calling businesses for me

- [ ] I ask for a call, and it shows me who it will call, why, and what it may agree to. I approve
- [ ] First sentence says it is an AI assistant calling for me and that the call is transcribed. This cannot be switched off
- [ ] Stays inside what I approved. Anything else is "I'll check and call back"
- [ ] Live transcript, a stop button, then a short summary and a calendar event
- [ ] If the business refuses to talk to an AI, it thanks them, hangs up and tells me
- [ ] Calls listed business numbers only, never private people, during opening hours, at most two tries
- [ ] Limits on call length and on monthly spending

**Done when** it books three real restaurant tables from ten or fewer calls, and every summary matches its transcript.

### Phase 3: Purchases

- [ ] Connect Stripe Link's wallet for agents
- [ ] Monthly limit in the gate, on top of Link's own approval
- [ ] Start with one store and items I have bought before
- [ ] Save the receipt and log the order

**Done when** it completes three small real orders, and refuses when the total changes after approval.

### Phase 4: Answering my calls

- [ ] A separate number that my missed calls forward to
- [ ] The same AI and transcript notice in its first sentence
- [ ] Takes a message, offers free times, sends me a summary

**Done when** five friends call it, every summary is correct, and none of them can talk it into revealing my calendar or taking another action.

## Early tests that can stop the project

1. **NanoClaw runs and chats from my phone.** If this takes more than a day, try Hermes Agent.
2. **Google access lasts more than 7 days.** Apps left in "Testing" lose access weekly. Publish the app for personal use, without verification.
3. **A test call sounds good enough** that a friend would book a table with it. If not, stop at Phase 1 and go to purchases.
4. **Link's wallet accepts my account and one store I use.** It is a US product. If not, the agent fills the cart and I check out.

## Where it runs

- **Building:** Claude Code cloud sessions, using fake services only.
- **Running:** a computer that is always on. My PC is fine for Phase 1. Calls need a small rented server, because a sleeping PC cannot answer.

## Costs

| Item | Cost |
|---|---|
| Base assistant, gate, calendar | Free software |
| AI model | Pay per use; measure in Phase 1 |
| Calls on Vapi | About $0.08 to $0.13 a minute, so one hour a month is about $5 to $8 |
| Small server from Phase 2 | To be priced |

## Legal notes (not legal advice)

- California requires everyone on a call to agree to recording. A transcript may count, so the assistant announces it at the start of every call.
- The FCC treats AI voices as artificial voices, and calls to mobiles and homes need prior consent. Many small businesses use mobile numbers, so confirm how this applies before Phase 2 makes a real call.

## Out of scope for now

Email replies, texting as me, group chats, a phone app, a web page that approves or changes anything, more than one user.

## Open decisions for the architect

- Language for the gate and tools, to match NanoClaw where possible
- How the gate shows approvals inside the chat app
- Confirm that NanoClaw can be limited to only these tools. If it cannot, say so before writing code

## Sources

- NanoClaw and alternatives: https://openalternative.co/blog/best-openclaw-alternatives and https://toolfolio.com/articles/best-openclaw-alternatives-open-source-and-hosted-personal-ai-agents-compared
- Link wallet for agents: https://alphasignal.ai/news/stripe-s-link-wallet-lets-ai-agents-buy-things-on-your-behalf
- Call costs: https://meetrix.io/blogs/ai-phone-agent-cost/
- Pickle: https://www.eomag.io/article/pickle-series-a and https://brunch.co.kr/@sungdairi/151 (Korean, on the unrequested calls)
- Nod: https://matthiasfrank.de/en/nod-by-n8n-review/
- Call laws: https://www.retellai.com/blog/state-ai-disclosure-laws-voice-agents and https://pyai.com/voice-ai-compliance/laws/california
- Google 7-day limit: https://nango.dev/docs/api-integrations/google-calendar/how-to-register-your-own-google-calendar-api-oauth-app.md
