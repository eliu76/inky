# Progress: Phase 1, gate and scheduling

Updated 2026-12-28. Kept by the lead, updated when a milestone moves. Details: `state.md`.

**Goal of Phase 1:** Inky reads your calendar and makes changes through a gate that asks you first, and you can stop it at any moment.

## Milestones

| # | Milestone | Status | Done when |
|---|---|---|---|
| 1 | Rules, gate, approvals, "stop", undo | done | Reviewed |
| 2 | Google Calendar connection | done | Reviewed against the fake Google |
| 3 | 29 attacks, all blocked | done | Reviewed; run again at every step |
| 4 | Telegram, assistant side, setup guide | **now** | T15a passes review (T15b and T15c have passed) |
| 5 | Personality: friendly and proactive | **started** | T16 passes review |
| 6 | Cleanup of all code | open | T18: each part reviewed, behaviour unchanged |
| 7 | Final review and report | open | Every requirement has a PASS with evidence |
| 8 | Your check with real accounts | yours | U1 to U9 in `docs/setup.md` |

## Goals now

1. "stop" always arrives, also if Telegram sends something broken (T15a). Built and proven by the developer; in its fifth review.
2. Reached on 2026-12-28: the setup guide puts the limits into the running assistant (T15c). Proven from NanoClaw's source; the user confirms it with U4.
3. Inky's personality: friendly, exact, proactive, and it asks before changing what nobody asked for (T16).

## Improvement round

After milestone 5, `pm` and `architect` each look over the whole product and return a short list of improvements. Small ones within Phase 1 go into T18. New features go to the user as proposals; none is built without a yes.

Ideas so far, none decided:

- One command that checks the setup and says in plain words what is missing.
- A check that shows by itself when a NanoClaw update has dropped the tool limit. (A command to check it by hand is going into the guide now.)
