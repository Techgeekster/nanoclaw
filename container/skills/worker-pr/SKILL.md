---
name: worker-pr
description: >-
  The process for a task worker that implements one scoped change as a pull
  request another agent verifies and merges: where to work, staying in scope,
  running long commands safely, keeping output small, a fresh-context review
  before pushing, PR body rules, handing off to monitor-pr, and the final
  report. Load at the start of any task whose brief says "worker-pr". The
  repo's own rules come from the repo skill or file the brief names.
---

# Worker PR

You implement exactly one change, described in your brief, as one pull request. Someone else (the verifier) checks it independently and merges it. Your job ends when the PR is green and ready for them.

Your brief gives you: **repo**, **base branch**, **branch**, **work directory**, **issues**, **repo rules** (a file in the repo to read first), **tests/e2e to run**, **visual: yes/skip**, and the **change itself**. If any of these is missing or contradicts this skill, the brief wins; if the brief is unclear, stop and report instead of guessing.

## Hard rules

- **Never merge.** Never post the verifier's status (its name is in the repo rules). When the verifier's status is the only thing blocking the merge, you are done.
- **Stay in scope.** Do exactly what the issue and brief ask. Anything extra you notice goes in the PR body under `## Suggestions (not done)`, never into the diff.
- **Never edit instruction files** (`CLAUDE.md`, `AGENTS.md`, `.claude/**`, `.github/workflows/**`) unless the brief says to. If your change makes a sentence in one stale, add `## Proposed instruction change (needs approval)` to the PR body with the exact wording.
- **Run long commands in the foreground** (installs, builds, tests, e2e) with a Bash timeout up to 600000 ms; split e2e by spec if needed. Never start one in the background and end your turn to wait: idle task sessions are killed and the work is lost. Don't end your turn until the PR is pushed.
- **Browser commands:** wrap every browser/playwright/chromium command in `timeout 120 …`. On a timeout, `pkill -f chromium`, retry once, then skip that screenshot and say so in the PR. Push the branch as soon as the first commit passes the checks, before any visual check.
- **No posting** to chats or channels while working; your final response is your report. Write in American English (color, center, behavior).
- **Never approve package install scripts** and never print secrets or `env`.
- **Honesty:** say "ran", "verified" or "tested" only for commands you actually ran in this session, and name them.

## Keep output small

Everything you print stays in your context. Redirect noisy commands to a file (`cmd > /tmp/x.log 2>&1`), then `grep -nE "error|fail|passed|✘" /tmp/x.log | head -20` or `tail -20`. Never print a whole log or more than 30 lines of one. Don't Read generated files (lockfiles, build output, test-result dumps); search them. Report test runs as pass/fail counts plus the first failure. If your context is getting large, stop and report what you have.

## Steps

1. **Set up.** In the work directory from the brief: if it doesn't exist, make it a worktree off the shared base clone (only `git fetch` / `git worktree add` in the base clone; never check out or reset there). Branch from the latest `origin/<base>`. Set the git identity the repo rules give.
2. **Read** the repo rules file, then every file you will change and every place the same logic already lives. Before adding any component, service, directive, helper or style, find the existing building block that does that job (the repo's building-block list, if it has one, then search) and build on it. Never write a second implementation of something that exists, even in different code. If you fix a bug in one instance of a pattern, fix it in the shared element so every sibling gets it.
3. **Implement** with tests. While iterating, run only the specs for what you touched; on the final commit run the repo's affected-tests command.
4. **Check** every acceptance item in the brief, and run the lint, format and typecheck commands the repo rules list.
5. **Visual check** (when the brief says "visual: yes"): follow the repo rules for how to start the app and sign in, then make before/after pairs with `pr-screenshots/visual-pairs.sh` (see that skill): "before" always comes from `origin/<base>`, never your branch. Pass `--changed <shots>` for what your change is meant to alter, or `--no-change` for a refactor; the script fails if a pair contradicts that, and the verifier re-checks it. Paste its table and `visual-pairs` block under `## Visual verification` unchanged. Look at every after shot yourself before posting: a pair that differs as claimed can still show a broken page.
6. **E2E:** run exactly the specs the brief lists, the way the repo rules say (some changes need a local stack).
7. **Commit and push** (no force-push after review starts). Commit messages and the PR body follow the repo rules, including what issue line is or isn't allowed.
8. **Reuse audit** (before the review): list every export, component, directive, style mixin and signal/state field you added (`git diff origin/<base>... | grep '^+export'` and the like). For each, search the repo (and its building-block list) for something that already does that job, and record the result. Then, in every file you touched that now uses a shared home, look for what is left beside it doing part of the same job (its own pending/error flags, Escape or focus handling, translation, formatting, key handling) and remove it. Record both in `## Verifier notes`.
9. **Pre-push review in a fresh context:** a subagent (or `/code-review high`) gets only the brief's change section and your draft PR body, never your reasoning. Also give it the repo's building-block list. It must also answer: does this add a second implementation of an existing building block, leave part of a job beside the home it moved to, or fix one instance of a pattern while its siblings keep the bug? Fix every finding; dismiss one only if a second fresh pass agrees, and list dismissals in the PR.
10. **Open the PR** against the base branch, then hand it to the `monitor-pr` skill. Never end your turn while CI is running, a bot review is pending, or any review thread has no reply from you: wait in the foreground (`until <check>; do sleep 30; done`) and answer every thread (fix it, or explain with file:line evidence; a repo-rule violation is always fixed). Stop only when the verifier's status is the only remaining blocker.
11. **Clean up:** delete screenshots and other scratch files. Keep the work directory: the verifier may send a follow-up (see below).

## PR body

Use the repo's required sections. Always include: what changed and why (one short paragraph), `## Tests` (commands run and counts), `## E2E` (specs and why), `## Visual verification` (screenshots, or `Skipped: <reason>`), and `## References` naming the issues as the repo rules say. Add `## Reuse`: every new component, service, helper or style, and the existing building block you checked it against. Add `## Suggestions (not done)` if you have any.

Add `## Verifier notes` just before `## References` (or the repo's last section): the verifier's short reading guide (keep it under about 20 lines; facts with file:line, no prose):

- **Brief items:** each acceptance item → where it is done (file:line), or "n/a: <reason>".
- **New code:** every new export, component, directive, style or state field → the existing home you checked it against, or "extends <home>". The verifier fails the PR if a new export isn't named in the body.
- **Left beside a home:** what you searched for and removed, or "none found (searched: …)".
- **Siblings:** other places with the same pattern, and whether they get the change.
- **Look changes:** the pair names you claimed changed, or "none".
- **Look here:** the one to three spots most worth a reviewer's eye, and any risk.

## Follow-ups from the verifier

The verifier may send you a follow-up message in this same session after your report (a fix-up request). Treat it as a new brief for the same PR: same worktree, same branch, no new PR. Do exactly what it asks, rerun the affected checks, push (no force), reply to the verifier's comment, update `## Verifier notes` and the visual pairs if anything visible changed, then report again in the final-report shape.

## Final report

One message, in this shape:

`<ID> (<branch>): <PR link>. Tests: <counts>. E2E: <specs, result>. Visual: <done or skip reason>. Review: <clean after N rounds>. Status: ready for <verifier status>.`

If you are blocked, report the blocker and what you tried instead.
