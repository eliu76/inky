Review of the first round of reading email, on the branch: T92 (fakes, src/mail/types.ts), T93 (seams of the gate, switch, notice, store; policy.yaml, BRIEF.md), T94 (held, findings, title). Requirements: R71 to R78 in .team/spec.md as far as these parts reach (R71.1, R71.5, R72, R73.2, R74, R76.1); plan section 18. Not there yet, so not a finding: rounds, suggestions and tab (T96), the calendar's side (T97), real connections and sealing (T95), attacks A75 to A85 (T99). T94b already repairs: codes beside "log in", currency signs that contradict, "million", the doubled `Draft`.
Look hardest at:
1. Mail off or no yes: is anything different, read, kept, or said? Is an older policy.yaml still good with mail off, and mail refused with it on?
2. The yes: can anything but the user's typed message with the code give it? Restart, "stop", 15 minutes, another address, another notice, a policy changed between question and yes, two questions at once.
3. src/gate/own-calls.ts and gate.ts: can a block write without the gate through the new ways (`typed`, `begin`, `look`, `adds`, `settled`)? Does an error or a hanging block take the chat, "stop" or the end of the process with it?
4. mail.json: damaged, cut off, key lost, no room on the disk; what stands in plain text.
5. policy.yaml and BRIEF.md word for word as the spec's approved lines; no existing test weaker.
Run only against fakes. Run the four commands. FAIL only for faults possible in normal use or a broken rule of the user; rare ones separately. Per finding: file, line, how, effect. Change nothing. Under 250 words.
