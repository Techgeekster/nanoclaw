---
name: rtk-check
description: Check how rtk (the Bash-output compressor in agent containers) is doing on this NanoClaw install — wiring per agent group, how often the hook rewrites commands, error rates with and without rtk, measured token savings, and which common commands rtk leaves alone. Read-only. Use when the user asks for an rtk check, rtk savings, or whether rtk is working or breaking anything.
---

# rtk check

A read-only health and savings report for [rtk](https://github.com/rtk-ai/rtk), set up by `/add-rtk`. It reads Claude transcripts for the rewrite and error lines. For Cursor it counts completed shell calls and how many printed `rtk: command not found` (that number should stay 0). Savings are listed per provider database (Claude, Cursor, Codex). Background and why we use it: `FORK-README.md`, section 7.

## Step 1 — Run the report

From the project root:

```bash
python3 .claude/skills/rtk-check/scripts/rtk-report.py --since <YYYY-MM-DD>
```

`--since` defaults to 7 days ago. Use the date of the last check if the user knows it.

For each agent group it prints:

| Line | Meaning |
|---|---|
| `wiring` | `mount`, `PATH`, `hook`: rtk is wired (all should be `ok`). `persistent-db`: savings survive container exit. `warning-suppressed`: rtk's "no hook installed" warning is kept out of command output |
| `transcripts` | Bash calls in the agent's Claude transcripts since the date, and how many the rtk hook rewrote |
| `error rate` | Share of failed Bash calls with and without rtk, plus `rtk-not-found` (PATH broken) and hook failures |
| `rtk filters used` | Which rtk filters ran (`git`, `grep`, `read`, `curl`, …) |
| `most common commands rtk left alone` | Candidates for an rtk filter or a different habit |
| `measured savings` | Tokens in and out from the group's persistent rtk database |

## Step 2 — Interpret

- **Wiring not `ok`:** re-apply that step from `.claude/skills/add-rtk/SKILL.md`. It usually means an update or a group rebuild dropped it.
- **`rtk-not-found` above 0:** PATH in that group's `settings.json` no longer matches the image. Fix it (see add-rtk).
- **Error rate with rtk well above without:** look at the failures before blaming rtk. Rewritten commands are usually longer chains, so they fail a bit more often for ordinary reasons (a `grep` with no match, a missing folder, `gh` not logged in). Only output that rtk itself mangled counts against it. To list the failures, read the `tool_result` entries with `is_error` whose `tool_use_id` matches a `PreToolUse:Bash` hook attachment saying `RTK auto-rewrite`.
- **`persistent-db=not set`:** each container keeps rtk's stats in its home folder, which is deleted when the container exits, so nothing is measured. Offer the fix in Step 3.

## Step 3 — Persistent savings data (one-time, needs the user's OK)

This changes agent settings, so ask first. For each group, add two env entries to `data/v2-sessions/<group-id>/.claude-shared/settings.json`. That folder is mounted read-write at `/home/node/.claude` and survives container exits:

```bash
SETTINGS="data/v2-sessions/<group-id>/.claude-shared/settings.json"
jq '.env.RTK_DB_PATH = "/home/node/.claude/rtk/history.db" | .env.RTK_SUPPRESS_HOOK_WARNING = "1"' \
  "$SETTINGS" > "$SETTINGS.tmp" && cat "$SETTINGS.tmp" > "$SETTINGS" && rm "$SETTINGS.tmp"
```

rtk creates the folder itself. All of a group's containers share the one SQLite file on the same host disk, which is safe. The report reads it from the host at `data/v2-sessions/<group-id>/.claude-shared/rtk/history.db`. Like the rest of the rtk setup, it takes effect as containers restart, so don't restart anything.

## Step 4 — Report to the user

Keep it short:
- One line per agent: wiring status, how many Bash calls rtk rewrote (the share of all calls), and measured tokens saved, or "not measured yet".
- Anything broken, and the fix.
- At most one or two suggestions, for example a common command rtk leaves alone that has an rtk filter (`rtk --help` lists them) worth recommending in that agent's instructions.

Then update the rtk section of `FORK-README.md` if anything about the setup changed.
