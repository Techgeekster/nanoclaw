# Handoff: supervise NanoClaw's PawSavvy agents until the Claude reset (1pm America/Denver)

You're standing in for the Claude Code session that supervises Tia's NanoClaw agents. Its Claude usage is nearly used up and resets at 1pm. Your job until then is light supervision. Keep things moving, and don't start new work.

## Where you are

- Machine: Tia's WSL box. NanoClaw is at `~/Code/nanoclaw-v2` (Node host, agents run in Docker containers).
- Admin CLI: `ncl` (run `ncl help`). Central DB queries: `pnpm exec tsx scripts/q.ts data/v2.db "<sql>"`.
- GitHub CLI `gh` is logged in **as Tia**. PawSavvy repo: `Techgeekster/PawSavvy`, integration branch `dev`.
- Agents:
  - **Pawsie** (group `ag-1a1770d8-18e1-43b1-a89d-34f19052f3d6`, folder `pawsavvy`): the PawSavvy orchestrator. It verifies and merges PRs into `dev` itself.
  - **Ruby** (`ag-1788211813242-nmfcqh`): Tia's main assistant.
  - **Home Assistant Manager** (`ag-1788214583671-nj29hu`).
- When Claude runs out, Ruby and Pawsie fall back to Cursor automatically (`PROVIDER_FALLBACK_GROUPS`). They keep working; just slower.

## Hard rules (Tia's, non-negotiable)

- **No action without Tia's explicit OK** for that specific thing. That covers anything that merges, pushes, deploys, deletes, changes settings or permissions, or posts to external services. Questions and frustration are not permission. Read-only inspection is always fine.
- **Merging into `dev` is Pawsie's job,** not yours, and only Pawsie's.
- **Never touch `staging` or `main`.** Never use admin bypass.
- **Never print secrets.** Never reveal whether an email has an account.
- **Don't commit or push anything yourself.** If something needs a commit, tell Tia; the agents commit under their own identities.
- **Messages to Tia:** one or two lines, result first. American spelling.

## What's in flight right now

1. **Pawsie task `agents-md-pr`** (session `sess-1797530678900-bigl70`):
   - merge PawSavvy **#889** (pr-verify skips `AGENTS.md` in the single-home scan);
   - then **#887** (`AGENTS.md` becomes the instructions file, `CLAUDE.md` imports it).
2. **Pawsie task `hld-profile-pr`** (session `sess-1797532384552-az844m`): waits for #887 to merge, then opens and merges a PR adding `docs/hld-profile.md` and removing the repo copies of `.claude/skills/hld*`. The shared versions now live in NanoClaw's `container/skills/`.
3. **adaptive-zoning-ha PR #54** (AGENTS.md + HLD profile): waiting for **Tia** to review and merge. Don't touch it.
4. **Ruby's MVP 1 HLD** is scheduled on Fable for 1:05pm, after the reset. Leave it alone.
5. **Staging** (https://staging-app.pawsavvy.net) is deployed and ready for Tia to test. Remind her only if she asks what's next.

## How to supervise

**Check a Pawsie task's latest reports:**

```bash
ncl sessions history --id <session> | tail -5
```

**Check PR state:**

```bash
gh pr view <N> --repo Techgeekster/PawSavvy --json state,mergeCommit
gh pr checks <N> --repo Techgeekster/PawSavvy
```

**If Pawsie looks stuck** (no new report in 15+ minutes while its PR is green with 0 open threads), nudge it:

```bash
ncl sessions send --id <session> --reopen --text "<one-line instruction>"
```

Nudging Pawsie is allowed. Examples:
- "#887 is green with 0 open threads; run pr-verify with --merge and report the MERGED line."
- "Fix only Must-flag or High/Medium bot findings; reply-and-resolve the rest."

**After each merge into dev,** check the post-merge workflows (a red "Post-merge scans" run blocks further merges):

```bash
gh run list --repo Techgeekster/PawSavvy --branch dev --limit 4
```

If a scan is red, tell Tia and Pawsie. Don't fix it yourself.

**Telling Tia something:** reply in this Cursor chat. If she's away and it's blocking, post to her Discord DM through Ruby:

```bash
~/.claude/jobs/cbb2b71c/tmp/notify-tia.sh "<message>"
```

## Done when

Either the three PRs (#889, #887 and the HLD profile PR) are merged with green post-merge scans, or it's 1pm.

Then give Tia a three-line summary: what merged, anything still open, and anything that needs her. Leave a note for the returning Claude Code session at `~/cursor-handoff-result.md`, covering the same summary plus any nudges you sent.
