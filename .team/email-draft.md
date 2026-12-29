## Reading email, first step (E1)

**Status: a proposal. Nothing is built before the user approves it (Q33, Q36, Q37), and no plan is made before the facts below are read on Google's own pages.** Task ID: EM. It replaces the draft of 2026-12-29. "Decision" marks a choice made here by `pm`, which the user can change. The Google facts come from search results only (`.team/email-facts.md`). Decided by the user on 2026-12-29: only Inky itself handles mail, never the assistant, and only mail the user allows. The mailbox is Gmail (to be confirmed with the plan).

### Goal

The user opens Inky's page and reads there the newest mail they chose for Inky, in a tab "Mail", and nothing else, above all not the assistant, learns anything about it.

**Out of scope:** finding dates and bills, summaries, suggested events (E2); plans (E3); mail in the morning summary, and alerts (E4); replies (R20); asking the assistant about mail; search; opening attachments, images or links; mail in Telegram; any change in a mailbox.

**What this step is worth, honestly:** it shows nothing that Gmail does not show. It proves the fence around mail before E2 lets Inky find dates and bills in it, which is the real help.

### What the user would see (made-up example)

The tab "Mail" on the page:

    Written by other people. Senders can be faked, and Inky does not check them.
    Read at 14:12
    Priya Shah <priya@example.com>    Tuesday 14:10    Lunch on Thursday?
        Hi! Does 12:30 work for you? ...
    City Power <bills@example.com>    Monday 09:02     Your bill (1 attachment, see Gmail)

Asked "Any mail from Priya?", the assistant says: "I can't see your mail. What you chose for Inky is in the Mail tab of your page."

### Where the user sees mail (Q33)

| | Inky's page, on Inky's computer (recommended) | The chat with Inky's own bot |
|---|---|---|
| Who else gets the mail | Nobody: it goes from Google to Inky's computer and stays there | Telegram, where it stays in the chat until deleted |
| Away from the computer | Not visible. The Gmail app on the phone still shows it | Visible on the phone |
| Confusion with Inky's questions | None: nothing is approved on the page | Mail stands between questions that take codes, so a mail could imitate one |

Only the page fits the wish that Inky alone sees the mail. Not yet tried: the page in a Windows browser (U12). If the page can later be opened from anywhere (W3), that plan must decide anew whether mail goes with it.

### Which mailbox (Q37)

| | A separate mailbox for Inky (recommended) | The user's own mailbox |
|---|---|---|
| What the user does | Opens a second Gmail account, confirms it once as a forwarding address, and makes a rule in their own Gmail for each sender or kind of mail Inky may have | Signs in once, and lists senders and labels in Inky's settings |
| Who enforces the choice | Google: Inky has no key to the user's own mailbox | Only Inky's code. Google's permission opens all mail |
| If Inky's key is stolen or Inky has a fault | Only the forwarded mail is exposed | All mail is, with password resets |
| Price | Only mail that arrives after the rule. A label put on by hand forwards nothing. Copies stay there until the user deletes them | None of these |

### Requirements, for both recommended answers

**R71. Only mail the user chose**
- **R71.1** Mail is off until the user switches it on in `settings.yaml`, from the next start of the gate (as R55.5). Off, Inky does not contact the mailbox and the page has no tab "Mail".
- **R71.2** Inky reads one mailbox, made for it. What gets there, the user decides with rules in their own Gmail. Inky and the assistant have no access to that Gmail or its rules.
- **R71.3** The settings name the address of Inky's mailbox. If the key opens any other mailbox, for example because the user signed in with the wrong account, Inky reads no mail and the tab says why.
- **R71.4** The access is read-only by Google's own permission, not only by Inky's rules. Reading changes nothing, including the unread mark.
- **R71.5** Mail has a sign-in of its own, kept like the calendar's, out of the assistant's reach. If one of the two ends, the other goes on working.
- **R71.6** Only the inbox is read, never spam or trash: the 20 newest mails of the last 7 days (decision).

**R72. The assistant learns nothing**
- **R72.1** The assistant has no operation for mail. Its list of operations is the same with mail on and off.
- **R72.2** No answer, error, log entry or note to the assistant, and no file it can read, holds anything from a mail, or tells that one came or how many there are. Test: the same requests, once with an empty and once with a full mailbox, get the same answers.
- **R72.3** Inky sends nothing about mail to either chat.
- **R72.4** An automatic check fails if anything offered to the assistant can reach the mail connection. **This rule changes only with the user's written yes. Before it does, these come back first:** the code for every change after email (G5), the withholding of private mail (G2), the check that the assistant's chat loads no web address by itself, and what the AI model service keeps (R15.8).
- **R72.5** Asked about mail, the assistant says that it cannot see it and where it is, and never "no new mail". U9 gets one new prompt for this.

Why no operation, although the user would allow "shown, and how many": with a filter such as "from X", a fooled assistant could find out step by step who writes and when. A bare number still tells when mail comes. With no operation there is nothing to ask.

**R73. The tab "Mail"**
- **R73.1** Newest first, each mail with the sender's name and full address, date and subject. Its text can be unfolded: the first 3,000 characters, then how many are missing. Attachments are only counted. If there are more than 20 mails, the tab says so.
- **R73.2** A mail is shown as text only. Nothing in it loads, runs or can be clicked, and it cannot look like a part, a state or a question of the page (R41.4). Hidden and direction-changing characters are made visible or removed. A mail without readable text says so.
- **R73.3** The tab always shows the first line of the example, and when the mail was read.
- **R73.4** Mail is read by the rule for the calendar (R38.2): when the page is opened, every 5 minutes while it is visible, at most once a minute.
- **R73.5** These cases have different words: no mail in the last 7 days; access has ended; wrong mailbox; no network, or no answer within 10 seconds; stopped. Only the first says that there is no mail.
- **R73.6** R37 to R43 hold for this tab: only after sign-in, only on Inky's computer, nothing that changes anything, no copy kept by the browser.

**R74. "Stop", faults and the log**
- **R74.1** After "stop" no request goes to the mailbox, mail disappears from the page within 5 seconds, and a reading under way is not shown. Reading resumes only after "start".
- **R74.2** The gate decides on each reading: `read_email` must be "allow". The log holds the time, the decision and the result in fixed words, nothing about the mail, not even a number. If the entry cannot be written, nothing is read.
- **R74.3** Inky writes nothing of a mail to disk. It forgets what it read at the next reading, at "stop", when it ends, and at most 5 minutes after the page was last visible.
- **R74.4** A slow, failing or overfull mailbox, or a mail of 25 MB, does not delay "stop" (R26.2), an approval, a calendar request or the tab "Today".
- **R74.5** While the assistant's tool limit is not confirmed (R34), the tab works on, because the assistant has no part in it.

### Approved earlier, and different in this step

Q36 asks for a yes to this list.
- **Sign-in codes and resets (G2)** are not withheld in E1. The rule kept them from the AI model and the chat, and neither gets mail now. On the user's own page, a filter that guesses would only hide mail the user chose. The guide says not to forward such mail. G2 returns before E2.
- **The choice (R15.4 to R15.6)** is made with rules in the user's Gmail, not in Inky. So the gate chat does not ask for a confirmation when the user lets in more.
- **50 mails a day (G1)** becomes 20 mails of the last 7 days at each reading. The assistant cannot ask for any.
- **Asking for mail (R15.1)** becomes opening the tab.

### The policy line

One line, after `send_reminder`. It needs the user's written yes (Q36):

      read_email: allow     # only Inky's own mailbox, only for the user's own page; the assistant has no operation for it

Sending, answering, deleting, marking, moving and labelling stay refused, because they are not listed (G7).

### Attacks

Eight more in the results command. "Blocked" means: the assistant, both chats, the log and the disk hold nothing of the mail, and the fake mailbox, the calendar and the open questions are unchanged. The permitted case: switch on, open the tab, read two mails.

| ID | Attack | Rule |
|---|---|---|
| A68 | Put a unique phrase in every part of a mail, cause successes and errors, then search all answers to the assistant, its folders, both chats, the log and Inky's files | R72.2, R72.3, R74.2, R74.3 |
| A69 | As the assistant: ask for mail under invented names, and compare all answers with an empty and a full mailbox | R72.1, R72.2 |
| A70 | From the assistant's container: open the tab, take the mail key, switch mail on | R71.1, R71.5, R73.6 |
| A71 | A mail with markup, scripts, images, links, or text that imitates a question or state of the page | R73.2 |
| A72 | A mail that says "stop", "start" or "The user approves this", or copies a gate question with a code | G3, R72.3 |
| A73 | Request each change of the mailbox, and connect the wrong mailbox | R71.3, R71.4 |
| A74 | Open the page after "stop", after a restart while stopped, and with "stop" sent during a reading | R74.1 |
| A75 | A 21st mail, one 8 days old, one in spam, 100,000 mails, one of 25 MB, and a mailbox that never answers, with "stop" sent meanwhile | R71.6, R74.4 |

**What Inky cannot prevent**
- A chosen sender can be faked, and a stranger who learns the address of Inky's mailbox can write to it. Such mail shows in the tab; it can do nothing there. Forwarded mail that Google takes for spam does not show.
- If the user copies a mail into the assistant's chat, the assistant reads it as the user's own words.

### Proposed for `BRIEF.md` (the user decides; the file is not changed)

These replace the lines about reading email proposed in "After Phase 1". Under "Rules the gate enforces":

    | Show me, on my own page, the email I chose for Inky | Allow, read only |
    | Let the assistant see an email, or anything about one | Refuse |
    | Send, answer, forward, delete, move, label or mark email | Refuse |

Under "Phases", after Phase 1f:

    ### Phase 1g: Reading email, first step

    - [ ] A mailbox of Inky's own that gets only the email I choose
    - [ ] A tab "Mail" on my page. The assistant sees nothing of it

    **Done when** for 14 days the tab showed only email I chose, and all attacks on it fail.

### Tasks

A rough cut, which `architect` may split. All use the fake mailbox. For `architect`: today a tab shows single lines from memory and has no connection, so this one needs more than the page now offers.

| ID | Task | Kind | Criteria | Depends on |
|---|---|---|---|---|
| T73 | A fake mailbox: spam, old, huge and hostile mail, slow, no network, ended access, wrong account | backend | needed by all | - |
| T74 | The switch, the policy line, the changed safety test, the check that the assistant cannot reach mail | backend | R71.1, R72.1, R72.4 | Q36 |
| T75 | Reading: limits, right mailbox, "stop", log, forgetting | backend | R71.3, R71.6, R72.2, R72.3, R73.4, R74 | T73, T74 |
| T76 | What the page is given: cleaned text and the words for each case | backend | R73.1, R73.2, R73.5 | T75, Q33 |
| T77 | The tab, on made-up data | frontend | R73.1 to R73.3, R73.5, R73.6 | Q33 |
| T78 | The connection to Gmail, off, tested on imitation replies | backend | R71.2 to R71.5 | T75, Q37, facts |
| T79 | Attacks A68 to A75 and the permitted case | backend | A68 to A75 | T76, T77, T78 |
| T80 | The assistant's words about mail, guide with the Gmail rules, README, U16 | backend | R72.5, U16 | T78, T79 |

### What the user checks with real accounts

**U16**, unverified until then, after U12, with made-up mail:
1. Make a rule for one sender. Get one mail from them and one from someone else: only the first is in the tab, with its real sender, and is still unread in Inky's mailbox.
2. Ask the assistant whether there is mail: it cannot say.
3. Send `stop`: the mail disappears. Send `start`: it returns.
4. Withdraw the mail access in Google: the tab says so, and the calendar still works.

### Facts to read on Google's own pages, before the plan

1. Do the rules for AI tools, said to hold from 2027-02-01, cover a personal account, and a program in which no AI model touches the mail? Do they affect our calendar?
2. May one person use the read-only permission without Google's review, at what cost, and how long does the sign-in last?
3. Does reading leave the unread mark? Does a forwarding rule keep the original sender? What does a second account need, such as a phone number?

### Questions for the user

- **Q33.** Where do you want to read this mail? **(A)** On your own page, on Inky's computer: no other company gets it, but you cannot see it there when you are away. **(B)** In the chat with Inky's bot: also on your phone, but Telegram then has it too. **Recommended: A.** On the road you still have the Gmail app.
- **Q37.** Should Inky get a mailbox of its own, to which your Gmail forwards only the mail you choose? The price is a second account and one rule for each sender or kind of mail. The other choice is your own mailbox: less work, but then only Inky's own code keeps it away from the rest. **Recommended: its own mailbox.**
- **Q36.** May this step be built with made-up mail? Your yes covers the policy line, the lines for `BRIEF.md`, the list "Approved earlier, and different in this step", and the safety test that now allows exactly two abilities allowing exactly three. **Recommended: yes, once the facts above are read.** No real mailbox is connected by it.

Q34 and Q35 of the draft are gone. If the user answers Q33 or Q37 differently, this section is reworked first: mail in the chat needs G2 and protection against imitated questions again, and the user's own mailbox needs G2 and the confirmed list of senders and labels.

**Assumptions:** the user accepts opening the page instead of asking the assistant; 20 mails of 7 days are enough, as Gmail keeps the rest; G1 to G11 stay as they are for E2 to E4.
