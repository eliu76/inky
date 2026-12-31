# Check how Google's calendar connection behaves

Google is making Inky use a new connection to your calendar, and its pages leave questions open.
This small program asks them, using a **separate Google test account** and made-up events. **Do not
use your own account.** It talks to Google directly, without Inky's gate, and runs only when you
start it.

Google changes its pages often. Points marked **Check this** could not be confirmed. If a step is
not as written here, stop and report what you saw, without pasting any secret.

## 0. Get the computer ready

You do this once. **If you already have the `inky` folder in Ubuntu**, go to step 0b.

Each grey block below is one command, unless it says otherwise. Copy it, paste it into the window
it names (try a right click to paste, **Check this**), press Enter, and wait until it has finished
before the next one. It has finished when the line that ends in `$` is there again. A command
that starts with `sudo` asks for your Ubuntu password; nothing shows while you type it.

### 0a. From a Windows computer with nothing on it

**Ubuntu inside Windows (WSL2). Check this:** Microsoft's own page could not be read for this guide
(<https://learn.microsoft.com/windows/wsl/install>).

1. Press the Windows key, type `PowerShell`, and choose **Run as administrator**. Say yes to
   Windows' question.
2. In that window:

       wsl --install

   You should see it download and install Ubuntu.
3. Restart the computer.
4. Ubuntu opens by itself, or open **Ubuntu** from the Start menu. It asks for a new user name and
   a password. Choose your own and keep them. You should then see a line that ends in `$`. This is
   the **Ubuntu window**: all commands below go there.

**git and two tools, from Ubuntu's own packages.**

    sudo apt update

You should see lines that start `Hit` or `Get`.

    sudo apt install -y git curl xz-utils

You should see it end without a line that starts `E:`.

**Node.js, from nodejs.org** (version 22.24.0, into your Linux home).

    uname -m

You should see `x86_64`. If you see `aarch64`, write `arm64` instead of `x64` in the next four
blocks. If you see anything else, stop.

    cd ~

Nothing is shown.

    curl -fLO https://nodejs.org/dist/v22.24.0/node-v22.24.0-linux-x64.tar.xz

You should see the progress of a download.

    curl -fsSL https://nodejs.org/dist/v22.24.0/SHASUMS256.txt | grep linux-x64.tar.xz | sha256sum -c

You should see `node-v22.24.0-linux-x64.tar.xz: OK`. If not, stop.

    mkdir ~/node && tar -xJf node-v22.24.0-linux-x64.tar.xz -C ~/node --strip-components=1

Nothing is shown. If it says `File exists`, there is a `node` folder already: stop and report it.

    echo 'export PATH="$HOME/node/bin:$PATH"' >> ~/.bashrc

Nothing is shown. This lets Ubuntu find Node.js in every new window.

    source ~/.bashrc

Nothing is shown.

    node --version

You should see `v22.24.0`.

**pnpm**, at the version that Inky names, with the `npm` that came with Node.js. **Check this:**
pnpm's own page (<https://pnpm.io/installation>) could not be read for this guide.

    npm install -g pnpm@10.28.0

You should see `added 1 package`.

    pnpm --version

You should see `10.28.0`.

**Inky.**

    cd ~

Nothing is shown. Keep the folder here, in your Linux home, not under `/mnt/c`.

    git clone https://github.com/eliu76/inky.git

You should see `Cloning into 'inky'...`. If it asks for a user name or says the repository is not
found, stop and report it.

    cd ~/inky

Nothing is shown; the line now ends in `~/inky$`.

    git switch claude/stoic-shannon-t4bcq6

You should see `Switched to a new branch`.

    pnpm install

You should see it end with `Done in` and a time. Go on to step 1.

### 0b. If you have the folder already

This changes the program in that folder, which is also the one your Inky runs. It does not touch
Inky's own folder `~/.inky` or your secrets. Do **not** run `pnpm run init`.

First, if Inky's program (the gate) is running, press Ctrl+C in its window. Do not start it again
until you have switched back (step 6). Then, in the Ubuntu window (if your folder is somewhere
else, use its place):

    cd ~/inky

The line now ends in `~/inky$`.

    git status

You should see `working tree clean`. If it lists changed files, stop and report it.

    git branch --show-current

It shows a name. **Write it down.** You need it in step 6.

    git fetch

You see nothing, or a few lines about what was fetched.

    git switch claude/stoic-shannon-t4bcq6

You should see `Switched to`, or `Already on`.

    git pull

You should see `Already up to date.` or a list of changed files.

    node --version

You need `v22.23.4` or higher. If it is lower, stop and report it.

    pnpm --version

You should see a number. **Check this:** 10.28.0 is the version Inky names.

    pnpm install

You should see it end with `Done in` and a time.

## 1. A separate Google account

1. Open a private browser window and make a new account:
   <https://accounts.google.com/signup>. Use this window for steps 1 to 3.
2. Open <https://calendar.google.com> once. Add nothing.

## 2. A project and a client

1. Signed in as the **test** account, open
   <https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=web&isAgent=true>
   ("Personal mode": only this account can use it, and access does not end after 7 days).
2. Create a new project.
3. Under **Authorized redirect URIs**, add `https://developers.google.com/oauthplayground`.
4. See that **Use this client for an AI-powered agent** is ticked. Agree to the data policy and
   continue.
5. Keep the page with the **client ID** and **client secret** open. The secret is shown only once.
6. See that both are switched on for the project (press **Enable** if not):
   - Google Calendar API:
     <https://console.cloud.google.com/flows/enableapi?apiid=calendar-json.googleapis.com>
   - Calendar MCP API:
     <https://console.cloud.google.com/flows/enableapi?apiid=calendarmcp.googleapis.com>

## 3. The refresh token

1. Open <https://developers.google.com/oauthplayground>. In its settings (the gear), tick **Use your
   own OAuth credentials** and enter the client ID and secret.
2. In the box for your own scopes, enter only `https://www.googleapis.com/auth/calendar.events`.
   **Check this:** Google's page names three more scopes for this connection; whether this one is
   enough is one of the things the check shows.
3. Press **Authorize APIs**, sign in as the **test** account, then **Exchange authorization code for
   tokens**. You should see a refresh token. **Check this:** that the Playground accepts a client
   for an AI-powered agent.

## 4. Run it

All in the Ubuntu window. First go to the folder:

    cd ~/inky

Then the next three blocks, one at a time. Each waits: paste the value it names and press Enter.
Nothing shows while you paste, and the values are not kept in the history of your commands.

    read -rsp 'Client ID: ' INKY_CHECK_GOOGLE_CLIENT_ID; echo

The window shows `Client ID:` and waits.

    read -rsp 'Client secret: ' INKY_CHECK_GOOGLE_CLIENT_SECRET; echo

The window shows `Client secret:` and waits.

    read -rsp 'Refresh token: ' INKY_CHECK_GOOGLE_REFRESH_TOKEN; echo

The window shows `Refresh token:` and waits.

    export INKY_CHECK_GOOGLE_CLIENT_ID INKY_CHECK_GOOGLE_CLIENT_SECRET INKY_CHECK_GOOGLE_REFRESH_TOKEN

Nothing is shown.

    node scripts/calendar-check.ts

You should see a sentence about a separate Google test account, and `Type yes to go on:`.

Before each step the program says what it will do. Type `yes` to go on; anything else stops it. If
Google asks for its own confirmation, type `once` or `no`.

- It asks for some addresses of your own, to invite to made-up events. You can skip this. No mail is
  sent to them, except in one step that says so first, to one address you type then.
- It also adds an event with 190 made-up guests at `example.com`, addresses nobody owns, without
  mail. (Google's help says an event takes at most 200 guests.)
- It deletes what it added.
- At the very end, if you gave addresses, it asks whether mail arrived. Wait a few minutes, look in
  those mailboxes and their spam folders, then answer `yes` or `no`. If you cannot look, press
  Enter.
- If it stops early, or names events that are still there or may be left, run the same command
  again. If it still names them, look in the test account's calendar and delete the events whose
  titles start `MADE UP (Inky check)`.

**If it says the calendar holds events it did not make,** you are not in a new account: check which
account you signed in with in step 3. If it names only `BIRTHDAY`, it is the new account's own
birthday; switch birthdays off in the Google Calendar settings and try again (**Check this:** that
this removes them; if not, report it).

## 5. Send the report

The report is printed at the end and saved as `local/calendar-check-report.txt` in the `inky`
folder. To see it again:

    cat ~/inky/local/calendar-check-report.txt

Paste it to us. It holds no tokens, names, titles or addresses. `not found out` means that the
program could not see the answer; it is not a fault of yours.

## 6. Clean up

1. When the program has said that all made-up events are deleted, close the Ubuntu window. This
   forgets the three values. If it named events that may be left, deal with them first (step 4).
2. As the test account, open <https://myaccount.google.com/connections> and remove the project's
   access.
3. Delete the project: <https://console.cloud.google.com/iam-admin/settings>, choose it, **Shut
   down** (**Check this**).
4. You may delete the test account too.

**Only if you did step 0b,** put your folder back. Open a new Ubuntu window:

    cd ~/inky

The line now ends in `~/inky$`. In the next command, write the name you noted instead of `NAME`:

    git switch NAME

You should see `Switched to`, or `Already on`.

    pnpm install

You should see it end with `Done in`. Then start Inky again as under "Restarting Inky" in
[setup.md](setup.md).
