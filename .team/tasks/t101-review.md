Short review of T101 only: scripts/mail-check*.ts, docs/mail-check.md, examples/mails.json, tests/mail-check.test.ts, the script line in package.json. What was asked: .team/spec.md (U16, R16.3) and the start of docs/mail-check.md.
1. Can the report say PASSED, or a mail "right", though it was not seen to be right: failures, breaks, a second or third day, a clock changed, results.json or mail.json edited or cut off, findings of two mails mixed up?
2. Can it send anything but the 50 made-up mails, more than 20 in 24 hours, one twice, to anyone else, or without the gate, the notice and the "yes"? Does it touch ~/.inky, ~/.config/inky or the calendar?
3. The key: on the screen, in a file, error, log, report?
4. The 50 mails: is each expected answer right and the only fair one? Read all. Name those where a sensible model could answer otherwise and be called wrong.
5. The guide done by someone new to it.
Run it only against fakes/reader-api.ts on loopback, in a copy with its own local/. Set and check every folder variable before use; never write outside your own folder. Run the four commands. FAIL only for faults possible in normal use or a broken rule; rare ones separately. Per finding: file, line, how, effect. Change nothing. Under 300 words.
