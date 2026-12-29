# T44: where the public page can be hosted

Read on 2026-12-29 (UTC). Nothing was published, switched on or tried.

## How this was checked

- `docs.github.com`, `developers.cloudflare.com` and `docs.netlify.com` did not resolve here. No live page on them was read. No other site was tried.
- GitHub and Cloudflare keep their documentation sources in public repositories on github.com. Those were read (commits `4810584` of 2026-12-23 and `e2d5f6c` of 2026-12-28). The live pages can differ.
- `github.com/netlify/docs` asked for a login. **Every Netlify statement is unchecked.**
- "Unchecked" means not found in a page that was opened. It does not mean false.

## The corrected table

| | GitHub Pages | Cloudflare Pages, upload by hand | Netlify |
|---|---|---|---|
| Cost and limits | In public repositories on GitHub Free [G1]. Site at most 1 GB, soft 100 GB a month, 10 builds an hour (not for your own workflow), deploy at most 10 minutes [G2]. Standard runners are free for public repositories and for Pages [G3] | There is a free plan: 20,000 files per site, 25 MiB per file [C2]; drag and drop takes 1,000 files [C1]; 500 builds a month [C2]; requests for fixed files are free and unlimited [C3]. Price page and whether a payment card is asked for: unchecked | unchecked |
| Only `site/`? | Yes, but **not with the simple setting**: a branch can publish only its top folder or `/docs` [G4]. `site/` needs a workflow, or a branch that holds only its files [G5][G6] | Yes: you drag one folder or zip from your computer [C1]. Whatever you drag is published, including files that were never committed | unchecked |
| Address | `https://<account>.github.io/<repository>`, so here `https://eliu76.github.io/inky` [G7]. A custom domain on the account can change it (unchecked for this account) | `<project>.pages.dev`, with random characters added if the name is taken [C1]. The name cannot be changed later [C4] | unchecked |
| What is recorded of visitors | The visitor's IP address is logged and stored for security [G7]. For how long: unchecked | unchecked. Web Analytics is something you enable; it then adds a script to the page [C5] | unchecked |
| Taking down | "Unpublish site" removes the current deployment; repository and settings stay [G8]. Source `None` deletes the site [G9] | Settings, General, Delete project [C6] | unchecked |
| What stays | The files stay in the public repository. Copies in search engines and archives: unchecked | Before deletion, **older versions stay reachable**: each deployment has its own address; they are deleted after 30 days only if not among the 100 newest or current [C2][C7]. What stays after deleting the project, and copies elsewhere: unchecked | unchecked |
| Terms | Meant "primarily as a showcase for personal and organizational projects"; no online business, e-commerce or commercial SaaS [G10]. This page fits | unchecked | unchecked |

Corrections to the table in `.team/spec.md`:

- "All of `docs/`": correct, and the other simple choice is the whole repository. Neither is `site/`.
- "Switch it on in the repository's settings": not enough for `site/`. A workflow file or a branch of its own is also needed.
- "The host sees visitors' addresses and may log them": for GitHub it does log them.
- New for Cloudflare: its Direct Upload page says that for new static sites it recommends Workers Static Assets instead of Pages [C1]. Workers was not checked for this task.

## Recommendation for Q22

**GitHub Pages, published by a workflow that runs only when you press "Run workflow" and uploads only `site/`.** It needs no new account or company and takes the files from the committed code, never from your computer, so a wrongly dragged folder cannot happen; the account name in the address is already shown by the page's link.

What it costs: a developer adds one file first, and one wrong path in it could publish more. The guard step below stops that for extra files in `site/`.

Choose Cloudflare only if the address must not show the account name. The page's link to GitHub would then have to go too.

Not recommended: a branch holding only the files. It needs no workflow, but the branch must be made and refreshed by typed commands, and a wrong one publishes the wrong files.

## Needed before publishing (not done)

1. **`site/` is not on `main`.** `git ls-remote` showed `main` at `e765a86`, which has no `site/`. The manual button also needs the workflow on the default branch [G11][G12].
2. A developer adds `.github/workflows/publish-page.yml`, after your yes. A starting point from [G5][G6][G11], **never run**:

```yaml
name: Publish the public page
on: workflow_dispatch # by hand only; never add push or schedule
permissions:
  contents: read
  pages: write
  id-token: write
jobs:
  publish:
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    steps:
      - uses: actions/checkout@v6
      - name: Stop unless site/ holds exactly the listed files
        run: test "$(find site -mindepth 1 | LC_ALL=C sort | tr '\n' ' ')" = "site/icon.svg site/index.html site/style.css "
      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v4
        with:
          path: site
      - id: deployment
        uses: actions/deploy-pages@v4
```

The `test` line passed on the present `site/` here. `tests/site.test.ts` does not scan `.github/`, so it does not guard this file; the reviewer should.

The button does not know about your yes (R49.3): anyone with write access to the repository, including a tool acting with your login, could press it.

## The page itself (R45.3, assumption 6)

- "What is built" agrees with `README.md`. `pnpm test tests/site.test.ts`: 26 passed.
- README does not mention the private page. "Being built" agrees with `.team/progress.md` ("parts built, being joined"); it must change when W1 is done.
- "A gate ... between it and everything it does" is broader than README's "every outside action": the assistant's chat replies do not pass the gate. Worth your decision.
- **The octopus story is unchecked.** The only source seen is `BRIEF.md`. The page states it as fact, so open a reliable source before publishing.

## Sources (all read 2026-12-29)

G = `https://github.com/github/docs/blob/4810584fb4e8cbac9a162cda0bdcad0b35de0dea/`

- G1: G + `content/get-started/learning-about-github/githubs-plans.md`
- G2: G + `content/pages/getting-started-with-github-pages/github-pages-limits.md`
- G3: G + `content/billing/concepts/product-billing/github-actions.md`
- G4: G + `data/reusables/pages/pages-about-branch-source.md`
- G5: G + `content/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site.md`
- G6: G + `content/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages.md` (action versions; checkout's is in `data/reusables/actions/action-checkout.md`)
- G7: G + `content/pages/getting-started-with-github-pages/what-is-github-pages.md`
- G8: G + `content/pages/getting-started-with-github-pages/unpublishing-a-github-pages-site.md`
- G9: G + `content/pages/getting-started-with-github-pages/deleting-a-github-pages-site.md`
- G10: G + `content/site-policy/github-terms/github-terms-for-additional-products-and-features.md` (section "Pages")
- G11: G + `content/actions/how-tos/manage-workflow-runs/manually-run-a-workflow.md`
- G12: G + `content/actions/reference/workflows-and-actions/events-that-trigger-workflows.md`

C = `https://github.com/cloudflare/cloudflare-docs/blob/e2d5f6ce237f3e89c06d3bf93b4a8620d82577f0/src/content/`

- C1: C + `docs/pages/get-started/direct-upload.mdx`
- C2: C + `docs/pages/platform/limits.mdx`
- C3: C + `docs/pages/functions/pricing.mdx`
- C4: C + `docs/pages/platform/known-issues.mdx`
- C5: C + `docs/pages/how-to/web-analytics.mdx` and `partials/pages/web-analytics-setup.mdx`
- C6: C + `partials/pages/get-started-git-manage-site.mdx` (written for Git projects; assumed the same for uploads)
- C7: C + `docs/pages/configuration/preview-deployments.mdx`
