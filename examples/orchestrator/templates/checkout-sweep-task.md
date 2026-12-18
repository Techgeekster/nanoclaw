## Checkout Sweep Task (reclaim disk from finished PRs)

Run weekly, or on demand when disk is tight. It deletes only checkouts whose
PR is confirmed merged or closed and that hold nothing unpushed. Everything
else is reported for Tia to decide on, never deleted.

```bash
ncl tasks create \
  --name "checkout-sweep" \
  --model haiku \
  --recurrence "0 4 * * 0" \
  --prompt "Reclaim disk under /workspace/agent. Report sizes first (du -sh on clones, cache, monitor-checkouts, work, repos, monitor-pr, and stray pawsavvy-* / PawSavvy directories at the root).

For every checkout directory in clones/, work/, repos/, monitor-checkouts/ and the stray ones at the group root (NOT repos/PawSavvy, the shared base clone, and NOT shared-cache/):
1. Find its branch (git -C <dir> branch --show-current) and its PR: gh pr list --repo <owner/repo> --head <branch> --state all --json number,state. If the directory is named by issue number, find the PR via the branch or gh pr list --search \"<issue-number> in:body\".
2. Classify:
   - DELETE: PR state is MERGED or CLOSED, git status --porcelain is empty, and git log @{u}.. is empty (or the upstream branch is gone because it was merged).
   - KEEP-ACTIVE: PR is OPEN, or the directory was modified in the last 3 days.
   - REVIEW: no PR found, uncommitted or unpushed work, or anything ambiguous.
3. Remove DELETE ones with git worktree remove --force <dir> (if a worktree) or rm -rf <dir>. Only the exact directory, never a parent. Then git -C /workspace/agent/repos/PawSavvy worktree prune.
4. For cache/: delete only node_modules directories, screenshots, playwright-report, test-results and coverage output older than 7 days. Never delete prd-*/ documents.

Send Ruby one short message: space freed, number deleted, and a list of the KEEP-ACTIVE and REVIEW directories with size and the reason. Do not delete REVIEW items."
```
