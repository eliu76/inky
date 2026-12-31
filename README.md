# Inky

Inky is a personal assistant that you message from your phone. A gate of fixed rules stands
between it and your accounts: it allows an action there, asks you first, or refuses it.
The plan is to have it schedule meetings, phone businesses and buy things.

## Where it stands

Phase 1 is built: the calendar, approvals and "stop". Calls and purchases are not.
A morning summary of today's events is built too, off until you set a time.
So are your own reminders: you ask the assistant, and Inky's own bot sends them, once or repeating.
They are off until you switch them on.
Reminders before the events in your calendar are built too, off until you set how long before.
So is a web page that shows Inky's state, your day, open questions and recent actions. It only shows,
opens only on the computer Inky runs on, and is off until you switch it on.

All of this is tested with fake services only. Inky is **not yet proven with real accounts**:
NanoClaw, Telegram, Google Calendar and a real model have not been tried with it.

## Where to look

- [docs/setup.md](docs/setup.md): how to set it up, and the checks to run with real accounts.
- [docs/mail.md](docs/mail.md): reading email for dates and bills. Not for a real mailbox yet.
- [docs/publish.md](docs/publish.md): how to put the public page online, and take it off again.
- [BRIEF.md](BRIEF.md): the goal, the rules of the gate and the phases.
- [tests/](tests/): the tests. `pnpm test` runs them, `pnpm attacks` tries to get past the gate.
- [scripts/page-check.ts](scripts/page-check.ts): checks the web page in a real browser, run by hand:
  `PAGE_CHECK_PLAYWRIGHT=/path/to/node_modules/playwright/index.mjs node scripts/page-check.ts`.
