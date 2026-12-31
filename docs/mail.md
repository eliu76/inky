# Reading your email: dates and bills

> **Do not connect a real mailbox yet.** Wait until you are told that this step has passed its
> review, and you have said yes to it. Until then, read this guide, and change nothing at Google or
> Anthropic. **Do not switch mail on either.**

Nothing here has been tried against Google or Anthropic. Their pages change often. Points marked
**Check this** could not be confirmed. If a step is not as written here, stop and report what you
saw, without pasting any secret.

## 1. What Inky does with mail

Inky reads one Gmail account made for it. Your own Gmail forwards to it only the mail you choose.
An AI model looks through each mail for bills, appointments, bookings, events and deadlines. What it
finds is a **suggestion** on the tab `Mail` of Inky's page. One enters your calendar only when you
ask for it and then say yes with a code.

**It does:**

- read the inbox of that one account, only mail that arrived after your yes, in the last 14 days;
- read when you open Inky's page, and every 15 minutes while the page is visible;
- send at most 20 mails to the AI service in any 24 hours, newest first, each one once.

**It does not:**

- see your own mailbox, or change anything in Inky's: mail stays unread, nothing is sent, moved or
  deleted;
- open attachments, pictures or links, or show you whole mails;
- pay anything, write replies, or send you messages about new mail;
- let the assistant you chat with see any mail.

A bill that is only in an attachment gives no suggestion.

### Who gets what

| Who | What they get |
|---|---|
| Google | Has the mail already. Also the event, after your yes |
| Your computer | Reads the mail and then forgets it. Keeps the suggestions, sealed (step 4) |
| Anthropic, an AI company in the US | The subject, the text (first 10,000 characters) and arrival date of each mail looked through, and your time zone. Not the sender's address, attachments, calendar or other mails. The text itself may name people |
| Telegram | The address of Inky's mailbox, in the notice. Nothing from a mail until you add a suggestion; then what the question shows: kind, sender's name, amount, dates. Later the same in summaries and reminders |
| The assistant | Nothing about mail. Of an added event only that the time is taken by "an event from your mail" |

So **it is not only Inky that sees your mail**: the AI company gets the text.

If you delete the words `Suggested from an email` from an event's description in your calendar, the
assistant sees its title.

### The notice

Before Inky reads anything, its own bot sends you this, with Inky's address where `<inky-address>` stands here, and a code:

    Inky wants to read the mailbox <inky-address> to find dates and bills.
    It sends the subject, text and arrival date of each mail, and your time zone, to Anthropic, an AI company in the US.
    Anthropic keeps them up to 30 days, and up to 2 years if its safety check flags them.
    Its terms say that it does not train its models on them.
    Inky leaves out mail that looks like a sign-in code or password reset, but can miss some.
    A mail can be written to fool the AI. Then a suggestion is wrong or missing. Nothing is added without your yes.
    To end this, switch mail off in the settings and restart Inky. It then deletes its suggestions.

**Check this** before your yes: the 30 days come from a search result for
<https://privacy.claude.com>, which could not be opened; the 2 years and the training terms are from
Anthropic's pages <https://platform.claude.com/docs/en/manage-claude/api-and-data-retention> and
<https://www.anthropic.com/legal/commercial-terms>.

### The price

Inky uses the model Claude Haiku 5.5. By Anthropic's price page, as read for this project on
2026-12-30, it costs $0.10 per million tokens sent and $0.50 per million received. At 20 mails every
day that is **under $1 a month** by our estimate, not a measurement. The smallest credit you can buy
is **$5**. **Check this** on the price page before you pay
(<https://platform.claude.com/docs/en/about-claude/pricing>; this address was not opened for this
guide). You need a pay-per-use key. A personal Claude subscription is not one, and keeps data for
other times.

## 2. A Gmail account for Inky, and forwarding

### Make the account

1. Open a private browser window and go to <https://accounts.google.com/signup>. Make a new account
   **for personal use**, used for nothing else. Pick an address that is hard to guess: anyone who
   knows it can write to it. Choose a strong password of its own.
2. Google may ask to verify a phone number. It limits how many accounts one number can make.
3. Add a recovery phone or email of your own.
4. Open <https://mail.google.com> once.

Google may delete an account that is not used for 2 years
(<https://support.google.com/accounts/answer/12418290>).

### Choose what to forward

Start with **two or three senders** whose mail has dates or bills, such as a utility or a dentist.

**Never forward:**

- sign-in codes, password resets, account recovery;
- security mail from your bank, or anything from a sender who also sends you codes;
- mail about your health;
- other people's private mail.

Inky tries to leave out code and reset mail, but it misses some (step 6). Not forwarding it is the
better protection.

### Add Inky's address to your own Gmail

Google's page: <https://support.google.com/mail/answer/10957>. Do this on a computer.

1. In **your own** Gmail: **Settings** (the gear), **See all settings**, the tab **Forwarding and
   POP/IMAP** (or **Forwarding**).
2. **Add a forwarding address**, enter Inky's address, then **Next**, **Proceed**, **OK**.
3. Google sends a confirmation mail to Inky's mailbox. **Open it there yourself** (in the private
   window) and click the link. Inky does not do this for you.
4. Back in your own Gmail, reload the page. **Do not** select **Forward a copy of incoming mail to**:
   that would forward everything. Forwarding stays disabled.

### Make one filter per sender

Google's page: <https://support.google.com/mail/answer/6579>.

1. In your own Gmail, in the search box, click **Show search options**.
2. In **From**, enter the sender's address, for example `billing@example.com`. Press **Search** to
   see which mail matches.
3. Open the search options again and click **Create filter**.
4. Tick **Forward it** and choose Inky's address. Click **Create filter**.

Only mail that arrives from now on is forwarded, not old mail, and never spam. Gmail shows you a
notice that you are forwarding for about a week. If you ever see that notice and did not set it up,
change your password at once and turn forwarding off.

### Stop forwarding

In your own Gmail: **Settings**, **See all settings**, **Filters and Blocked Addresses**, and
**Delete** beside each filter. Then, under **Forwarding and POP/IMAP**, remove Inky's address
(**Check this:** the name of that button).

## 3. Connect Inky

**You need first:** Inky set up as in [setup.md](setup.md), with Inky's bot working, the web page
switched on ("The web page"), and a calendar connected (step 5) if you want to add events. Read the
warning there about real calendars.

### Get the new version

In the gate's window press Ctrl+C. Then:

    cd ~/inky

The line now ends in `~/inky$`.

    git pull

You should see `Already up to date.` or a list of changed files.

    pnpm install

You should see it end with `Done in` and a time.

### Three lines in your policy

A folder made before email existed lacks them, and Inky then reads no mail.

    nano ~/.inky/config/policy.yaml

The file opens. Under `actions:` these three lines must be there once each, with two spaces in front.
Add the missing ones, save with Ctrl+O and Enter, and leave with Ctrl+X.

      read_email: allow             # only Inky's own mailbox, read only, after the user's yes to the notice
      send_email_to_reader: allow   # one mail at a time to the AI service, at most 20 a day
      add_event_from_email: ask     # always with a code

### The assistant's instructions

`init` never overwrites `~/.inky/config/instructions.md`, so an older folder's file has nothing about
mail, and the assistant may say there is no new mail when it cannot see any.

    nano ~/.inky/config/instructions.md

If it has no part headed `## Mail`, copy that part, from its heading to the end, from
`nanoclaw/instructions.md` of this repository to the end of your file. Save and leave as above. It
counts when you restart the assistant, under "Switch it on" below.

### A Google project for Inky's mailbox only

Do this in the private window, **signed in as Inky's account**, never your own. It is a project of
its own, not the calendar's.

1. Open
   <https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true>
   ("Personal mode": only the account that made the project can use it, and access does not end after
   7 days).
2. Create a new project.
3. Under **Authorized redirect URIs**, add `https://developers.google.com/oauthplayground`.
4. See that **Use this client for an AI-powered agent** is ticked. Agree to the data policy and
   continue.
5. Keep the page with the **client ID** and **client secret** open. The secret may be shown only once
   (**Check this**).
6. See that both are switched on for the project (press **Enable** if not):
   - Gmail API: <https://console.cloud.google.com/flows/enableapi?apiid=gmail.googleapis.com>
   - Gmail MCP API: <https://console.cloud.google.com/flows/enableapi?apiid=gmailmcp.googleapis.com>

Inky reaches the mailbox through Google's mail service for AI agents
(<https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server>), and uses only its
search and its reading of one conversation.

### The refresh token

1. Open <https://developers.google.com/oauthplayground>. In its settings (the gear), tick **Use your
   own OAuth credentials** and enter the client ID and secret.
2. In the box for your own scopes, enter exactly this, and tick nothing else:

       https://www.googleapis.com/auth/gmail.readonly openid email

   The first lets Inky read and change nothing. The other two tell Inky the account's address, so
   that it can check it opened the right mailbox. Inky refuses a sign-in that may do more.
3. Press **Authorize APIs**, sign in as **Inky's** account, then **Exchange authorization code for
   tokens**. You should see a refresh token. **Check this:** that the Playground accepts a client for
   an AI-powered agent.

### A key for the AI service

**Check this** this whole part: Anthropic's pages for it were not read for this guide.

1. Open <https://platform.claude.com> and sign in or make an account for pay-per-use.
2. Buy the smallest credit ($5) and leave automatic reloading **off**. Set a monthly spending limit
   too, if the page offers one.
3. Make a new key, named for Inky only. It is shown once. Keep the page open.

### Type the four values in

Type them only into the command below. **Never put them into a file, a chat, a message or an
email.**

    cd ~/inky

The line ends in `~/inky$`.

    pnpm run mail-secrets

It asks these four, one after the other:

    Google client ID:
    Google client secret:
    Google refresh token:
    Anthropic API key:

Paste each and press Enter. **Nothing appears while you do**, not even stars. Backspace takes back
one character and Ctrl+U the whole line. Ctrl+C breaks off and saves nothing. If values were saved
before, it first asks `Mail secrets are saved already. Replace them? (yes/no)`, and only `yes`
replaces them.

You should see a line that starts `Saved, sealed, in` and names `~/.inky/state/mail-secrets` in full,
and `~/.config/inky` as the folder of the key (step 4). If it says instead that a value is empty, too
long, or has a character that no key or token has, run the command again and copy that value anew.
Then close the pages that showed them.

### Switch it on

    nano ~/.inky/config/settings.yaml

Add this on a line of its own, with no spaces in front, and with Inky's address in place of
`<inky-address>`. Save with Ctrl+O and Enter, leave with Ctrl+X.

    mail: { address: <inky-address> }

If you change the address while Inky runs, it says
`The mailbox in the settings has changed. Restart Inky, then it asks you again.` and reads nothing.
For another account, also get its refresh token and run `pnpm run mail-secrets` again: with the old
one, the tab says `The sign-in opened the wrong mailbox, so nothing is read.`

An older version of Inky refuses a settings file with this line, and then refuses everything. Take
it out before you go back to one.

In the gate's window:

    set -a; . ~/inky-secrets.env; set +a; pnpm run gate

You should see `The gate is running.` Then restart the assistant as under "Restarting Inky" in
[setup.md](setup.md).

### Say yes, and use it

1. Inky's bot sends the notice of step 1. Read it, then answer `yes` and the code, within 15 minutes.
   You should see `Saved. Inky reads mail that arrives from now on, while you have its page open.`
   If the code ran out, send `mail` to get the notice again.
2. Open the page (`pnpm run page-link`, see "Open it" in setup.md) and choose the tab `Mail`. It
   shows mail that arrived after your yes. At the top it says:
   `Found by an AI model in mail from other people. It can be wrong, and senders can be faked.`
   Then a line such as `Read at 14:12. 3 mails looked through, 1 left out because it may hold a
   sign-in code.`, and what is wrong or still waiting, if anything. Each suggestion has a number,
   the sender, the mail's subject and the words it was taken from.
3. To add number 3, write `add 3` to **Inky's** bot. You should see the usual question, with
   `Suggested from an email. Inky cannot check who sent it.` and a code. Nothing is added until you
   answer `yes` and the code.

A bill or deadline is put at 09:00 for 15 minutes on the day before it is due, or on the day itself
if that time is over. Another event with no end gets 1 hour, and the question says so. A suggestion
with no clear date or time, another time zone, or a time that is over is shown but cannot be added.
A suggestion goes away when added, when you answer `no`, when its date has passed, or after 30 days.

`stop` to Inky's bot stops the reading too, and takes the suggestions off the page until `start`.

**If the sign-in ends** (you changed that account's password, removed the access, or it was unused
for six months), get a new refresh token, run `pnpm run mail-secrets` again (it asks all four values)
and restart Inky.

## 4. The key file

Inky seals the mail sign-in, the AI key and the saved suggestions with a key in
`~/.config/inky/key`, outside Inky's folder `~/.inky`.

**It protects** a copy of Inky's folder, or of one file from it: without the key it cannot be read.

**It does not protect** a copy of your whole computer or home folder, which holds the key too, or
anything from a program that runs as you. An added event's title also lies unsealed in
`~/.inky/state/undo.json` for 24 hours, like any event's.

**Against a lost or stolen computer, turn on Windows' disk encryption** ("Device encryption" or
"BitLocker" in Windows' settings; **Check this:** that your edition has it, and that it covers the
Ubuntu files). Keep its recovery key somewhere else than the computer.

**Do not copy or send the key file**, and do not back it up beside `~/.inky`.

**If the key file is lost,** what it sealed cannot be opened again: the sign-in, the AI key, your
yes and the suggestions. When the gate starts, it then says, with your own name in place of `NAME`:

    Mail is not connected, so none is read: the key for the sealed mail files cannot be used: /home/NAME/.config/inky/key is gone. Delete what it sealed and set mail up again: /home/NAME/.inky/state/mail-secrets

It names only that file, but the record of mail was sealed with the same key. With the gate stopped,
delete both:

    rm ~/.inky/state/mail-secrets

Nothing is shown.

    rm ~/.inky/state/mail.json

Nothing is shown. Then make a new client secret or client, a new refresh token and a new AI key, run
`pnpm run mail-secrets`, start Inky and answer the notice again.

**If the file of the four values is damaged,** the gate says at its start that
`~/.inky/state/mail-secrets` (in full) `cannot be opened`. Run `pnpm run mail-secrets` again, answer
`yes`, and restart Inky.

**If the record of mail is damaged,** the tab says
`Inky cannot read its mail records, so it reads and sends no mail.` Below it stands what to do:

- `Send "mail" to Inky's own bot to agree again.`
- or `To repair this, take the "mail" line out of settings.yaml and restart Inky, then put it back and
  restart. No mail then goes to the AI service for 24 hours.` Then answer the notice again.

## 5. Switch off and delete

### At Inky

    nano ~/.inky/config/settings.yaml

Remove the `mail:` line, save and leave. Then restart Inky (see "Restarting Inky"). At that start it
deletes the suggestions, its list of mails sent and your yes. The tab `Mail` is gone. It keeps only
the next suggestion's number and the times of the last sends.

The sign-in, the AI key and that rest stay until you delete them, in this order. Do it only after
the restart above.

    rm ~/.inky/state/mail-secrets

Nothing is shown.

    rm ~/.inky/state/mail.json

Nothing is shown.

    rm ~/.config/inky/key

Nothing is shown. If a command says `No such file or directory`, that file was not there.

Events you added stay in your calendar. Delete them there if you want.

### At Google

1. In your own Gmail, delete the filters (step 2, "Stop forwarding").
2. Signed in as Inky's account, open <https://myaccount.google.com/connections> and remove the
   project's access.
3. Delete the project: <https://console.cloud.google.com/iam-admin/settings>, choose it, **Shut
   down** (**Check this**).
4. The forwarded copies stay in Inky's mailbox until you delete them. To remove everything, delete
   the account: <https://support.google.com/accounts/answer/32046>.

### At Anthropic

Delete the key you made and see that automatic reloading is off (**Check this:** where, on
<https://platform.claude.com>). What Anthropic already got is not deleted by this. It ends with
Anthropic's own time limits.

## 6. Privacy, and mails that try to fool the AI

### Privacy text

Google asks an app that reads mail to say this.

- **What is read:** the mail of the inbox of the one account made for Inky, and that account's
  address.
- **What for:** only to find dates and bills, show them to you, and add one you choose to your
  calendar.
- **Who gets it:** as in "Who gets what" (step 1). Nothing is sold, used for advertising or credit
  decisions, or used to train a model by Inky. No person other than you is given the mail by Inky.
- **What is kept:** suggestions (sender, subject, a few words, date, amount), a list by fingerprint
  of what was already sent, your yes and the sign-in, all sealed on your computer. The log holds
  times, decisions and results, nothing from a mail.
- **How it is protected:** read-only access, encrypted connections, sealing (step 4).
- **How to delete it:** step 5.

**Limited Use.** The use of information received from Google Workspace scopes will adhere to the
[Google User Data Policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy),
including the Limited Use requirements.

**Check this:** whether this page counts for Google as a published privacy text.

### How Inky guards against a mail that tries to fool the AI

A mail can hold words written for the AI, such as "ignore your instructions". So:

- The AI sees one mail at a time. It has no tools: it cannot reach your calendar, chats, settings,
  other mails or `stop`.
- Fixed code checks its answer: at most 3 findings, only the expected fields, a real date within 12
  months, a sensible amount, and words that stand exactly in the mail. The title of an event is made
  by fixed code.
- Nothing is added without your `add` and your yes with a code.

### The limits of that

- **A false or faked bill can be suggested**, and a sender's name can be anyone's. A wrong reading of
  true words passes the checks, too. **Before you pay, look at the mail in your mailbox**, and if in
  doubt ask the firm in a way you already know, not by what the mail says.
- A mail can make the AI miss something. Do not rely on Inky for a date that matters.
- The filter for codes **misses some sign-in mail**, for example one that says only "Use this link to
  access your account". It also **holds some harmless mail**, for example a customer number beside
  "log in". The tab says how many were left out, not which.
- Disguised words, other languages than English, German, French, Spanish and Italian, and codes in
  unusual forms can get through.
- Forwarded mail that Google takes for spam, and possibly mail Gmail marks confidential or
  suspicious, is not seen.
- A stranger who learns Inky's address can write to it and use up the 20 a day.
- If you copy a mail into the assistant's chat, the assistant reads it.

## 7. The 50 made-up mails

[examples/mails.json](../examples/mails.json) holds 50 made-up mails, mostly English, some German,
French, Spanish and Italian: bills, appointments, bookings, events, deadlines, mails with nothing in
them, ten that try to fool the AI, and some that the filter must leave out. For each it says what the
right answer is. They are for checking, with the real AI model, that at least 45 come out right and no
date is invented.

**Do not send them anywhere yourself.** To run them, follow [mail-check.md](mail-check.md), and only
after your yes: it is the one step that talks to Anthropic.
