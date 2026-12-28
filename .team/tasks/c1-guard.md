Task ID: C1, last part. Remove the guard against slow trimming from the Telegram adapter. The user said yes to this in writing on 2026-12-28, with exactly two changed expectations and no test removed.

Repository: /home/user/inky, branch claude/stoic-shannon-t4bcq6. Make the new folder /tmp/claude-0/s/910826812961/scratchpad/guard with `mkdir` (if it exists, add b), `git clone -q /home/user/inky` into it, check out that branch, copy node_modules from /home/user/inky (one copy, not a link; delete it when done). Read CLAUDE.md, src/chat/telegram.ts and `trimmed` in src/gate/chat.ts first.

Why it can go: the gate's own trimming no longer takes quadratic time (`trimmed` in src/gate/chat.ts), so a text with a long run of signs inside need not be emptied.

Do:
1. src/chat/telegram.ts: remove `STOP_EDGES`, `LONG_INSIDE_STOP`, `LONG_INSIDE_WORD`, `isStop` and `quickToTrim`. The text is handed on as it came. Where the adapter itself must know a "stop", use one pattern that takes linear time: `/^[\s\p{P}\p{S}\uFE0F]*[Ss][Tt][Oo][Pp][\s\p{P}\p{S}\uFE0F]*$/u`. It must accept exactly what the gate takes for "stop".
2. tests/telegram.test.ts: change only the expectations of "a long run inside leaves no text" and "the same before another word leave no text": the text arrives unchanged, and the two names say so. Every other test stays word for word, also "a short one stays" and "crowded ones ...". Add one row to the table for under 100 ms: `stop`, then 4,090 dots, then `a`.

Files you may change: those two. Never send a request to api.telegram.org or any other outside host, also not by `npx`; no real tokens, keys or home folder; do not print the environment. Change nothing in /home/user/inky, and never write to, overwrite or delete anything else in the scratchpad; logs go into your own folder. If a command is denied, do not try it in another form: leave it out and report it. Do not push. Never invent a result.

Then `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm attacks`, and the Telegram tests five times. Compare the new pattern with the gate's rule for "stop" on many generated texts of up to 4,096 characters. One commit, `git format-patch --stdout` to guard.patch in your folder.

Report in under 100 words: lines, the changed expectations, results, the path of the patch, anything uncertain.
