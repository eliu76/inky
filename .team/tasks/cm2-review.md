Review of CM1 and CM2: the shared sign-in and sender for Google, and the client for Google's MCP servers. Not on the branch yet. In your clone apply with `git am -3`, in this order: scratchpad cm1/cm1.patch, cm1/cm1-signin.patch, cm2/cm2.patch (all under /tmp/claude-0/s/910826812961/scratchpad).
Against .team/plan.md 17.2, 17.3, 17.5 (CM1, CM2), .team/calendar-mcp.md, CLAUDE.md, R1.6, R5.4, R6.6, R12.2 of .team/spec.md. Google's pages as read are in scratchpad em-facts-2 and cal-mcp (reading only).
1. A hostile or broken server: replies of every wrong shape, size and speed; can one delay "stop", grow memory, get a secret out, get a form answered that was not to be, get a write counted as "nothing happened" when it may have, or as done when it was not? A status such as 400 or 403 after the tool ran?
2. The form's answer: only with `allowOnce`, once, for exactly the same call, never "Always". What if the form belongs to another call or the state is another's?
3. "Stop" and `close()` at every point: during the refresh, between form and answer, during a reply. `nothingDone` only when true?
4. Was CM1 only moved? Is the calendar's behaviour the same, in errors, times and redirects? Are the new lines in tests/boundary.test.ts at least as strict as before: does any file gain a way to the network?
5. Does each test fail when its rule is broken? Try ten of your choice. Is the fake server faithful to what Google's pages say?
Leave out: what only real Google can show (17.2 "?"); src/gate/ (another task works there).
Run the four commands. FAIL only for what breaks a rule of the user, CLAUDE.md or the plan, or can lose, double or wrongly report a change; rare or cosmetic ones separately. Per finding: file, line, how, effect. Change nothing. Under 400 words.
