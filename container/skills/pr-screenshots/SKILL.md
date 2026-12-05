---
name: pr-screenshots
description: >-
  Host PR screenshots (visual verification) in the repo itself and show them
  inline in the PR body. Uploads images to a per-PR orphan branch
  `screenshots/<head-branch>` through the GitHub API and prints markdown image
  lines to paste into the PR's "Visual verification" section. Branches expire
  30 days after their PR is merged or closed. Use this for every visual check
  instead of uploading screenshots to ClickUp.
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
