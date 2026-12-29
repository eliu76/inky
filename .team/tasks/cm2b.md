Task ID: CM2b. Four small findings of the review of CM1 and CM2 (PASS).
Start: a clone of the branch, then `git am -3` in this order: scratchpad cm1/cm1.patch, cm1/cm1-signin.patch, cm2/cm2.patch (under /tmp/claude-0/s/910826812961/scratchpad). Your patch holds only your own commits on top.
1. src/google/mcp.ts `readReply`: a write's reply with `input_required` that also holds output, or no form at all, is `unknown_result`, not `needs_approval`. A real form of a kind that is not answered stays `needs_approval`.
2. A test that fails when `close()` no longer ends a refresh under way.
3. A test that fails when `nextTurn()` is taken out: "stop" is read between two large replies.
4. fakes/google-mcp.ts, as Google's tool pages say (scratchpad cal-mcp, reading only): refuses the visibility `confidential`, keeps to `pageSize`, and a missing `startTime` means now.
CM4 builds the calendar's adapter on the same patches at the same time and may add to the fake: keep your changes there to these three places.
Files: src/google/mcp.ts, fakes/google-mcp.ts, tests/google-mcp.test.ts, tests/google-mcp-forms.test.ts, tests/support/google-mcp.ts. Patch: cm2b.patch.
