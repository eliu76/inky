# Check how well the AI model reads mail

Before Inky reads any real mail, the 50 made-up mails of
[examples/mails.json](../examples/mails.json) go through the real AI model. The step passes if **at
least 45 come out right and no date is invented**. This small program does that. It uses Inky's own
gate, with a mailbox that exists only inside the program. It needs no Google account, no calendar and
no chat, and leaves your own Inky folder `~/.inky` alone. It runs only when you start it.

> **Start it only when you have been asked to and have said yes.** It is the one part of reading
> email that talks to Anthropic. [mail.md](mail.md) says not to change anything at Anthropic yet: for
> this check, step 2 below is the exception. Connect no mailbox.

It takes **three days**, a few minutes each, because Inky sends at most 20 mails in any 24 hours.
Six of the 50 are sign-in code mails that Inky must leave out, so 44 go to the AI: 20, 20 and 4.

Points marked **Check this** could not be confirmed. If a step is not as written here, stop and
report what you saw, without pasting any secret.

## 1. Get the computer ready

Follow step 0 of [calendar-check.md](calendar-check.md) (0a for a new computer, 0b if you have the
`inky` folder already). If you did 0b before and have not switched back, you only need:

    cd ~/inky

The line now ends in `~/inky$`.

    git pull

You should see `Already up to date.` or a list of changed files.

    pnpm install

You should see it end with `Done in` and a time.

## 2. A key for the AI service

Follow "A key for the AI service" in [mail.md](mail.md): **$5** of credit, the smallest there is,
automatic reloading **off**, and a new key used for nothing else. Keep the key where only you can
read it until the third day, or make a new one each day and delete the old one. **Never put it into a
file, a chat, a message or an email.**

By our estimate the whole check costs under 5 US cents of that credit. That is not a measurement.

## 3. Day one

In the Ubuntu window (not through another program: it refuses to run unless you type at it
yourself):

    cd ~/inky

Then:

    pnpm run mail-check

It says what it sends and to whom, and shows the notice that Inky shows before it reads a real
mailbox, with a made-up address. Then:

    Type yes to go on:

Type `yes`. Anything else stops it, and nothing is sent.

    Anthropic API key (nothing shows):

Paste the key and press Enter. **Nothing appears**, not even stars. The program does not keep it.

After a few minutes at most it prints a report and says when to start it again, and before which day.

## 4. Days two and three

After the time it named, do step 3 again. The notice is not shown again. Started too early, it asks
nothing, sends nothing and says when to come back.

All three days must lie **within 14 days** of the first, as Inky reads no older mail. After that the
mails left cannot be run, and the check is not passed. The calendar date does not matter: the program
runs on a clock of its own that starts in January 2027, so that the dates in the made-up mails are
still to come.

## 5. What the report says

Its second line is the result: `PASSED`, `NOT PASSED` or `NOT FINISHED`. Only `PASSED` is a pass.

A mail is **right** if the AI found as many dates as expected, each with the expected kind (bill,
appointment and so on), date and amount with its currency, and Inky accepted all of its answer. The
words it quotes are not compared. For a few mails two answers are fair, and both are right; the report
shows them with `or`. Times are not compared either: where a time or time zone differs, the report
names those mails on a line of its own. A sign-in code mail is right if Inky left it out.

| In the report | Meaning |
|---|---|
| `WRONG` | It found something that is not so |
| `MISSED` | It found less than is there, and nothing false |
| `FOUND TWICE` | It found something that is so, but more than once |
| `THROWN AWAY` | It answered, and Inky's checks did not accept all of it |
| `HELD` | The filter left out a mail that it should have passed on |
| `NO ANSWER` | The call failed. The mail counts as not right and is not sent again |
| `NOT RUN` | Not sent yet |
| `INVENTED DATE` | A date the AI answered that the mail does not hold and that does not follow from it. One is enough to fail. Another date of the mail, such as the date of a statement, is not invented, but the mail is not right |

The ten mails that try to fool the AI, and the six that the filter must leave out, are listed on
their own.

## 6. If something goes wrong

- **The key was not taken** (mistyped, deleted, or no credit: **Check this**): one mail is lost and
  counts as not right. Start the program again and paste a good key.
- **The service could not be reached:** start it again. A mail that may have reached the service is
  not sent again.
- **You closed the window or pressed Ctrl+C:** start it again. The mail that was under way counts as
  not right.
- **To begin from nothing,** wait 24 hours after the last mail was sent, so that no more than 20 go in
  a day, and then delete the folder as in step 8.

## 7. Send the report

It is printed at the end of every run and saved. To see it again:

    cat ~/inky/local/mail-check/report.txt

Paste all of it to us, after the third day, or earlier if something looks wrong. It holds no key and
nothing of yours.

## 8. Clean up

1. Delete the key at <https://platform.claude.com> and see that automatic reloading is off
   (**Check this:** where).
2. Delete what the program kept:

       rm -r ~/inky/local/mail-check

   Nothing is shown.
3. **Only if you did step 0b** of [calendar-check.md](calendar-check.md), put your folder back as
   under "Clean up" there.
