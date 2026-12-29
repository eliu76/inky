Review of calendar reminders (CR): T63, T64, T67. In a clone at the commit named in your message: `git diff 5af0c1e..HEAD -- . ':!.team'`.
Against .team/spec.md "Calendar reminders (CR)" R61 to R68, plan section 16, CLAUDE.md. policy.yaml may have exactly one new line, existing tests differ only as plan 16.8 lists. Attacks (T69) and guide (T70) are written at the same time. The case "as it is, the block wants no look" in tests/coming-look.test.ts checks a stub and fails; T69 removes it.
Look hardest at:
1. Twice, late, at night, after the start of the event, after "stop": your own random runs with ends between any two steps, failing saves, lost replies, clock jumps, sleep (monotonic clock stands still or not), zone and minutes changed, events moved, cancelled and added.
2. Lost: an event that should have a reminder and gets none in normal use, for example several at once, one due during another's sending, the first day, the change of day at midnight, an ordinary restart, `startedAt` after a first setup.
3. A stranger: any event of theirs without the user's yes that brings a message; text that reads as Inky's own words or can be tapped; how many messages an accepted event can cause.
4. Load: looks a day, looks while something is due but cannot be sent, a calendar that hangs together with "stop", approvals and own reminders.
5. With the entry missing: any difference to before.
Findings: FAIL only for what can happen in normal use, breaks a rule of the user or CLAUDE.md, or loses or doubles a message. Rare ones separately. Each with file, line, how, effect.
Run the four commands. Change nothing in the repository. Report PASS or FAIL per R61 to R68 with evidence, then findings, under 400 words.
