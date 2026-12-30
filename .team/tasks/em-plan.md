Task: the technical plan for reading email, first step. Plan section 18 for .team/plan.md, at most 170 lines. No code.
Requirements: the last section of .team/spec.md, "Reading email, first step: dates and bills" (R71 to R78, A75 to A85), approved by the user. Facts: .team/email-facts.md. Tools: plan section 17 and src/google/ (the MCP client was built to be shared). Design rules: plan section 11 (blocks), 15 and 16; CLAUDE.md; BRIEF.md.
Settle:
1. Where it lives: a third block `src/gate/blocks/mail/`; what the boundary and block tests must allow for it (imports of google/, a second network file for the AI service?). Each such line needs the user's yes: name them exactly, as few as possible.
2. The mailbox: Gmail's MCP tools (names, fields, what they return: read Google's pages by curl GET, developers.google.com), only "list" and "read one"; how to tell which mailbox was opened (R72.2).
3. The reader: one call to Anthropic's API without tools; how the answer is held to a fixed form; which model, with its price for this use, keeping time and whether "Covered Models" matter (email-facts.md section 7); no new dependency, a small sender of our own beside google/http.ts, or a shared one? The key's place. Pages that cannot be read: say so.
4. What is kept on disk and how it is protected (R71.5: not readable in plain form; honest about what that protects), counts per day, never twice, deletion.
5. `add 3` in the gate's chat: how it fits the present answers without a way for the assistant or a mail to trigger it.
6. What the assistant gets of an event from mail (R77.2), at every place that names an event.
7. The page's tab; the notice and its yes.
8. Holding back sign-in codes (R73.2): the rule in code, its test texts.
9. Fakes: mailbox and reader. How the real connections are off until the user's own yes.
Tasks T92 and on: small, files, criteria, tests first, what may run side by side (up to four at once), what depends on U17 (nothing of it should, if possible). Where the requirements are wrong, doubled or more than this first step needs, say so with a proposal instead of building around it: the user wants something useful soon, and an organized, small codebase.
curl GET for developers.google.com, support.google.com, workspace.google.com is allowed; WebFetch and WebSearch for public documentation. Call no API.
Write scratchpad em-plan/section.md (/tmp/claude-0/s/910826812961/scratchpad/em-plan). Report under 200 words, with whatever needs the user's yes beyond what is approved.
