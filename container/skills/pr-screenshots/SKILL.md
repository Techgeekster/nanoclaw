---
name: pr-screenshots
description: >-
  Host PR screenshots (visual verification) in the repo itself and show them
  inline in the PR body. Uploads images to a per-PR orphan branch
  `screenshots/<head-branch>` through the GitHub API and prints markdown image
  lines to paste into the PR's "Visual verification" section. Branches expire
  30 days after their PR is merged or closed. For UI PRs, visual-pairs.sh takes
  the same shots on the base branch and the PR branch, checks them against the
  claimed change, and uploads them with a block the verifier re-checks. Use this
  for every visual check instead of uploading screenshots to ClickUp.
---

# PR screenshots

Screenshots for a PR live in the same GitHub repo, on a branch of their own, and show inline in the PR body for anyone who can see the repo. Don't upload them to ClickUp (its storage is limited and fills up).

## Upload

After capturing and reviewing your screenshots:

```bash
bash /app/skills/pr-screenshots/upload.sh --repo OWNER/REPO --branch <your PR's head branch> shots/*.png
```

- It creates (or adds to) the orphan branch `screenshots/<head-branch with / turned into ->`, e.g. `fix/auth-pages-ux` → `screenshots/fix-auth-pages-ux`. You can run it any number of times; a file with the same name replaces the old one.
- It prints one markdown line per image, e.g. `![login-dark-mobile](https://github.com/OWNER/REPO/blob/screenshots/fix-auth-pages-ux/login-dark-mobile.png?raw=true)`. Paste them into the PR's `## Visual verification` section.
- It uses `gh api` only: no checkout, no push from your worktree, so it never touches your PR branch.
- The first upload also writes a `vercel.json` that turns Vercel deploys off for that branch, and a short README. Don't remove them.
- Limits: images only (PNG/JPEG/WebP/GIF), 5 MB per file. Keep shots reasonable (one viewport, not full-page dumps of long pages).

## Before/after pairs

Use this for every PR whose brief says `visual: yes`. It takes the same shots on `origin/<base>` ("before") and on your branch ("after"), checks them against what you claim changed, and uploads them. Never take "before" shots on your own branch.

```bash
bash /app/skills/pr-screenshots/visual-pairs.sh --repo OWNER/REPO --base dev --branch <head-branch> \
  --worktree <your PR worktree> --spec shots.json --changed bookings-error --upload
```

- Commit first: the worktree must be clean, on `<head-branch>`, and up to date with `origin/<base>` (rebase if not). The after shots are of `HEAD`.
- It serves both builds one at a time on port 4200 (the dev API accepts no other origin). If your own dev server holds 4200 it is reused for "after", stopped for "before", and restarted at the end. Anything else on 4200 is an error. Don't run tests or builds alongside it.
- The before build is a temporary worktree of `origin/<base>`. It reuses your `node_modules` when `package-lock.json` is unchanged, otherwise runs `npm ci` there (slower).
- Sign-in uses the `ui-login-test` one-time link. Theme is set with the app's own theme toggle (the app keeps it in memory, default dark).
- Every browser call is bounded by `timeout 120`; a timed-out shot is retried once after killing chromium, then marked failed.
- `--self-test` checks the spec, comparison and report logic without a browser or network.

**Spec** (`shots.json`), one entry per page or state:

```json
[
  { "name": "bookings-error", "path": "/bookings", "user": "ruby-dev-shots@pawsavvy.net",
    "steps": [["click", "[data-testid=retry]"], ["wait", "--text", "Try again"]],
    "mask": [".today-marker"] },
  { "name": "login", "path": "/", "user": null, "themes": ["dark"], "viewports": ["mobile"] }
]
```

- `name`: lowercase letters, digits and dashes. Each image is `<name>-<theme>-<viewport>.png`.
- `user`: `null` (signed out) or a worker account from the `ui-login-test` skill (e.g. `ruby-dev-shots@pawsavvy.net`). The e2e accounts (`ruby-dev@`, `ruby-dev-2@`, `ruby-dev-onboarded@`) are refused.
- `themes` / `viewports`: omit both for the standard four (desktop light, desktop dark, tablet dark, mobile dark); give either to get every combination. Viewports: desktop 1440x900, tablet 768x1024, mobile 390x844.
- `steps`: `agent-browser` argument lists run after the page loads, before the shot. Steps must not save data: both sides sign in as the same shared user.
- `mask`: CSS selectors hidden before the shot, for content that changes on its own (clock, "today", relative dates). Animations, transitions and the caret are always frozen. The date is not faked, so mask anything date-dependent.

**The claim.** Pass exactly one of:

- `--changed a,b`: shot prefixes your change is meant to alter (`bookings-error` covers all its images, `bookings-error-dark` only the dark ones). Those pairs must differ; every other pair must be identical.
- `--no-change`: every pair must be identical (refactors).

It prints one verdict line per pair and exits non-zero on any failed shot or contradicted claim, and then uploads nothing. If an unchanged pair differs, find out why (your change leaked, or dynamic content needs a `mask`); don't widen `--changed` to hide it.

**In the PR body.** With `--upload`, paste everything between the `-----` lines (the table and the `<!-- visual-pairs ... -->` block) under `## Visual verification`, unchanged. The verifier downloads every pair and re-checks it. Still look at every after image yourself: a pair can differ as claimed and show a broken page.

## Naming

Name files so a reviewer knows what they show without opening them: `<page>-<state>-<theme>-<viewport>.png`, e.g. `forgot-password-sent-dark-mobile.png`, `onboarding-step1-currency-open-light-desktop.png`.

## In the PR body

```markdown
## Visual verification

Taken on localhost as <test user>. Checked: <what you checked, and any defect found>.

| Desktop light | Desktop dark | Tablet dark | Mobile dark |
|---|---|---|---|
| ![..](...) | ![..](...) | ![..](...) | ![..](...) |
```

A table keeps four viewports side by side. One row per page or state.

## Retention

Screenshot branches are temporary. A weekly task runs:

```bash
bash /app/skills/pr-screenshots/cleanup.sh --repo OWNER/REPO            # deletes expired branches
bash /app/skills/pr-screenshots/cleanup.sh --repo OWNER/REPO --dry-run  # shows what it would delete
```

- A branch is deleted **30 days after its PR is merged or closed**. Open PRs keep theirs.
- A branch with no PR is deleted 30 days after its last upload.
- After deletion, the PR's images stop showing. Anything that must be kept longer (a design reference, a bug report) belongs in an issue or doc, not here.

Never delete or rewrite a `screenshots/*` branch yourself, and never push code to one.
