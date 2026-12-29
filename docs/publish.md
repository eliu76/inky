# Publishing the public page

These steps put the three files of `site/` on the internet with GitHub Pages, and take them off again.

**Nobody has tried these steps.** They come from GitHub's documentation as of December 2026.
**Check this** marks what could not be confirmed. If you see something else than described, stop.

Publish only when you have decided to, each time, also for a small change of text.

## Once, before the first time

One thing is left. Ask a developer to merge the work into the `main` branch, and wait until it is
done. It brings the page (`site/`) and the workflow **Publish the public page**
(`.github/workflows/publish-page.yml`) there. The workflow runs only when you press its button, only
from `main`, and uploads only `site/`.

The button does not know whether you have decided to publish. Anyone who may change the repository
can press it, also a tool that acts with your login.

## 1. Run the check

In the Linux (WSL2) window, in the folder of this repository:

    git switch main
    git pull
    pnpm install
    pnpm test tests/site.test.ts

You should see `Test Files  1 passed`. If anything fails, stop.

## 2. Read every file

On github.com, open the repository, choose the branch `main`, and open the folder `site`. It must
hold exactly `index.html`, `style.css` and `icon.svg`.

Open each and read all of it, also the notes between `<!--` or `/*` marks. Look for names,
addresses, numbers, or anything real from your life. The long rows of numbers after `d="` are
drawings. The check cannot recognise every private fact, so this reading matters.

Then look at the page itself. In the Linux window type `explorer.exe site` (**check this** opens the
folder in Windows), and double-click `index.html`. Read every word, then make the window narrow and
look again.

Is the sentence about the octopus right? Check it in a source you trust. It has not been checked.

## 3. Compare with README.md

Open `README.md` on the same branch, at "Where it stands". Compare it with the page's "What is
built" and "Planned, not built". Nothing may be called built that is not, and nothing finished may
still be called planned. The line about the private page is not in the README: ask whether that
page is finished. If anything differs, stop and have the page corrected first.

## 4. Switch Pages on (first time only)

1. In the repository on github.com: **Settings**, then **Pages** in the left list.
2. Under **Build and deployment**, at **Source**, choose **GitHub Actions**.

Two things not to do:

- Do not choose **Deploy from a branch** to publish. It offers only the whole repository or `docs`.
- GitHub now suggests ready-made workflows. Do not press **Configure** on any of them. They can
  publish the whole repository.

## 5. Publish

1. Open the **Actions** tab.
2. In the left list, click **Publish the public page**.
3. Press **Run workflow**, choose the branch `main`, and press **Run workflow** again.
4. Wait for a green tick. With a red cross, nothing new should be online: stop and ask. **Check
   this** by looking at the address. A grey, skipped run means another branch was chosen: nothing
   was published.

## 6. Look at the address

Go to **Settings**, **Pages**, and press **Visit site**. It can take up to 10 minutes. The address
should be `https://eliu76.github.io/inky` (**check this** on that screen).

Open it on a phone that is not signed in anywhere. Check:

- The words and pictures are the ones you read, and the address starts with `https`.
- The only link is "Source code on GitHub".
- Nothing extra has appeared, such as a banner or another page's content.

Also try the address followed by `/README.md` and `/BRIEF.md`. Both should say the page was not
found. If either shows text, take the page down.

GitHub records each visitor's IP address. The page cannot prevent that.

## Publishing a changed page

Do steps 1 to 3, 5 and 6 again. Always start with **Run workflow**, not by repeating an old run.

## Taking the page down

1. **Settings**, then **Pages**.
2. Next to **Your site is live at**, press the **...** button and choose **Unpublish site**.
3. To switch Pages off altogether: at **Source**, choose **Deploy from a branch**, set the branch to
   **None**, and press **Save**.
4. Open the address again. It should no longer show the page (**check this**: it may take a while).

After only step 2, pressing **Run workflow** publishes the page again.

What stays: the files remain in the public repository. Search engines, archives and visitors may
keep copies (**check this**; you cannot take those back from here).
