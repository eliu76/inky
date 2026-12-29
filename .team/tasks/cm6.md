Task ID: CM6, as written in .team/plan.md 17.5 with 17.2 and 17.3.
Start: a clone of the branch (it holds CM5 and CM5b), then `git am -3 /tmp/claude-0/s/910826812961/scratchpad/stack-YHd3/stack.patch` (CM1, CM2, CM2b, CM4; not on the branch yet). Your patch holds only your own commits on top.
The adapter is still not switched on in gate/connect.ts; the attacks A69 to A74 run the gate with `GoogleCalendarMcp` against `fakes/google-mcp.ts`, as the user's Inky would after the switch.
Add to .team/plan.md nothing; the counts 68 to 74 in scripts/attacks.ts, tests/attacks-report.test.ts and tests/blocks/room.test.ts are yours.
Keep in mind: what `beforeRequest` throws between form and answer is marked `nothingDone`; the gate then says "stopped, nothing changed", never "unknown". A form for a change the user was not asked about ends with the words of `needs_approval`, and the calendar is unchanged.
At the end 74 of 74 blocked; each new attack fails when its rule is broken.
