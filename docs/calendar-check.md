# Check how Google's calendar connection behaves

Google is making Inky use a new connection to your calendar, and its pages leave questions open.
This small program asks them, using a **separate Google test account** and made-up events. **Do not
use your own account.** It talks to Google directly, without Inky's gate, and runs only when you
start it.

Google changes its pages often. Points marked **Check this** could not be confirmed. If a step is
not as written here, stop and report what you saw, without pasting any secret.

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

In the Ubuntu window, in the `inky` folder. Paste these lines one at a time. After each of the first
three, paste the value and press Enter. Nothing shows while you paste, and the values are not kept
in the history of your commands.

    read -rsp 'Client ID: ' INKY_CHECK_GOOGLE_CLIENT_ID; echo
    read -rsp 'Client secret: ' INKY_CHECK_GOOGLE_CLIENT_SECRET; echo
    read -rsp 'Refresh token: ' INKY_CHECK_GOOGLE_REFRESH_TOKEN; echo
    export INKY_CHECK_GOOGLE_CLIENT_ID INKY_CHECK_GOOGLE_CLIENT_SECRET INKY_CHECK_GOOGLE_REFRESH_TOKEN
    node scripts/calendar-check.ts

Before each step the program says what it will do. Type `yes` to go on; anything else stops it. If
Google asks for its own confirmation, type `once` or `no`.

- It asks for some addresses of your own, to invite to made-up events. You can skip this. No mail is
  sent to them, except in one step that says so first, to one address you type then.
- It also adds an event with 250 made-up guests at `example.com`, addresses nobody owns, without
  mail.
- At the end it deletes what it added. If it stops early or names events that are left, run the
  same command again.

**If it says the calendar holds events it did not make,** you are not in a new account: check which
account you signed in with in step 3. If it names only `BIRTHDAY`, it is the new account's own
birthday; switch birthdays off in the Google Calendar settings and try again (**Check this:** that
this removes them; if not, report it).

## 5. Send the report

The report is printed at the end and saved as `local/calendar-check-report.txt`. Paste it to us. It
holds no tokens, names, titles or addresses.

## 6. Clean up

1. When the program has said that all made-up events are deleted, close the Ubuntu window. This
   forgets the three values.
2. As the test account, open <https://myaccount.google.com/connections> and remove the project's
   access.
3. Delete the project: <https://console.cloud.google.com/iam-admin/settings>, choose it, **Shut
   down** (**Check this**).
4. You may delete the test account too.
