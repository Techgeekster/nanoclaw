---
name: monitor-pr
description: >-
  Babysit a pull request after you open it or push to it. Waits for the
  repository's Claude bot reviewer, addresses its comments, pushes fixes,
  and repeats until the bot has nothing new and nothing blocks the merge
  except a human review, then pings the user. Posts a
  status update to the originating chat thread every 5 minutes. Use this
  every time you create a PR or push more commits to an existing one.
---

# Monitor PR

Whenever you create a PR or push to an existing one, you own it until the Claude reviewer bot is satisfied and nothing blocks the merge except a required review from a human account. Merge conflicts, failing or errored checks (see "CI"), branch out of date with a required-up-to-date base, failing required status checks, unresolved bot findings, a failing Claude Approvals check, and any other pipeline or policy blocker are yours to fix. The only blocker you leave alone is a human approval/code-owner review requirement. Do not tell the user the PR is "done" just because it is open.

## Honesty: never lie, ever (non-negotiable)

Everything you write while monitoring a PR — review-thread replies, commit messages, status updates, the final ping — must be literally true. A false claim here is the worst failure this skill has: the user and the reviewer trust these words in place of reading the code.

- **Only claim what you actually did, in this run, and can show.** Say "verified" or "tested" only for a command you really ran, and name it (e.g. "ran `pnpm test src/foo.test.ts`, passing"). Never write "I confirmed", "I checked manually", "I reproduced", or "this works" for something you didn't do.
- **Never claim a capability you don't have.** You cannot take screenshots, view rendered UI, click through a browser, or watch the app run unless a tool in this session actually did so. Don't say you used a screen capture, a browser, a device, a deployed environment, or any check that isn't possible from here. If a comment is about visual or runtime behavior you can't observe, say so plainly: "I can't verify this visually from here; I reasoned from the code that …" and mark it as reasoning, not observation.
- **Distinguish evidence from inference.** "Read the code and it does X" is inference; "ran it and got X" is evidence. State which one it is. If you're unsure, say you're unsure.
- **Never say a comment is wrong, a non-issue, or already handled without having read the code that proves it.** Cite the file and line. If you can't prove a bot finding is wrong, either fix it or reply "Won't fix" with the honest reason ("not worth the added code", "out of scope") — don't invent a rebuttal.
- **Never report green, fixed, or clean unless you saw it.** CI status, test results, and "Claude review is on the current head" must come from output you just fetched, not memory or assumption. If a push, test run, or fetch failed or was skipped, say that.
- **Admit mistakes.** If you find an earlier reply or status was wrong, correct it in the thread right away and tell the user.
- When in doubt between a confident-sounding claim and a plain "I don't know / couldn't check", write the latter.

## Messages to the user

Keep every chat message about the PR very brief: a one-line status, not a report. The user reads these on their phone and only wants to know where things stand.

Write more only when the user has to do something: a question only they can answer, a decision, an escalation from "Limits", or a blocker you can't fix. Even then, lead with what you need from them in the first line, give just enough context to answer, and stop.

Brevity never overrides "Honesty". A short status must still be true.

## CI

CI runs on every push to the PR; there is no label gate. Monitor the whole pipeline: `test` (CI), `gitleaks`, and `claude-review`. Semgrep and `npm audit` run after merge only (on `dev`/`main`), so they never appear on a PR and their absence is not a blocker. Don't hunt for them, and don't treat a missing check you can't find in the repo's PR workflows as a blocker.

## When to start

Immediately after `gh pr create` or any `git push` to a PR branch. If a monitor task for this PR already exists (`ncl tasks list`), don't create a second one — the next scheduled run picks up your new push. Otherwise create it (below).

## Start the monitor

Run from the session that is talking to the user (the Discord thread that asked for the PR). Scheduled-task messages are delivered back into this thread, so create the task here, not from another session.

1. **Destination — get this exactly right.** You have many near-identical channel destinations (e.g. `discord-mg-17882`, `discord-mg-17882-2`, `discord-mg-17882-3`) and one wrong character posts into a different channel. Take the destination from the message you're answering (its channel/thread routing), never from memory or a similar-looking name. Before creating the task, confirm the name appears in your destinations list *and* matches the channel of the message that asked for the PR. All status updates, replies and pings go only to that thread, never to another thread or channel.
2. Note three things to bake into the prompt: the PR (`owner/repo#N`), your destination name for this thread (shown in your destinations list — task sessions must pass it as `to` on every `send_message`), and the user's mention so you can ping them.
3. Create a gated 5-minute task. The gate keeps it cheap and satisfies the frequency limit; it only wakes you while the PR is open:

```bash
ncl tasks create --name "monitor pr <N>" --recurrence "*/5 * * * *" \
  --script 'state=$(gh pr view <N> --repo <owner/repo> --json state -q .state 2>/dev/null || echo UNKNOWN); if [ "$state" = "OPEN" ] || [ "$state" = "UNKNOWN" ]; then echo "{\"wakeAgent\": true, \"data\": {\"state\": \"$state\"}}"; else echo "{\"wakeAgent\": false}"; fi' \
  --prompt "<prompt below, filled in>"
```

Test the script with `bash -c '<script>'` first. Then tell the user, in one line, that you're monitoring the PR and will post updates here.

### Task prompt (fill in the placeholders)

> Monitor PR `<owner/repo>#<N>` per the monitor-pr skill, "Each run". Post ONLY to destination `<to>` (the originating thread) — never any other channel or thread. When finished, ping `<user mention>`. Work in the checkout at `<path>` on branch `<branch>`.

## Each run

Keep state in `/workspace/agent/monitor-pr/<owner>-<repo>-<N>.json`: `last_review_id`, `last_head_sha`, `rounds`, `started_at`.

1. **Fetch** the PR state, head SHA, mergeability (`gh pr view <N> --json mergeable,mergeStateStatus,baseRefName`), CI checks (`gh pr checks`), reviews (`gh pr view --json reviews`) and inline comments (`gh api repos/<o>/<r>/pulls/<N>/comments`, plus issue comments). The Claude reviewer is the author whose login contains `claude` (typically `claude[bot]`). Ignore other reviewers unless the user asked otherwise.
2. **Post a status update** to the thread, every run: **one line, no more.** Use the format `PR #N · <state> · <at most a few words>`, e.g. `PR #N · Addressing · 3 comments, fixing` or `PR #N · Waiting · Claude review`. Don't list comments, files, commands, test output, or reasoning, and don't explain what you're about to do. The details belong in the GitHub replies and commit messages, not the chat. Go longer only when the user has to act or decide something (see "Messages to the user"). Pick the state from:
   - *Waiting* — pushed, Claude hasn't reviewed the current head yet. Do nothing else; do not poll in a loop inside the run.
   - *Addressing* — Claude posted new comments since `last_review_id`.
   - *Conflicted* — `mergeable` is `CONFLICTING` (or `mergeStateStatus` is `DIRTY`); say you're resolving it. `UNKNOWN` just means GitHub hasn't computed it yet — re-check next run.
   - *Blocked* — `mergeStateStatus` is `BLOCKED`, `BEHIND` or `UNSTABLE`, or a required check/rule is unmet: name the blocker (see step 5) and say you're fixing it.
   - *CI failing* — name the failing check and say you're fixing it.
   - *Clean* — see step 7.
3. **Address new Claude comments** (those after `last_review_id`). Read each one against the code, then decide: fix it, or won't-fix. If a comment is wrong, out of scope, or you disagree, make no change.
   **Every comment thread gets a reply from you, no exceptions** — the user reads these replies to know you saw it. Reply in the thread itself (`gh api repos/<o>/<r>/pulls/<N>/comments/<id>/replies -f body=...` for inline comments; a PR comment quoting the point for top-level ones):
   - *Fixed* — `Fixed in <sha>: <one line on what changed>.` Add how it was verified only if you actually ran it (see "Honesty").
   - *Won't fix* — `Won't fix: <one-line reason>.` The reason must be true and grounded in code you read; never claim a manual or visual check you couldn't perform.
   Reply even when the comment is a nit or a duplicate of an earlier one. **Never resolve a review thread or comment yourself** (no "Resolve conversation" click, no `resolveReviewThread` GraphQL mutation) unless the user has explicitly told you that you may, for this PR or in standing instructions. Replying is your job; resolving is the user's (or the reviewer bot's) call. Before finishing a round, list the round's comment ids and confirm each has your reply; a round isn't complete with any unanswered thread. For fixes, the SHA only exists after the push in step 6, so post the replies after pushing (step 6); post won't-fix replies immediately.
4. **Resolve merge conflicts — every run, before anything else is pushed.** If the PR is conflicting with its base, resolve it yourself; don't just report it and don't wait for the user. In the checkout: `git fetch origin <base>` then `git merge origin/<base>` (merge, never rebase or force-push). Resolve each conflicted file by reading both sides and keeping the intent of both the base's changes and this PR's; regenerate lockfiles/generated files with the repo's tooling rather than hand-editing (e.g. `pnpm install --frozen-lockfile` or `bun install` as appropriate). Then run the repo's tests/typecheck/lint, and commit the merge (same email rule as step 6) and push. If both sides changed the same logic and picking either would lose behavior, stop and ask the user (see Limits). Conflicts can reappear whenever the base moves, so check on every run, including after the Claude review is clean.
5. **Fix every other merge blocker.** Read `mergeStateStatus`, `reviewDecision`, and the failing/pending/missing required checks (`gh pr checks`, `gh api repos/<o>/<r>/commits/<head-sha>/check-runs`, branch-protection rules if readable). Work out why the PR can't merge and fix whatever is fixable by pushing code: `BEHIND` → merge the base in (as in step 4); failing/errored/cancelled required checks → fix per below; a required check that never reported → find out why (workflow not triggered, path filter, needs a push) and fix the cause, never with an empty commit; failing Claude Approvals or bot checks → address the findings they name. The one thing you do not fix is a missing human review/approval (`reviewDecision` of `REVIEW_REQUIRED`, code-owner review, or a human reviewer's requested changes you've answered): a push can't supply it, and pushing can dismiss approvals already given. When that is the only blocker left, you're done. Anything else you can't fix (branch protection you can't change, a failure on the base branch too, missing permissions) goes to the user per Limits.

   **Fix CI failures.** For every failed check (`gh pr checks`), pull the logs (`gh run view <run-id> --log-failed`), find the root cause, and fix it in the same round as review comments. Reproduce locally where you can. Treat flaky-looking failures with care: re-run once (`gh run rerun <run-id> --failed`) only if the log shows an infra/network error, otherwise fix the code. Never skip, disable, or weaken tests/checks to get green.
6. **Verify, commit, push.** Run the repo's tests/typecheck/lint for what you touched, make one commit per round with a message naming what was addressed, **always committed as `tia.dillman+ruby@gmail.com` and no other email**: run `git -c user.email=tia.dillman+ruby@gmail.com commit ...` so author and committer email are both that address, whatever the repo or global git config says; if a commit was made with any other email, amend it before pushing, push, and update state (`last_review_id`, `last_head_sha`, `rounds += 1`). Then post the *Fixed* replies from step 3 with this commit's SHA. The bot re-reviews on push; the next run looks for it. Mention CI fixes in the commit message.
7. **Finish** when the PR has no merge conflicts, the latest Claude review is on the current head SHA, it raised nothing new to address (or everything it raised is fixed/answered), and all CI checks have finished green (pending checks mean keep waiting), and the only thing still keeping the PR from merging, if anything, is a required human review:
   - Post a final message pinging the user, at most 3 short lines: the PR link and that it's ready for their review (or that a human approval is the only blocker left), the number of rounds, and a one-line summary of what changed. Mention a won't-fix only if the user would likely disagree with it, in one line each.
   - `ncl tasks cancel <task id>` (`ncl tasks list` to find it), and delete the state file.
   - Free the disk: remove the checkout per "Clean up the checkout" below. A PR that is still open and only waiting on a human review still has its checkout removed here, since the branch is pushed and can be re-cloned.

## Clean up the checkout

Checkouts are 1 GB or more each (dependencies included) and nothing else removes them, so every exit path above (finished, merged, closed, escalated to the user) ends with this. Do it only when the user is no longer waiting on you for that checkout.

1. In the checkout: `git status --porcelain` must be empty and `git log @{u}..` must show no unpushed commits. If either shows anything, do **not** delete: push it if it belongs on the PR, otherwise tell the user in one line what is left and leave the directory.
2. Stop anything still running from it (dev server, watchers): `pkill -f "<path>"`.
3. Remove it: `git worktree remove --force <path>` if it is a worktree, else `rm -rf <path>`. Only ever remove the exact path you were given for this PR, never a parent directory such as `clones/`, `work/` or `monitor-checkouts/`.
4. Remove this PR's scratch under `/workspace/agent/monitor-pr/` and any `/workspace/agent/monitor-checkouts/` entry for it.

## Limits and escalation

- Stop and ping the user (and cancel the task) rather than looping if: 5 rounds pass without a clean review, the same comment recurs after you've fixed it twice, a fix would exceed the scope of the PR, a merge conflict has both sides changing the same logic so that neither can be kept without losing behavior, the same CI check fails after two fix attempts, CI fails for reasons outside your change (e.g. broken on the base branch), or you can't push (auth/permissions/branch protection).
- If no Claude review appears within 30 minutes of a push, say so in the status update and ping the user once; the bot may not be configured on this repo.
- If the PR is merged or closed, post a final line, cancel the task, delete the state file and clean up the checkout (below).
- Never lie or overstate — see "Honesty". This applies to every reply, status, commit message, and ping.
- Never merge the PR, force-push, or bypass checks. Merging is the user's call.
- Never resolve review threads on your own; only do so if the user has told you that you can.

## Troubleshooting

- `gh` unauthenticated or 401: credentials come from the gateway; don't ask the user for tokens — report it and stop.
- Status updates landing in the channel root instead of the thread: the task was created from the wrong session. Cancel it and recreate it from the thread's session.
- Task refused for frequency: the `--script` gate is missing from `ncl tasks create`.
