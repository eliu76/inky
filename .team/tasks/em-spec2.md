Rework the draft .team/email-draft.md for the first step of reading email (E1). Facts: .team/email-facts.md.
What the user decided on 2026-12-29:
- The assistant sees nothing of any mail: no sender, date, subject or text, only that something was shown, and how many, or why not. Only Inky itself handles mail, and only mail the user allowed. Mailbox: Gmail (taken from a "yes to all"; confirm it in the plan's summary).
- So R75, Q34 and Q35 fall away. In their place a rule, with a test that tries to break it: no answer, error, log entry or note to the assistant holds anything from a mail; if that rule is ever changed, G5 comes back first. Check whether the number of mails, or a filter the assistant chooses ("from X", "last 3 days"), lets a hijacked assistant find out things step by step; the simplest safe form wins.
- Any change of requirements that these decisions make unnecessary goes: the shorter section wins (at most 170 lines).
Think through anew:
1. Where the user sees mail. "Only Inky sees my mail" is the user's wish, but a message in the gate chat passes through Telegram and stays there. The other place is the user's own web page, on this computer only (W1, view-only, .team/spec.md): nothing would leave the computer. Weigh both, also for a Windows user who is not at the computer, and for W1's rules (R78 of the draft would turn round). Recommend one; it is a question to the user in plain words.
2. The AI model service no longer sees mail in E1: what of R71.5, R15.8 and R77 is then still needed?
3. The mailbox: Google cannot limit access to a label or sender. The user wants Inky to see only what they allow. A separate mailbox fed by filters makes Google enforce that; on the main mailbox only our code does. Say in plain words what each asks of the user. Recommend one.
4. G2 (sign-in codes, resets withheld): still useful if only the user sees the mail? Say why, or make it simpler.
Requirements R71 to R79, attacks A68 to A82, tasks T73 to T84, U16 may be renumbered within these ranges. T85 is taken.
Write /tmp/claude-0/s/910826812961/scratchpad/em-spec2/section.md, complete by itself, to replace the draft. Questions to the user: as few as possible, each with a recommendation.
