# Progress: Phase 1, gate and scheduling

Updated 2026-12-31. Kept by the lead, updated when a milestone moves. Details: `state.md`.

**Goal of Phase 1:** Inky reads your calendar and makes changes through a gate that asks you first, and you can stop it at any moment.

## Milestones

| # | Milestone | Status | Done when |
|---|---|---|---|
| 1 | Rules, gate, approvals, "stop", undo | done | Reviewed |
| 2 | Google Calendar connection | done | Reviewed against the fake Google |
| 3 | 29 attacks, all blocked | done | Reviewed; run again at every step |
| 4 | Telegram, assistant side, setup guide | done | Reviewed; the user confirms it with U1 to U4 |
| 5 | Personality: friendly and proactive | done | Reviewed; the user confirms it with U9 |
| 6 | Room for later abilities, cleanup | done | Plan 11 approved except the speed settings; each part reviewed, behaviour unchanged |
| 7 | Final review and report | done | Every requirement has a PASS with evidence |
| 9 | Morning summary | done, with fakes | Reviewed; the user sees it arrive on time |
| 10 | Safety check: Inky notices a lost tool limit (I2) | done, with fakes | Reviewed, three attacks blocked, guide written; the user confirms it with U11 |
| 11 | Web page, view-only (W1) | done, with fakes | Reviewed, nine attacks blocked, guide written; the user confirms it with U12 |
| 12 | Public page about Inky (W2) | published 2026-12-29 | The user has looked at the address; each change needs a new yes |
| 13 | Own reminders (M2) | done, with fakes, off by default | Reviewed twice, ten new attacks blocked, guide written; the user confirms it with U14 |
| 14 | Calendar reminders | done, with fakes, off by default | Reviewed twice, ten new attacks blocked, guide written; the user confirms it with U15 |
| 16 | No working address in the assistant's messages (I6) | done, as far as the code shows | Reviewed twice, one new attack blocked; the user confirms it in step 8 of the guide |
| 15 | Reading the email you choose, read-only | done, with made-up mail, off by default | Reviewed, eleven new attacks blocked, guide written; next: 50 made-up mails with the real AI model (three days), then a real mailbox, each with its own yes |
| 17 | Calendar through Google's new connection | built, not switched on | The user runs the check program (`docs/calendar-check.md`); then the switch and a review |
| 8 | Your check with real accounts | yours | U1 to U12, U14 and U15 in `docs/setup.md` |

## Goals now

1. Reached: "stop" is never lost without a warning (T15a).
2. Reached: the calendar is the first block, and Inky behaves as before, apart from three corrected wordings (B1 to B3, T20, T21).
3. The merge into `main`, and the user's check with real accounts (U1 to U12), when the user is ready.
4. Reached, with fakes: the morning summary (M1), the safety check (I2), the web page (W1). The public page (W2) is published.
5. Now: the user's two checks at the computer (calendar connection, 50 made-up mails); nothing is being built until then.

Reached: the setup guide puts the limits into the assistant (T15c); the personality (T16). Both proven from the source and with fakes; the user confirms them with U4 and U9.

## Improvement round

After milestone 5, `pm` and `architect` each look over the whole product and return a short list of improvements. Small ones within Phase 1 go into T18. New features go to the user as proposals; none is built without a yes.

Ideas so far, none decided:

- One command that checks the setup and says in plain words what is missing.
- A check that shows by itself when a NanoClaw update has dropped the tool limit. (A command to check it by hand is going into the guide now.)

## Room for more (the user's wish, 2026-12-28)

In short: room for later abilities: shopping, films, reminders, restaurants, trips, meals and fitness, as open blocks.

This asks for room, not yet for any of these features. Next, as soon as a review ends and an agent is free:

1. `pm` sorts the ideas: what each needs, its risks, what it shares with others, and where it fits in the approved order of later steps.
2. `architect` plans how the calendar becomes the first block and what a new block has to bring (operations, policy lines, words of its question, undo or "cannot be undone", fake, attacks). Seen by the lead: the calendar's actions are named in 8 files of `src/gate/`, so there is no such place today.
3. The user approves the plan. It would then be done with the cleanup (T18), without changing what Inky does.

## Speed (the user's wish, 2026-12-28)

In short: work in parallel and fast; Inky itself is to be quick too.

**The work:** both agent places stay filled. `pm` and `architect` run side by side, and cleanup parts without a file in common too. Going above two at once needs the user's yes, as the team's rules (`.claude/agents/orchestrator.md`) say two.

**Inky:** read in the source by the lead, nothing measured in a running NanoClaw:
- NanoClaw looks for a new message every 1 s (0.5 s while working) and for an answer to send every 1 s (`poll-loop.ts`, `delivery.ts`), so up to about 2 s of waiting per message.
- Its settings for the model, effort and fast mode are per assistant. The model's thinking time is expected to be the largest part; only U8 can show it.
- For `architect`: a target in seconds for each kind of request, where the time goes, what is safe to shorten (the two waits, one operation instead of several, model settings, a container that stays warm), and how the user measures it in U8. No safety check is dropped for speed.

**Answer of 2026-12-28:** the user said no to the three speed settings (model, warm container, NanoClaw's waits). Speed work now means: no needless steps in our own code, and seconds the user can measure in U8.
