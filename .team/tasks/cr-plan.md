Technical plan for calendar reminders (CR). Requirements: the last section of .team/spec.md, "Calendar reminders (CR)". The user has not approved it yet: plan on the recommended answers to Q28 to Q30, and say in one place what changes if Q29 or Q30 is answered the other way.
- Reuse before new: src/gate/daily.ts (looks, night, once a day), src/gate/outbox.ts and Outbox in block.ts, the date record of the summary, `TAPPABLE` in blocks/reminders/change.ts, message.ts. Name what is shared and where it then belongs, without a block reaching into another. Should `daily.ts` and this be one thing, or two on common parts? Give the shorter one.
- Seen by pm: gate.outbox() uses only the first block that has an outbox; get_policy has a test bound of 1,000 characters.
- State saved: the least that R66 needs. A table "after the mark is saved" as in plan 15.2, and what "sent" means here, where an unknown result is not sent again.
- Which existing tests must change, exactly, and why; each is shown to the user with the policy line.
- What Google's documentation says on unanswered invitations, places of work and invitations from strangers (assumption 3). In the last research developers.google.com could not be opened: if so again, search results marked as such, and the strict reading in code.
- Tasks: join T63 to T70 into as few as keep review easy (four or five), each with files, tests and what can run side by side. Estimated lines in src/.
Write /tmp/claude-0/s/910826812961/scratchpad/cr-plan/section.md as section 16 of .team/plan.md, at most 130 lines.
