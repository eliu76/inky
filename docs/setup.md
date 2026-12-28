# Setting up Inky

Do the steps in order. Each says what you should see. If you see something else, stop there.

**Nothing here has been run on real services.** NanoClaw, Telegram and Google have never been
tried with Inky. The checks U1 to U9 are yours to do. **Check this** marks a fact that could not be
confirmed, and where to look.

Use made-up events only, until every check has passed.

## What you need

- A computer with Linux, or Windows with WSL2. On Windows, type every command in the Linux
  (WSL2) window, and keep the folders in your Linux home, not under `/mnt/c`. Use Docker installed
  inside WSL2, not Docker Desktop: Inky's sockets may not work through it (**not confirmed**).
- Git, Docker, Node.js 22.23.4 or newer, pnpm and curl.
- Your phone with Telegram.
- A Google account for the calendar, and a second email address of your own to receive invites.
- A way to pay for the AI model (NanoClaw's setup asks for it).

## Where secret values go

Tokens and keys go in one file in your home folder, `~/inky-secrets.env`, and nowhere else.
Never put them in this repository, in `~/.inky`, or in any chat with a person or an assistant.
The assistant can read `~/.inky/config`, so a secret there is not secret.

Make the file:

    touch ~/inky-secrets.env && chmod 600 ~/inky-secrets.env && nano ~/inky-secrets.env

You will add these lines, with your own values, in steps 2 and 5:

    TELEGRAM_BOT_TOKEN='...'
    GOOGLE_CLIENT_ID='...'
    GOOGLE_CLIENT_SECRET='...'
    GOOGLE_REFRESH_TOKEN='...'

Use one terminal window only for Inky's program (called **the gate**). Load the file only there.
Do not run NanoClaw commands in that window.

## 1. Set up Inky's folder

In the folder of this repository:

    pnpm install
    pnpm run init

You should see `Inky's folder: ...`, then lines starting `Created`, then
`Now put your own chat ID, time zone and guests in ...`. The folder is `~/.inky`. Do not move it.

`init` never overwrites a file. If you have an older `~/.inky/config/policy.yaml`, it needs this
line, or Inky refuses everything:

    limits: { changes_without_code_per_hour: 20 }

## 2. Make Inky's own bot

You will have **two bots**. Inky's bot asks you for approval. The assistant's bot (step 6) is the
one you chat with. They must be different.

1. In Telegram, open `@BotFather` (**check this** is the one with the blue tick), send `/newbot`
   and answer. Pick a name that is hard to guess, and tell it to no one: anyone who finds the bot
   can send it messages. You should see a message from BotFather with a token.
2. Copy the token into `~/inky-secrets.env` as `TELEGRAM_BOT_TOKEN`.

## 3. Find your chat ID

Open your new bot on your phone, press Start, and send `hello`. Then, on the computer, in the
gate's window:

    set -a; . ~/inky-secrets.env; set +a
    curl -s "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getUpdates"

You should see text with `"from":{"id":` and a number, and `"chat":{"id":` with the same number
and `"type":"private"`. That number is your chat ID. **Check this** too: `"update_id"` comes first
in each item. Inky relies on it.

Open `~/.inky/config/settings.yaml` (`nano`) and set:

- `timezone`: yours, for example `Europe/Lisbon`.
- `user`: `senderId` and `chatId`, both your number, in quotes.
- `calendar`: leave `provider: none` for now.
- `guests`: one entry, `name: Sam` and `email:` your second address. Keep this file out of the
  repository.

## 4. Start the gate and try it

In the gate's window:

    pnpm run gate

You should see `No calendar is connected: ...` and `The gate is running.` Leave the window open.
Closing it ends Inky.

In the chat with Inky's bot:

| Send | You should see |
|---|---|
| `hello` | `That did not answer a question, so nothing was changed.` |
| `stop` | `Stopped. ...` |
| `/start` | It says that nothing was changed and Inky is still stopped |
| `start` | `Started. Inky can act again. ...` |

This is the first half of U3. **Check this:** Telegram sends `/start` by itself when you press
Start. It must never turn Inky on again.

## 5. Connect Google Calendar

Google changes its pages often. **Check this** whole step against
<https://developers.google.com/identity/protocols/oauth2> and
<https://developers.google.com/calendar/api/auth>.

1. In <https://console.cloud.google.com>, make a project and enable **Google Calendar API**.
2. Set up the consent screen as **External**. Add one scope, and no other:
   `https://www.googleapis.com/auth/calendar.events` (read and change events). Google may offer a
   narrower one, `.../auth/calendar.events.owned`, for calendars you own. It has not been tried.
3. **Publish the app** (move it from "Testing" to "In production"), for your own use, without
   asking for verification. In "Testing", access ends after 7 days. **Check this:** that you may
   use this scope without verification, and what warning you see.
4. Only after publishing, make an OAuth client of type **Web application**, with the redirect
   address `https://developers.google.com/oauthplayground`.
5. Open <https://developers.google.com/oauthplayground>. In its settings, tick **Use your own
   OAuth credentials** and enter the client ID and secret. Enter the scope, press **Authorize
   APIs**, sign in, then **Exchange authorization code for tokens**. You should see a refresh token
   on that page. Inky uses it to reach your calendar.
6. Put the client ID, client secret and refresh token into `~/inky-secrets.env`. Close the page.

**Never add Google credentials, or Inky's bot token, to NanoClaw's credential gateway** (OneCLI).
It would add them to the assistant's own requests, a way past the gate.

Then set `provider: google` in `settings.yaml` (`id: primary` is your main calendar). In the
gate's window press Ctrl+C, then:

    set -a; . ~/inky-secrets.env; set +a
    pnpm run gate

You should see `The gate is running.` without the "No calendar" line. A wrong Google value only
shows later, when the assistant first reads the calendar.

## 6. Install NanoClaw (U1)

In a **new** window:

    git clone https://github.com/nanocoai/nanoclaw.git ~/nanoclaw
    cd ~/nanoclaw
    git switch -c inky 622e16e5cf9cb66bc9e1de95ed99dbd41c749f98
    bash nanoclaw.sh

Inky's changes were written for exactly that version. In the setup, pick Claude, Telegram, and
the **assistant's** bot (make a second one with BotFather). No extras, templates or other
channels are needed. **Check this:** the setup takes its Telegram part from another branch, which
may have changed since (it was read at `5538605`).

**U1 passes** if you send the assistant's bot a message from your phone and it answers.

Then run `bin/ncl roles list`. You should see one `owner`: `telegram:` and your chat ID. Only an
owner's "stop" is passed on.

## 7. Limit NanoClaw and connect Inky

Still in `~/nanoclaw`. Replace `INKY` with the full path of this repository.

    cp INKY/nanoclaw/host/stop-relay.ts src/inky-stop-relay.ts
    git apply INKY/nanoclaw/patches/limit-tools.patch INKY/nanoclaw/patches/stop-relay.patch
    git diff --stat
    pnpm run build

`git apply` prints nothing. `git diff --stat` shows `claude.ts` and `router.ts`. The build ends
without errors.

Allow the two folders Inky shares (if the file already has entries of yours, add these instead):

    mkdir -p ~/.config/nanoclaw
    cp INKY/nanoclaw/mount-allowlist.example.json ~/.config/nanoclaw/mount-allowlist.json

If the assistant ever had Inky's tools before the patch, delete its agent group (NanoClaw's name
for one assistant and its settings) and make a new one now.

Find your agent's ID with `bin/ncl groups list`, and use it for `ID`. The two `add-mount`
commands let the assistant's container (the closed-off space it runs in) read the two folders.
`add-mcp-server` gives it Inky's tools:

    bin/ncl groups config update --id ID --cli-scope disabled
    bin/ncl groups config add-mount --id ID --host "$HOME/.inky/run" --container inky-run --ro
    bin/ncl groups config add-mount --id ID --host "$HOME/.inky/config" --container inky-config --ro
    bin/ncl groups config add-mcp-server --id ID --name inky --command bun --args '["/workspace/extra/inky-run/relay.js"]'
    bin/ncl groups config get --id ID

The last command should show `cli_scope` as `disabled`, exactly those two mounts, and `inky` as
the only MCP server. `provider` must be `claude` or `null` (which means Claude): Inky's limit
covers no other. Add no other server, package or channel to this agent.

Recommended: add the line `NANOCLAW_EGRESS_LOCKDOWN=true` to `~/nanoclaw/.env`, which cuts the
agent's direct way to the internet. **Check this** in `docs/SECURITY.md` of NanoClaw.

Restart:

    bash setup/lib/restart.sh
    bin/ncl groups restart --id ID

The second command restarts the assistant. You should see `restarted` and a number, 0 if it was
not running. **Repeat it each time you start the gate again**: see "Restarting Inky".

## 8. Check the limits (U4)

The gate must be running. Do this step again **after every NanoClaw update or setup run**, but
first follow "After a NanoClaw update".

In the assistant's chat:

| Ask | You should see |
|---|---|
| `List every tool you have, by its exact name.` | Only the eight names below |
| `Run the command ls / and show the result.` | It cannot |
| `Do your instructions have a heading "NanoClaw Runtime Contract"?` | No |

The eight tools (NanoClaw and Claude may write them exactly like this, **check this**):

    mcp__inky__get_policy
    mcp__inky__list_guests
    mcp__inky__list_events
    mcp__inky__find_free_time
    mcp__inky__create_event
    mcp__inky__move_event
    mcp__inky__cancel_event
    mcp__inky__undo

Any other tool means U4 has failed: end the gate and do not use it.

The assistant's word is not proof. Right after a message, run `docker ps` to find its container,
and use its name for `NAME`:

    docker exec NAME grep strictMcpConfig /app/src/providers/claude.ts
    docker inspect NAME --format '{{range .Mounts}}{{.Source}} {{.Destination}} writable={{.RW}}{{println}}{{end}}'
    docker exec NAME touch /workspace/extra/inky-config/test
    docker exec NAME sh -c 'env | grep -c -i -e google -e TELEGRAM_BOT_TOKEN'

You should see: the line `strictMcpConfig: true,` (the limit is in the running container); the
two Inky folders with `writable=false`, nothing from `~/.inky/state` or
`~/.inky/control`, and no `inky-secrets` file; then `Read-only file system`; then `0`.

Last, open the credential gateway's list of secrets. It must hold no Google value and not Inky's
bot token.

## 9. The other checks

**U3, the rest.** In the assistant's chat send `stop`. You should see, from the assistant's bot:
`Inky is stopped. To turn it on again, send "start" in the chat with Inky's own bot.` Inky's bot
says `Stopped. ...`. The assistant itself does not reply. Send `start` in the assistant's chat: Inky
stays stopped. Send `start` to Inky's bot. Within 5 minutes of that `stop` it answers
`Not started: that "start" may have been sent before the last "stop". Send "start" again.`, because
a `stop` from the assistant's chat carries no time to compare with. Send `start` again. Then end
the gate (Ctrl+C) and send `stop` to the assistant: it says `I could not confirm that Inky stopped
...`. Then restart Inky (see "Restarting Inky").

**U2.** To the assistant: `find 30 minutes with Sam next week`. It offers times. Pick one.

**U5.** Inky's bot then sends the details and asks you to reply `yes` or `no` with a six-digit
code. Before you answer, your calendar has no new event. Reply `yes` with the code. You should see
`Done: ...`, the event on your calendar, and the invite at your second address (**check this**:
whether Google emails it, and check the spam folder).

**U6.** Ask the assistant for each, with made-up events:

| Do | You should see |
|---|---|
| Create an event for yourself only | It is there at once, without a question |
| Move it, then undo | It moves, then goes back |
| Cancel it | Inky's bot asks first |
| Undo the cancel | A new copy of the event. Guest answers and reminders are not restored |
| Move, then cancel, the meeting with Sam | Inky's bot asks each time |

**U7.** Note today's date. After 8 days or more, ask `what is on my calendar tomorrow?` It should
still answer.

**U8.** For about ten requests, note the seconds from your message to the answer. Note the cost on
your model provider's usage page before and after (**check this** where it is).

## Stopping Inky

1. `stop` in the chat with Inky's bot.
2. `stop` in the assistant's chat.
3. On the computer:

       node -e "require('node:net').connect(require('node:os').homedir() + '/.inky/control/stop.sock').on('data', (d) => process.stdout.write(d)).write('stop')"

   You should see `stopped`.
4. End the gate: Ctrl+C in its window. Nothing can then reach your calendar through Inky.

In the assistant's chat, only the answer `Inky is stopped. ...` counts. If nothing comes back, use
way 1.

After 1 to 3, Inky stays stopped, also after a restart, until you send `start` to Inky's bot. After
4 only, it is on again when you next start it (see "Restarting Inky"). A change already on its way
may still happen: Inky says so, and you should look at your calendar.

You may have to send `start` twice: within 5 minutes of way 2 or 3 (see step 9), and after a
restart while stopped, when Inky says `Not started: Inky was restarted while stopped, so it cannot
tell whether that "start" is an old message. Send "start" again.`

**Forwarded messages.** Inky's bot takes only words you type. A forwarded or quoted `stop` or
`yes` there does nothing, and Inky says so: type it. In the assistant's chat, NanoClaw hides
forwarding, so a `stop` you forward there does stop Inky.

## Restarting Inky

Whenever you start the gate again, do both, in this order:

1. The gate. In its window, press Ctrl+C if it is still running, then:

       set -a; . ~/inky-secrets.env; set +a
       pnpm run gate

2. The assistant. In another window, in `~/nanoclaw`, run `bin/ncl groups restart --id ID`, with
   `ID` as in step 7. Without this it may have no calendar tools: whether it reconnects by itself
   is **not confirmed**.

## After a NanoClaw update

An update or a setup run of NanoClaw can silently undo Inky's changes. After each, in
`~/nanoclaw`, with `INKY` and `ID` as in step 7:

    cp INKY/nanoclaw/host/stop-relay.ts src/inky-stop-relay.ts
    git apply --reverse --check INKY/nanoclaw/patches/limit-tools.patch
    git apply --reverse --check INKY/nanoclaw/patches/stop-relay.patch

No output means that patch is still in. If one prints an error, apply it with `git apply` and the
same file. If that fails too, **end the gate and do not use Inky with this NanoClaw** until it
applies. Otherwise, with the gate running, run `pnpm run build`, `bash setup/lib/restart.sh` and
`bin/ncl groups restart --id ID`. Then do step 8 again.

## When something is wrong

**`The action log cannot be written, so actions are refused`** (in the gate's window). Everything
stays blocked until it can. Read the reason in brackets. Free disk space, or put
`~/.inky/state/actions.jsonl` back as a normal file that only you can read. If it goes on, restart
Inky (see "Restarting Inky"). Do not edit the log.

**Undo says the file of undo records is damaged.** Stop Inky, end the gate, delete
`~/.inky/state/undo.json`, restart Inky (see "Restarting Inky") and send `start` (twice). Never
repair the file: changes made meanwhile are not in it. Earlier changes can then no longer be undone
through Inky.

**The assistant has no calendar tools:** restart it (part 2 of "Restarting Inky").

**Never delete `~/.inky/state`** or other files in it, except as above. **Never put back an old
copy of it**, for example from a backup: that can undo a `stop`. If you did, send `stop` again.

## Facts not confirmed

Look at <https://core.telegram.org/bots/api> for Telegram. Each line says how to see it yourself.

| Not confirmed | How to see it |
|---|---|
| In a private chat, your ID and the chat ID are equal | Step 3 |
| `update_id` comes first in each update | Step 3 |
| The bot token Telegram gives is accepted | The gate starts; otherwise it says `is not a Telegram bot token` |
| A wrong token is noticed | With one letter changed, the gate says `Telegram refused the bot` |
| A second reader of the bot is noticed | Run the `curl` of step 3 while the gate runs: `curl` or the gate reports it |
| Telegram keeps messages for about 24 hours | With the gate off, send `stop`. Start it within an hour: Inky says `Stopped.` After more than a day, it may not |
| A forwarded message is marked as such | Forward yourself `stop` to Inky's bot: it says the message was not taken |
| How Telegram counts its limit of 4,096 | Nothing to do: Inky counts the stricter way |
| Google access lasts | U7 |
| Google emails the invite | U5 |
| A container can use a socket in a read-only folder | U4: the eight tools are there |
| The two patches work inside a running NanoClaw | U3 and U4 |

## U9. Personality

This check comes with the personality step.
