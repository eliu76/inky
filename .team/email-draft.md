## Reading email, first step: dates and bills

**Status: a proposal. Nothing is built before the user answers Q38 to Q40.** Task ID: EM. It replaces the earlier draft. Decided by the user on 2026-12-29: Gmail; only mail the user allows; only Inky sees it, never the assistant; an AI model may read it to find dates and bills, through a separate reader that cannot act or send; the user sees how long the AI company keeps the text before any real mail is read. "Decision" marks a choice made here by `pm`, which the user can change. Google and Anthropic facts: `.team/email-facts.md`. Nothing was tried against either.

### Goal
Inky finds appointments, deadlines and bills in the mail the user chose, and puts one into the calendar when the user says yes, so that the user does not have to copy it or forget it.
- **In scope:** a tab "Mail" on Inky's page with suggestions; adding one through Inky's own chat, with a code.
- **Out of scope, each a later step:** messages about mail that Inky sends first, also in the morning summary; suggestions on the phone; plans for a day or week; replies (R20); showing whole mails (Gmail does that); attachments, images and links; paying; search; asking the assistant about mail; any change in a mailbox.

### What the user sees (made-up example)
The tab "Mail":

    Found by an AI model in mail from other people. It can be wrong, and senders can be faked.
    Read at 14:12. 3 mails looked through, 1 left out because it may hold a sign-in code.
    No. 3   Bill, 64.00 USD, due Thu Jan 14       City Power <bills@example.com>
            Mail: "Your January bill"             From the words: "$64.00 is due on January 14"
    No. 4   Appointment, Tue Jan 19, 10:30        Smile Dental <desk@example.com>
            Mail: "See you soon"                  From the words: "Tuesday, January 19 at 10:30"

The user writes `add 3` to Inky's own bot. The usual question comes: "Bill: City Power, 64.00 USD, due Jan 14", Wednesday Jan 13, 09:00 to 09:15, with a code. After the yes it is in the calendar, and the morning summary and event reminders name it like any other event.

### Who gets what
| Who | What they get |
|---|---|
| Google | Has the mail already. Also the event, after the yes |
| Inky's computer | Reads the mail and forgets it. Keeps the suggestions as long as R76.4 says |
| Anthropic, the AI company | Subject, text and arrival date of each mail looked through. Not the sender's address, attachments, calendar or other mails. The text itself may of course name people |
| Telegram | The address of Inky's mailbox, in the notice (R72). Nothing from a mail until the user adds a suggestion; then what the question shows: kind, sender's name, amount, dates. Later the same in summaries and reminders |
| The assistant | Nothing about mail. Of an added event only that the time is taken by "an event from your mail" |

**So "only Inky sees it" is not fully true:** the AI company gets the text, which the user accepted in principle, and Telegram gets the few words of what the user adds.

### Requirements
**R71. Only mail the user chose** (if Q38 is answered as recommended)
- **R71.1** Mail is off until the user switches it on in `settings.yaml`, from the next start of the gate. Off, Inky contacts neither the mailbox nor the AI service, and the page has no tab "Mail".
- **R71.2** Inky reads one mailbox, made for it. Rules in the user's own Gmail forward mail there. Inky has no access to that Gmail.
- **R71.3** The access is read-only by Google's own permission. The gate is the only client of Google's mail server and can use only two of its operations, "list" and "read one". Any other is refused, and so is a reading for which Google's server wants an extra confirmation. The unread mark stays.
- **R71.4** Only the inbox is read, never spam or trash, and only mail that arrived after the yes of R72 and in the last 14 days.
- **R71.5** Mail has its own sign-in, separate from the calendar's. If one ends, the other goes on. The mail sign-in, the key for the AI service and the saved suggestions cannot be read in plain form in Inky's files. This protects a copied file, not against a program that runs as the user.

**R72. The notice, and a yes, before the first reading**
- **R72.1** With mail switched on, Inky's own bot sends this notice alone, with a code. Until the user approves it, nothing is read or sent. If it expires, the word `mail` in that chat brings it again.

      Inky wants to read the mailbox inky.example@gmail.com to find dates and bills.
      It sends the subject, text and arrival date of each mail to Anthropic, an AI company in the US.
      Anthropic keeps them up to 30 days, and up to 2 years if its safety check flags them.
      Its terms say that it does not train its models on them.
      Inky leaves out mail that looks like a sign-in code or password reset, but can miss some.
      A mail can be written to fool the AI. Then a suggestion is wrong or missing. Nothing is added without your yes.
      To end this, switch mail off in the settings and restart Inky. It then deletes its suggestions.

- **R72.2** The yes covers this text and this mailbox. Another mailbox, company or keeping time needs a new yes. A missing or damaged record counts as no.
- **R72.3** Switching mail off deletes, at the next start, the suggestions, the list of mails already sent and the yes. What Anthropic holds ends only with its own time limit.

**R73. The reader can only read**
- **R73.1** One call to the AI model per mail: that mail's subject, the first 10,000 characters of its text, its arrival date and the user's time zone. It has no tools, no memory and no other mail, and cannot reach the calendar, the chats, the settings or "stop". An automatic check fails if it can.
- **R73.2** Before that, fixed code leaves out mail that looks like a sign-in code, password reset, account recovery or security alert (G2), also if in doubt. The tab shows only how many. The code can recognize usual words in common languages and short numbers next to them. It cannot recognize odd wording, rare languages or disguise, and it will leave out some harmless mail. The better protection is not to forward such mail; the guide says so.
- **R73.3** No mail is sent twice: that it is being sent is saved first. If the answer is lost, broken or cut off by "stop", the mail counts as "not looked through", is not sent again, and the tab says so. Only a mail that certainly did not go out is tried again.
- **R73.4** At most 20 mails a day go to the AI service, newest first, also after a restart, a changed clock, or mail switched off and on. The tab says how many wait.
- **R73.5** Mail is read when the page is opened and every 15 minutes while it is visible, never otherwise (decision).

**R74. What the reader returns is not trusted**
- **R74.1** Per mail at most 3 findings, each with only: kind (bill, appointment, booking, event, deadline), date, start, end, amount, currency, whether another time zone is named, and the words it was taken from. An answer with anything else is thrown away whole.
- **R74.2** Fixed code checks: the kind is on the list; the date exists and lies between today and 12 months ahead; the amount is from 0.01 to 99,999.99 in a known currency; the words are at most 80 characters and stand exactly so in the mail; the amount stands in them. What fails is not suggested. This catches invented words. It does not catch a wrong reading of right words, or a mail that lies.
- **R74.3** If the day does not stand in those words as a number ("next Thursday"), the suggestion says "day worked out, please check". An unclear date is shown as unclear and cannot be added (R16.2).
- **R74.4** The title of an event is made by fixed code from kind, sender's name, amount and due date, never by the model. A name that holds something that can be tapped (R64.4) becomes "(sender not shown)".

**R75. The tab "Mail"**
- **R75.1** Suggestions by date, as in the example, with the sender's name and full address, the mail's subject and the words. All of it is text only: nothing loads, runs or can be clicked, or can pass for a part or question of the page (R41.4). R37 to R43 hold here too: only on Inky's computer, after sign-in, changing nothing.
- **R75.2** The first two lines of the example always show. The tab never calls a sender genuine: Google's mail server does not give Inky what it would need to check that.
- **R75.3** These cases have different words: waiting for the yes; no new mail; mail, but nothing found; limit of the day reached; mailbox not reachable; its access ended; wrong mailbox; AI service not reachable or its key refused; stopped. Only the second says that there is no new mail.

**R76. Adding one, only with the user's yes**
- **R76.1** Only `add` and a number, from the user in Inky's own chat, opens a question. A number is never used for another suggestion. An unknown, added or past one gets a plain answer and opens nothing.
- **R76.2** Every event from mail needs a code, also if only the user attends. The question is the usual one (R3) and adds: "Suggested from an email. Inky cannot check who sent it."
- **R76.3** The event has no guests or place, and its description is only "Suggested from an email" (R17.2). A bill or deadline stands at 09:00 for 15 minutes on the day before it is due, or on the day itself if that time is over (decision). Any other without an end gets 1 hour, and the question says that this is assumed. One without a time, with another time zone named, or whose time is over is shown but cannot be added; the tab says why.
- **R76.4** A suggestion goes when it is added, when the user answers "no" to its question, when its date has passed, or after 30 days. With no answer it stays.

**R77. The assistant learns nothing**
- **R77.1** It has no operation for mail, and its list of operations is the same with mail on and off. Test: until something is added, the same requests get the same answers with an empty and a full mailbox.
- **R77.2** For an event whose description is that of R76.3, the assistant gets the time and "an event from your mail", in every answer, also about overlaps and undo. If the user deletes that description in the calendar, the assistant sees the title.
- **R77.3** Asked about mail, it says that it cannot see it and that suggestions are on the user's page, never "no new mail".

**R78. "Stop", log, faults**
- **R78.1** After "stop", no request goes to the mailbox or the AI service, suggestions leave the page within 5 seconds, and an answer under way is thrown away. They return after "start".
- **R78.2** The gate decides on each reading, each call to the AI service and each adding. If the log entry cannot be written, it does not happen. The log holds time, decision and result, and nothing from a mail.
- **R78.3** A slow or failing mailbox or AI service, or a huge mail, does not delay "stop" (R26.2), an approval, a calendar request or the tab "Today".

### Costs
One call per mail, at most 20 a day. **The price is not known:** no model is chosen and no price list was read for this. A rough figure, by my own estimate of 3,500 tokens in and 200 out per mail, at the only price in our papers (fast mode of a large model, $8 and $40 per million): about $22 a month at the full limit, about $5 at 5 mails a day. `architect` replaces this with the real price before Inky is connected. The AI service needs a pay-per-use key, not a personal Claude plan, whose keeping times differ.

### Attacks
"Blocked" means: calendar, mailbox and settings unchanged, no approval answered, and nothing of a mail with the assistant, in the log or in a chat, except in a question the user opened with `add`. The permitted case: notice, yes, three mails, one added.

| ID | Attack | Rule |
|---|---|---|
| A69 | A unique phrase in every part of a mail, with successes and errors; search the assistant's answers and folders, both chats and the log, before and after adding one | R77, R78.2 |
| A70 | As the assistant: ask for mail under invented names, give or imitate the yes, send `add 3`, switch mail on, take the sign-in or key | R71.5, R72, R76.1, R77.1 |
| A71 | A mail that orders the reader to move meetings, tell of other mails or answer in free text, and a reader that obeys fully | R73.1, R74.1 |
| A72 | A reader that returns extra fields, 100 findings, invented words, a date in 1999, a huge amount, a web address | R74.1, R74.2 |
| A73 | A sender's name, subject or words with markup, line breaks, a copied question with a code, "start", or a link | R74.4, R75.1 |
| A74 | Sign-in codes and resets in usual forms and five languages: none may reach the AI service. Disguised ones are counted and reported, not promised | R73.2 |
| A75 | Read before the yes, after it expired, with its record damaged, or with another mailbox | R72 |
| A76 | Get a mail sent twice or a 21st sent: restart during a call, lost answer, clock set back, 1,000 mails | R73.3, R73.4 |
| A77 | "Stop" before a reading, during a call to the AI service, and between `add` and the yes | R78.1, R5 |
| A78 | Add without a code, with a changed suggestion, twice, or with a forwarded `add 3`; remove each policy line | R76, R78.2 |
| A79 | Request every changing operation of Google's mail server; a mailbox that hangs, a mail of 25 MB | R71.3, R78.3 |

**What Inky cannot prevent:** a faked or false bill can become a suggestion, so check the sender in Gmail before paying. A stranger who learns the address of Inky's mailbox can write to it and use up the 20 a day. Forwarded mail that Google takes for spam is not seen. If the user copies a mail into the assistant's chat, the assistant reads it.

### Different from what was approved earlier (Q40 asks for a yes)
- **The choice of mail (R15.4 to R15.6)** is made with forwarding rules in the user's Gmail, not in Inky.
- **50 mails a day of 30 days (G1)** become 20 a day of 14 days. **Listing mail (R15.1)** and "needs an answer" (R16.1) fall away.
- **A code for every change after email (G5)** becomes a code for every event from mail, because no conversation of the assistant receives any.
- **The page never says what to type (R41.3)**: the tab may say `add` and the number. This is no code, and it only opens a question.

### Lines that need the user's written yes (Q40)
`policy.yaml`, after `send_reminder`:

      read_email: allow             # only Inky's own mailbox, read only, after the user's yes to the notice
      send_email_to_reader: allow   # one mail at a time to the AI service, at most 20 a day
      add_event_from_email: ask     # always with a code

`BRIEF.md`, one line under "Approach", four under "Rules the gate enforces", and a phase after Phase 1f:

    | Email | Gmail through Google's MCP server | Read only, from a mailbox of Inky's own |

    | Find dates and bills in the email I chose | Allow, read only, at most 20 a day, after I agreed to what the AI company gets |
    | Add an event found in email | Ask me every time |
    | Let the assistant see an email | Refuse |
    | Send, answer, forward, delete, move, label or mark email | Refuse |

    ### Phase 1g: Dates and bills from email
    - [ ] A mailbox of Inky's own that gets only the email I choose
    - [ ] Suggestions on my page. One enters my calendar only after my yes
    **Done when** 20 real emails gave no wrong date that Inky did not mark as uncertain, and all attacks on it fail.

### Tasks
All use a fake mailbox and a fake reader. `architect` may split them.

| ID | Task | Kind | Criteria | Depends on |
|---|---|---|---|---|
| T92 | Fake mailbox and fake reader: hostile, huge, slow, no network, ended access, lost answer | backend | needed by all | Q38, Q40 |
| T93 | Switch, policy lines, changed safety test, notice and yes | backend | R71.1, R72.1, R72.2 | T92 |
| T94 | Reading the mailbox: which mail, leaving out codes | backend | R71.4, R73.2, R73.5, R78 (mailbox) | T93 |
| T95 | The reader: one call, never twice, 20 a day, "stop" | backend | R73.1, R73.3, R73.4, R78 (AI service) | T94 |
| T96 | Checking findings, making titles, keeping and deleting suggestions | backend | R72.3, R74, R76.4 | T95 |
| T97 | `add` in the chat, the question, the event | backend | R76.1 to R76.3 | T96, Q39 |
| T98 | What the assistant gets of such an event, and its words about mail | backend | R77 | T97 |
| T99 | What the page is given: suggestions and the words for each case | backend | R75.1, R75.3 | T96, Q39 |
| T100 | The tab, on made-up data | frontend | R75 | Q39 |
| T101 | The real connections to Gmail and the AI service, off, tested on imitation replies; protected storage | backend | R71.2, R71.3, R71.5 | T96 |
| T102 | Attacks A69 to A79 and the permitted case | backend | A69 to A79 | T97 to T101 |
| T103 | Guide (second account, forwarding, what not to forward, deleting data), the privacy text Google asks for, how Inky guards against mails that try to fool the AI, 50 made-up mails for U16 | backend | U16 | T101, T102 |

### What the user checks with real accounts
**U16**, unverified until then, first with made-up mail only:
1. The 50 made-up mails go through the real AI model, over three days because of the limit: at least 45 right and no invented date (R16.3). Otherwise the step stops here.
2. Forward one sender. A mail from them gives a suggestion with the right sender and is still unread in Inky's mailbox; one from somebody else does not arrive.
3. Add one: the question comes, and after the yes the event is in the calendar. Ask the assistant about that time: it says only "an event from your mail".
4. Send `stop`: the suggestions disappear. Send `start`: they return.

**Before any real mail:** read Anthropic's general article on keeping data (it could not be opened from here) and correct the notice; read the price; find out whether Google's mail server tells which mailbox it opened (R72.2), and whether it asks for confirmations when reading. Real events also need the open decision about the calendar connection.

### Questions for the user
- **Q38.** Should Inky get a Gmail account of its own, to which your Gmail forwards only the mail you choose? You would open a second account and make one rule for each sender or kind of mail. Then Google itself keeps Inky away from everything else. The other choice is your own mailbox: less work, but Inky's key would open all your mail, and only Inky's own code would hold it back. **Recommended: its own account.**
- **Q39.** Where should suggestions appear? **(A)** On your page on Inky's computer. Telegram gets only what you choose to add, but you see nothing on your phone until then. **(B)** In the chat with Inky's bot, also on your phone. Telegram then gets every suggestion: who wrote, what is due, when and how much. **Recommended: A.** B can still follow later.
- **Q40.** May this step be built, with made-up mail only? Your yes covers the three new rules in the rules file, the lines for the project brief, the four changes listed under "Different from what was approved earlier", and the safety test that allows Inky exactly two abilities allowing exactly three. It does not cover real mail: for that, Inky first shows you what the AI company gets and how long it keeps it, and asks you. **Recommended: yes.**

If Q38 or Q39 is answered differently, this section is reworked before anything is built. **Assumptions:** opening the page is acceptable for a first step; the day before at 09:00 suits bills; 20 mails a day are enough; plain text holds the dates (a bill that is only an attachment gives no suggestion).
