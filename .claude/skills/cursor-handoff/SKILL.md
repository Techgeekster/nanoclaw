---
name: cursor-handoff
description: Hand supervision of the NanoClaw agents to Cursor when the operator's Claude session usage runs out. Write the handoff doc at 85%, give it to Tia at 95%, delete it after the reset. Use at the start of any supervising session, or on "cursor handoff".
---

# Cursor handoff

Ruby and Pawsie fall back to Cursor on their own (`PROVIDER_FALLBACK_GROUPS`). This skill covers the operator session (Claude Code) that supervises them, which has no fallback.

1. **Watch.** At the start of a supervising session, run a background watcher on `groups/pawsavvy/.usage.json` (`claude.session.percent`; the host rewrites it every 5 minutes). Any group's `.usage.json` works. If Tia gives a number, hers counts, since the file can lag.
2. **At 85%:** write `~/cursor-handoff.md` from [template.md](template.md). Rewrite "What's in flight right now" with current PRs, tasks and session ids. Set the reset time from `claude.session.resetsText`.
3. **At 95%:** refresh the in-flight list if it changed, then tell Tia to run `cursor-agent` in `~/Code/nanoclaw-v2` (`cursor-agent login` first if asked) and paste the doc.
4. **After the reset:** read `~/cursor-handoff-result.md` if Cursor wrote one and act on it, then delete `~/cursor-handoff.md` and the result file. Never delete `template.md`.

Keep the template's hard rules in step with `CLAUDE.md` and the orchestrator rules. If they change, update the template in the same change.
