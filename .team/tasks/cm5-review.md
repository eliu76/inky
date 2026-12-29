Review of CM5: a second look right before a write, the ID from the reply, asking before an event is made again whose first attempt has an unknown result. On the branch: the two commits before "Start CM4 and the review of CM5".
Against .team/plan.md 17.3 and 17.5 (CM5), .team/calendar-mcp.md section 2, CLAUDE.md, and R1A, R2.4, R2.5, R3.4 to R3.7, R5, R7.11, R7.14, R8 of .team/spec.md.
1. `sendNow` in gate/send.ts and `direct` in gate/gate.ts: after the last policy look, "stop" and claim, is anything awaited before the write? "Stop", an expiry, a changed policy, a second "yes" and a restart during the second look: does anything go out, is the approval used up or left open wrongly, is the answer true, is the log complete, is a place under the limit kept or given back rightly? Try many timings, also at random.
2. `secondLook`: any change of R3.4 between the two reads found? Guests' answers alone ignored? Errors?
3. R7.14: restart, damaged or unwritable undo file, 24 hours, clock set back and forward, other order or spelling of guests, two at once. Can it silence a question that the policy wants, or let one through twice? An older undo file is still read? Does a new file with `asked` harm a step back to older code (say how likely and what the user sees)?
4. The ID from the reply: undo, log and later lookups use the right one.
5. Changed tests (A27, A28, transcript, google-gate, write, undo): is any weaker than before? CLAUDE.md forbids loosening a gate test without the user's yes.
6. Three new rules of your choice broken: do tests fail? Was code put where it belongs, nothing needless?
Known and handed on: words for `needs_approval` in the page's log, words for "confidential".
Run the four commands. FAIL only for what breaks a rule of the user, CLAUDE.md or the plan, or can lose, double or wrongly report a change in normal use; rare or cosmetic ones separately. Per finding: file, line, how, effect. Change nothing. Under 400 words.
