---
name: hld-tasking
description: Turn a finalized HLD's PR plan into GitHub issues with story points, for any repo, then start the build. Use when an HLD is marked FINALIZED and handed to the repo's orchestrator. One issue per planned PR, checked against the HLD by the orchestrator itself, so Tia is asked only when something is actually wrong. Reads the repo's docs/hld-profile.md.
---

# HLD tasking

The HLD's PR plan (from `hld-pr-slicing`) is already the work breakdown, and Tia approved it with the HLD. Tasking copies it into GitHub issues. It never re-plans: no new PRs, no merging or splitting, no re-sorting into frontend and backend. The orchestrator checks the result itself (step 3), so Tia doesn't review it.

## 0. Inputs

- **The HLD**, marked `[FINALIZED]`, with Tia's answers folded in (`hld` step 4). If it still has open questions or says "draft", stop and tell the agent that wrote it.
- **The repo's `docs/hld-profile.md`**: read the "Tasking" section (issue title format, labels, how issues reference each other and PRs, required reference links) and the "Release flow" section (orchestrator).
- **The milestone** named in the HLD, and its existing issues: `gh issue list -R <repo> --milestone '<name>' --state all --limit 200 --json number,title,state,labels,body`.
- **The PRD and design links**, from the HLD header or the agent's memory.

## 1. Draft

Write the draft to your workspace. Do not publish yet. One row per PR in the plan, in wave order, using the HLD's own letters and names:

- **Wave** and **Blocked by**: copied from the plan's "Depends on", as PR letters.
- **Story points:** 1, 2, 3, 5 or 8, using the scale below.
- **Owns:** the plan's "Touches" plus any shared-file ownership rules for that PR.
- **Acceptance criteria**, taken from the HLD sections for that PR: schema and migrations, API operations, the unit and e2e tests the test plan names for it, its threat-check tests, and its deployed checks.
- **Delivers:** the existing feature issues it implements, by number.
- **Existing issue:** if an open issue in the milestone already matches this PR, use it instead of creating a new one.

## 2. Story points

| Points | Means |
| --- | --- |
| 1 | Trivial, about an hour |
| 2 | Simple, a few hours |
| 3 | Moderate, about a day |
| 5 | Several parts or an integration, 1–2 days |
| 8 | Complex or uncertain, 2–3 days |
| 13+ | Too big for one PR: a question for Tia (step 4) |

## 3. Self-check (this replaces Tia's review)

Every line must hold before you publish:

1. Every PR in the plan has exactly one row. Nothing has been added, dropped, merged or split.
2. Every row's Blocked by matches the plan's Depends on, and waves match.
3. Every existing feature issue in the milestone is delivered by at least one row, unless the HLD says it's out of scope.
4. Every row delivers a feature issue, or the HLD names it as prep, contract or e2e work.
5. No row is 13 points or more.
6. No row duplicates an existing issue.
7. Every row has the reference links the profile requires, as working URLs (no local paths or filenames).
8. No body uses a keyword the profile forbids (for example `Closes`, `Fixes`, `Resolves`).

## 4. When to ask Tia

Ask only if step 3 fails on line 1, 3 or 5. That means the plan needs to change, a feature has no PR, or a PR is too big. Send one message naming the problem, the fix you recommend, and what waits on her. Fix everything else yourself: links, labels, wording, duplicates.

## 5. Publish

For each row, create the issue, or update the matching existing one:
- **Title:** in the profile's format (default `[<milestone short name>] PR <letter>: <name>`).
- **Milestone:** the HLD's. **Labels:** `wave-<n>`, `story-<points>`, plus the profile's area labels.
- **Body, in this order:**
  - what and why, in 2–4 lines;
  - acceptance criteria, as checkboxes;
  - `Blocked by: #<n>` lines (add these once every issue exists, so they carry real numbers);
  - `Delivers: #<n>` lines;
  - `Owns: <paths>`;
  - a `## References` section with the profile's required links.
- **On each feature issue,** add one comment listing the PR issues that deliver it.

Then re-fetch every issue you created or changed. Check the milestone, labels, Blocked by numbers and every reference link, and fix anything that's missing.

## 6. Hand off to the build

- Record the issue numbers per wave in your memory for the feature.
- Tell Tia, in a few lines: the issues per wave, the total points, and the critical path. This is a report, not a question.
- Start Wave 0: dispatch every Wave 0 issue in parallel. Start each later issue as soon as all its blockers have merged.

## Done when

Every planned PR has a verified issue, Tia has the report, and Wave 0 is dispatched.
