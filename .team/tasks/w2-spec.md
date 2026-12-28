Task ID: W2-spec. Requirements for a public page about Inky.

The user's words: "We also want public visibility hosted somewhere", and to the lead's question which kind: "Both". So there are two separate things: W2, a public page about Inky with made-up data only (this task), and W3, the user's own page reachable from anywhere after sign-in (later, not in this task).

Read: CLAUDE.md; BRIEF.md; README.md; .team/spec.md "Web page, first version (W1)" and how its sections are written; .team/web-design/ (the approved look); design/style.md; web/.

Write a section "Public page about Inky (W2)" for .team/spec.md, in the style of the W1 section and shorter:
- the goal, who reads it, what it says and shows; the look of design B with a made-up day; the words themselves, plain and honest: what Inky does today, what is planned and marked as not built, that it is not a service one can sign up for;
- what must never be on it: real names, addresses, numbers, calendar data, logs, keys, the user's email address, any link to a running Inky, any tracking, any request to another host;
- it is separate from the page in web/ that shows the user's real day: no code path by which real data could get into it, and a test for that;
- where it could be hosted: two or three free ways for static files, with what each makes public and what the user would have to do. Mark each statement about a hosting service that you did not check in official documentation as unchecked;
- nothing is published by us: publishing needs a separate yes and is done by the user or after that yes;
- acceptance criteria that can be checked, small tasks, and what is out of scope;
- blocking questions for the user, only those that change the work, each with a recommended answer.

Number on from the last R, A, T, U and Q numbers in .team/spec.md.
Write only the file /tmp/claude-0/s/910826812961/scratchpad/w2-spec/section.md. Do not change .team/ or anything else in the repository.
Report in under 200 words: the questions first, then what is uncertain.
