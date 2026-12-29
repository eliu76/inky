Task ID: M2-plan. The technical plan for own reminders.

Read: CLAUDE.md; BRIEF.md; .team/spec.md "Own reminders (M2)" (approved, Q23 to Q27: yes), "Later abilities" (R20 to R26), R1A, R3, R8, "Morning summary", "Safety check", "Web page"; .team/plan.md sections 11 (blocks), 12, 13, 14; the code: src/gate/ (gate.ts, block.ts, open-blocks.ts, blocks/, daily.ts, limit.ts, approvals.ts, undo, chat.ts, send.ts, settings.ts, page.ts, page-log.ts), src/server/mcp.ts, src/main.ts, src/files.ts, src/time.ts, src/chat/telegram.ts, nanoclaw/, tests/blocks.test.ts, tests/boundary.test.ts, tests/blocks/testblock.ts, tests/transcript*.

Write section 15 for .team/plan.md, in the style of sections 13 and 14 and no longer than section 14:
1. What is there already and is used again, and what the second block shows to be missing or too narrow. No general machinery for blocks that do not exist yet; no database, no new dependency.
2. The design: where each part lives, with estimated lines; the saved file and its writing (each due time marked as used before sending, damaged file, size); the arithmetic of the next time, with clock changes and a changed time zone; sending through the existing ways of the chat, so that a certain failure, an unknown result and an end while sending are told apart (R54.5); how it goes with "stop", the tick, the limit of 20 shared with the calendar, the tool-limit check, invalid files and a log that cannot be written.
3. One "undo" for two blocks (R52.3): the smallest change that keeps every expectation of the calendar's undo.
4. The code for a time at night or beyond the limit (R54.6, R55.1): how the policy line `allow` and this stricter rule of the gate fit together, visibly in one place.
5. The interface fixed exactly, so that tasks can run side by side: types, operations with their arguments, the block's parts, the tab.
6. Every existing test that must change, by file and line, with the reason, sorted into: covered by the user's yes (the list of blocks, lists of operations and policy lines), and anything beyond it, which needs a new yes: name it clearly, or design so that there is none.
7. Whether Telegram shows a web address in plain text so that it cannot be tapped (R53.2): what the code sends today and what official documentation says; if it cannot be checked, plan the refusal of texts with an address.
8. Tasks T49 to T58 as they fit the code, each with its files, no file in two tasks that run at once, their order and which can run side by side (up to four); per task how it is tested. Risks. Where the requirements do not fit the code or each other: the evidence and a proposal.

Try doubtful points in a copy (folder of your own under /tmp/claude-0/s/910826812961/scratchpad/m2-plan, made with mkdir). Change nothing in /home/user/inky. No real services, no request to outside hosts except to read official documentation; if a host or command is refused, do not try another way: report it. Never invent a result.
Write the section to /tmp/claude-0/s/910826812961/scratchpad/m2-plan/section.md. Report in under 250 words: what needs the user, departures from the requirements, the order of the tasks, the largest risk.
