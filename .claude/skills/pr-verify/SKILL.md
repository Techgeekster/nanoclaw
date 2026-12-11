---
name: pr-verify
description: Independently verify a worker's pull request and, if everything passes, post the verifier status, squash-merge it pinned to the verified head, close its issues and close the worker's session. One command, one-line-per-check summary; full logs stay in files. Rules and commands come from the target repo's `.pr-verify.json` on its base branch. Use when acting as the verifier/orchestrator for agent PRs.
---

# PR verify

```bash
.claude/skills/pr-verify/scripts/pr-verify.sh --repo OWNER/NAME --pr N --clone <local clone> \
  [--merge] [--issues "N N"] [--session <worker session id>] [--note "text"] [--delete-branch]
```

Without `--merge` it only checks and prints. With `--merge`, and only when every check passes, it posts the status, comments, squash-merges with `--match-head-commit`, closes the listed issues ("Fixed by #N.") and closes the worker session through `ncl`.

`--clone` is a full clone of the repo with dependencies installed. The script checks out the PR head detached and never pushes.

## What it checks

1. The PR is open and not a draft.
2. It merges cleanly into the base (`git merge-tree`).
3. Every `requiredChecks` CI check is `SUCCESS` on the head.
4. No unresolved review threads.
5. It adds no file matching `forbidNewFiles`.
6. The PR body matches none of `forbidBodyPatterns`, and no added line matches a `singleHome` pattern outside that building block's home. Rule files (`.pr-verify.json`, `.consolidation-audit.json`), test files (`*.spec.*`, `*.test.*`) and any globs in the top-level `singleHomeIgnore` array are never scanned, since they quote the patterns.
7. The PR body has a `## Verifier notes` section (the worker-pr skill's format), and every new export in the diff (outside spec, test and story files) is named somewhere in the body. Turn this off with `"verifierNotes": false`. The notes are printed at the end of the summary: read them first.
8. Visual evidence: when the body has a `visual-pairs` block (from `pr-screenshots/visual-pairs.sh`), the "before" commit must be on `origin/<base>` and the "after" commit on the branch, and every pair is downloaded and compared: a pair claimed changed must differ, every other pair must be identical, and missing images fail. Screenshots without the block fail; `Skipped: <reason>` passes and prints the reason for you to judge.
9. The `setup` commands, then each of `checks`, pass on the PR head. `$BASE_REF` is set to `origin/<base>` for affected-only commands.

## `.pr-verify.json` (in the target repo, read from the base branch)

```json
{
  "statusContext": "pawsie-verify",
  "requiredChecks": ["test", "gitleaks"],
  "forbidNewFiles": ["e2e/**/*.spec.ts"],
  "forbidBodyPatterns": [{ "pattern": "(?im)^\\s*closes\\s+#\\d+", "why": "issue line" }],
  "singleHome": [{ "name": "popup", "pattern": "@angular/cdk/overlay|cdkConnectedOverlay", "allowedPaths": "libs/design-system/src/lib/popover/" }],
  "setup": ["rm -rf build-cache"],
  "checks": [{ "name": "tests", "run": "npx nx affected -t test lint --base=$BASE_REF" }]
}
```

The config comes from `origin/<base>`, never from the PR head, so a PR cannot change what verifies it.

## Still on you: compliance review

The script covers the mechanical checks. Making sure the worker followed the rules is the verifier's job, not the worker's. Start from the printed verifier notes and spot-check each claim against the diff (a wrong claim is itself a reason to send it back), then answer each of these in the merge note:

1. **Scope:** does it do what the issue asks, and nothing else?
2. **Reuse:** does it add a component, service, directive, helper or style that does the job of an existing one? List every new one and name the existing building block you checked it against (the repo's `.consolidation-audit.json` lists them). A second implementation of a building block blocks the merge, however different the code looks: send it back to be built on the shared one. When the PR creates or extends a home, read each consumer it touches: a consumer that still does part of the home's job itself (its own Escape, focus, close or error handling next to a home that owns it) is a second implementation too. Checking imports alone is not enough.
3. **Siblings:** when the PR fixes a bug in one instance of a pattern, did it fix the shared element (or every sibling)? If not, send it back.
4. **Brief compliance:** every point in the brief and the issue is done, or the PR says why not.
5. **Risk:** redirects, auth, migrations, data deletion, instruction-file edits.

If something needs a decision, stop and ask instead of merging.

**Sending it back:** post the verifier comment on the PR, then send the fix-up into the worker's own session so it keeps its context: `ncl sessions send --id <session> --text "Fix-up on PR #N: do what the verifier's latest comment asks (gh pr view N --comments)…"`. Don't close the session until the PR merges (pass `--session` only with `--merge`). Start a fresh task only if the session is gone or stuck.

Exit codes: `0` pass (merged with `--merge`), `1` a check failed or merge failed, `2` bad arguments or setup.

## After a wave: the manual test doc

When the last PR of a wave merges, write the human tester a manual test doc before telling them the wave is ready. Don't wait to be asked.

1. **Collect what changed:** every PR merged in the wave, with its linked issues and PR body (what changed, screenshots). Group rows by feature, not by PR.
2. **Scope to the current milestone's screens** (ask if unsure); never add rows for areas the milestone doesn't cover.
3. **Include only what changed.** Leave out anything that passed in the previous test round and wasn't touched since; say so in one line with a link to that round's doc. Carry over checks that failed or were never run, in a final "Carried over" section.
4. **Write it as a Claude Doc** (docs connector): title "<Project> re-test N: <themes> (<env>)", a "Before you start" section (environment URL, accounts or aliases to use, sizes and themes, how long emails take), then one section per feature. Each opens with one sentence on what changed and the PR number, then a table: `# | Steps | Expected | Result | Result response`.
5. **Rows are concrete:** exact clicks and inputs, one observable expected result each, at the sizes, themes and languages the change affects. Cover keyboard access when a control changed, and both the new behavior and the old one it must not break.
6. **Flag what you noticed while verifying** but didn't fix (e.g. something odd in a screenshot) as a carried-over row asking the tester to confirm.
7. **American English.** Then send the tester the link with one line. When they fill in results, read the doc, file issues for every Fail and every "needs a decision" note, and start the next wave.
