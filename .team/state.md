# State: Phase 1, gate and scheduling

Branch: `claude/stoic-shannon-t4bcq6`

| Task | Status | Owner | Rework | Last result |
|---|---|---|---|---|
| Requirements | done | pm | 0 | `spec.md`: 12 requirements, 26 attacks, 15 tasks. Read in full by the lead |
| Technical plan | done | architect | 0 | `plan.md`. Key NanoClaw claims checked in source by the lead |
| User approval | done | user | 0 | "yes to all", 2026-12-26 |
| Spec update after approval | done | pm | 0 | Diff read by the lead; `plan.md` aligned |
| T1 | doing | backend-dev | 0 | Sent |
| T2 | todo | backend-dev | 0 | |
| T3 | todo | backend-dev | 0 | |
| T4 | todo | backend-dev | 0 | |
| T5 | todo | backend-dev | 0 | |
| T6 | todo | backend-dev | 0 | |
| T7 | todo | backend-dev | 0 | |
| T8 | todo | backend-dev | 0 | |
| T9 | todo | backend-dev | 0 | |
| T10 | todo | backend-dev | 0 | |
| T11 | todo | backend-dev | 0 | |
| T12 | todo | backend-dev | 0 | |
| T13 | todo | backend-dev | 0 | |
| T14 | todo | backend-dev | 0 | |
| T15 | todo | backend-dev | 0 | |

T1 to T15 are defined in `spec.md`; file lists are in `plan.md` section 6.

## Open for the user

- Q2: may Inky undo a cancelled solo event by recreating it? Not covered by the approval, so it stays refused.

## Later (not in Phase 1, not approved for building)

The user's long-term goal is a fully fledged personal agent, reached in small steps. Candidates outside `BRIEF.md` Phases 1 to 4, each to be added as a tool with its own gate rules:

- Memory: notes the user can view and clear
- Scheduled tasks
- Skills: reviewed, read-only instruction files
- Limited web lookup

## Log

- 2026-12-26: User asked for Phase 1 only, with fake services, starting with `pm`.
- 2026-12-26: Starting point is commit e765a86. No product code, tests or `fakes/` directory exist, so there are no earlier test failures.
- 2026-12-26: The stop hook asks for commits and pushes, so `.team/` is committed on the session branch before approval. No product code will be.
- 2026-12-26: Spec accepted, no blocking questions. `architect` must settle two points before T1: NanoClaw can be limited to our tools, and approvals reach the gate by a route the assistant cannot forge. If either fails, return to the user.
- 2026-12-26: Both stop-or-go answers are a conditional yes. The tool limit needs a NanoClaw patch that has not been run (U4). Approvals need a route outside NanoClaw's router.
- 2026-12-26: Lead checked at nanoclaw 622e16e: `bypassPermissions` is set, no `tools` option is passed, `messaging-groups send` takes any sender ID, egress lockdown is off by default. The four main package versions exist on npm.
- 2026-12-26: Lead corrected `plan.md`: `stop.sock` was in a folder mounted into the assistant's container, which broke R4.1. It moved to `control/`, which is never mounted, with a check in T10.
- 2026-12-26: User said they want a fully fledged personal agent and are fine with small steps. Recorded as direction. It does not answer D1, D2, Q1 or the `/start` and undo exceptions, so plan approval is still open.
- 2026-12-26: User replied "yes to all": the 15-task plan, technology, NanoClaw patch, separate gate chat (D1), Telegram on Linux or WSL2 (D2), solo cancel becomes "ask" (Q1), `/start` does not reverse "stop", no undo for cancelling someone else's event.
- 2026-12-26: Telegram check: no shutdown or US block found, from search summaries only. A partial outage was reported on 2026-12-25; blocks exist in some countries. Plan unchanged. Fallback for T15: Discord, then Slack (unverified).
- 2026-12-26: Spec updated to match the approvals. Lead decided that refusing to undo the cancel of someone else's event is a fixed limit in code (like R7.8), not a policy line, so it cannot be loosened by editing `policy.yaml`.
