# Onboarding: Tia's NanoClaw fork

Welcome. This document is for a developer (or a Claude session) who is new to this fork and needs to understand it before changing or updating anything. It explains what NanoClaw is, how this particular install is set up, how work flows through it, every way it differs from upstream and **why**, and the rules and gotchas learned the hard way.

- **Fork:** `Techgeekster/nanoclaw` (public). **Upstream:** `nanocoai/nanoclaw`.
- **Last reviewed:** 2026-12-19 (Avast access for Unifi Manager, section 7; egress filter in front of OneCLI, section 7; Iron entries marked parked). Before that: 2026-12-17 (Pawsie `outage-review` skill). Prior note: 2026-12-04, after upstream release v2026.11.0 (78 commits on top at that point).
- **Keep this file current.** `CLAUDE.md` tells every Claude session to update it whenever a fork customization changes or NanoClaw is updated. If you change something here, update the relevant section in the same change.

> This repo is public. Don't put secrets, personal details, or private repo contents in this file.

---

## Contents

1. [NanoClaw in five minutes](#1-nanoclaw-in-five-minutes)
2. [This install at a glance](#2-this-install-at-a-glance)
3. [The agents](#3-the-agents)
4. [How work flows](#4-how-work-flows)
5. [Where things live](#5-where-things-live)
6. [Day-to-day operations](#6-day-to-day-operations)
7. [Configuration that is not in git](#7-configuration-that-is-not-in-git)
8. [Code changes in this fork](#8-code-changes-in-this-fork)
9. [Updating NanoClaw](#9-updating-nanoclaw)
10. [House rules](#10-house-rules)
11. [Gotchas and lessons learned](#11-gotchas-and-lessons-learned)
12. [Glossary](#12-glossary)

---

## 1. NanoClaw in five minutes

NanoClaw is a personal AI assistant platform. One **host** process (Node, run as a systemd service) connects to chat platforms and runs AI **agents**, each inside its own Docker **container**.

The path of a message:

1. Someone writes in a Discord channel. A **channel adapter** on the host receives it.
2. The **router** works out which **agent group** that channel is wired to, and which **session** (one per thread) should handle it.
3. The host writes the message into that session's `inbound.db` (SQLite) and wakes the session's container, starting one if needed.
4. Inside the container, the **agent-runner** (Bun) reads the message, runs Claude (via the Claude Agent SDK, i.e. Claude Code), and writes replies to `outbound.db`.
5. The host polls `outbound.db` and delivers the replies back through the adapter.

Key ideas:
- **Everything is a message.** Host and container talk only through those two SQLite files. There is no other IPC.
- **The central DB** (`data/v2.db`) holds users, roles, agent groups, channel wiring, scheduled tasks, container configs and approvals.
- **`ncl`** is the admin CLI for the central DB: `ncl groups list`, `ncl tasks list`, `ncl sessions list`, and so on. Agents can use a scoped version from inside their containers.
- **Secrets never reach agents.** A **credential gateway** (OneCLI here) injects API keys into outgoing requests at the network boundary.
- **Skills** extend things. `.claude/skills/` holds operator skills (for Claude Code on the host, e.g. `/update-nanoclaw`, `/debug`). `container/skills/` holds skills mounted into every agent.

For depth, read `CLAUDE.md` (the project's developer guide), then `docs/architecture.md`. `docs/` has a document for nearly every subsystem.

---

## 2. This install at a glance

| | |
|---|---|
| Host | Linux (WSL2), checkout at `~/Code/nanoclaw-v2` |
| Service | systemd user unit `nanoclaw-v2-a69ebab7` (container names start with `ncl-a69ebab7-`) |
| Channels | **Discord only**, with **five bots**: a main bot plus `ha`, `robert`, `pawsie` and `unifi` (`DISCORD_INSTANCES=ha,robert,pawsie,unifi`) |
| Credential gateway | OneCLI (`NANOCLAW_GATEWAY_PROVIDER=onecli`), running as the `onecli` and `onecli-postgres-1` containers |
| Agent provider | Claude (`DEFAULT_AGENT_PROVIDER=claude`); default model `claude-sonnet-5` unless a group overrides it |
| Agent image | Built locally with `./container/build.sh` (`NANOCLAW_HARDENED_IMAGE=false`) |
| Timezone | `America/Denver` |
| Extra containers | `ha-ws-bridge` (the Home Assistant bridge, see the `add-ha-bridge` skill) |

**Important for a fresh clone:** `groups/`, `data/` and `.env` are all gitignored. Cloning this repo gives you the code and skills but **none** of the agents, their memory and instructions, the database, or the settings. Those exist only on the machine running the install (and in the Google Drive backups made by the `drive-backup` tasks).

---

## 3. The agents

| Agent | Folder | Model | Discord bot | Role |
|---|---|---|---|---|
| **Ruby** | `groups/dm-with-tia` | Opus | main | The main assistant and **orchestrator**: Tia's DM, several project channels, the PawSavvy software project (planning, dispatching worker tasks, monitoring PRs), research and daily briefings. Has global `ncl` access. |
| **Home Assistant Manager** | `groups/home-assistant-manager` | Sonnet | `ha` | Looks after the home's Home Assistant install, with nightly update checks and maintenance tasks |
| **Robert** | `groups/robert` | Sonnet | `robert` | Email organizer for two mailboxes; replies when a message contains "organize", plus daily organize runs. OneCLI grants trimmed 2026-12-18 to only the Anthropic key, both Gmail connections and Google Drive (*why:* Tia — an email agent shouldn't hold Fly/Supabase prod, GitHub, Vercel and the rest) |
| **Pawsie** | `groups/pawsavvy` | Opus | `pawsie` | PawSavvy milestone orchestrator (created 2026-12-16, design doc https://claude.ai/artifact/QLFApRcyq1Ya8C18U5Rwwb): dispatches worker tasks, verifies and merges PRs into `dev`, promotes releases to staging. Its PawSavvy skills (`pr-verify`, `consolidation-audit`, `pawsavvy-workflows`, `worker-pr`, …) and build `templates/` are group-private copies it may edit itself, because Tia wants it to tune skills as it goes. Group `cli_scope` stays `group`. Wired to #paw-savvy-development (answers every message; Ruby is wired there too but answers only when @mentioned). OneCLI agent `Pawsie` (identifier = group id) has the `github-app` connection plus the `Supabase Api Development`, `Anthropic`, `Cursor` and `Cursor models` secrets (Tia, 2026-12-16); falls back to Cursor like Ruby. |
| **Unifi Manager** | `groups/unifi-manager` | Sonnet | `unifi` | Home network (UniFi) helper, created 2026-12-18. Display name renamed from `unifi-manager` to "Unifi Manager" on 2026-12-19, to match "HA Manager"; the folder and destination name stay `unifi-manager`. In the provider fallback with Ruby and Pawsie (section 7). Has the rtk mount, hook and env entries (added 2026-12-18). Wired to #home-networking, where it answers every message; Ruby is wired there too but answers only when @mentioned (same pattern as #paw-savvy-development). Reads Avast's logs read-only (2026-12-19; section 7, "Avast access for Unifi Manager"). |

Each agent's personality and standing instructions are in its folder (`CLAUDE.md`, `instructions.prepend.md`, `memory/`). Its container config (model, MCP servers, mounts, packages) is in the central DB; see it with `ncl groups config get --id <group-id>`.

### Scheduled tasks (as of 2026-12-03)

See them with `ncl tasks list`. Tasks are stored in the central DB, not in git.

| Agent | Tasks |
|---|---|
| Ruby | daily AI news briefing (Sonnet), two daily learning lessons (Sonnet), weekly PawSavvy competitor watch and review, weekly checkout sweep (cleans up old git worktrees), weekly OAuth re-auth reminder, nightly Drive backup of the groups folder. Plus one-off worker and watcher tasks for PawSavvy work, created and removed as needed. |
| Home Assistant Manager | nightly HA update, weekly Jellyfin session cleanup, nightly workspace backup |
| Robert | two daily email-organize runs, nightly workspace backup |
| Pawsie | nightly workspace backup at 4:45 AM (haiku) to 'Pawsie NanoClaw Backup'. It skips the code checkouts (`clones`, `repos`), `node_modules`, screenshots (`shots*`), `cache`, `shared-cache` and `tmp`, since those are large and can be rebuilt (added 2026-12-19) |
| Unifi Manager | nightly workspace backup at 4:55 AM (haiku) to 'Unifi Manager NanoClaw Backup' (added 2026-12-19) |

All the workspace backups copy Robert's task: Daily, Weekly and Monthly folders on Drive, pruning only after a successful upload, and one report line to Tia every run. *Why:* Tia wants every agent backed up.

---

## 4. How work flows

### Ruby is persistent; heavy work runs as tasks
Ruby's main conversations stay small. Anything large (writing code, reviews, research) is handed to a **task** (a separate short-lived session with its own container) or a **sub-agent**. The task does the work, posts a one-line result, and exits. This keeps Ruby's context from filling up and lets cheaper models do the bulk of the work. Background: `CONTEXT_MANAGEMENT.md`.

- **Task templates** in `groups/dm-with-tia/templates/` are reusable briefs for each kind of job: `code-task`, `code-review-task`, `unit-test-task`, `e2e-test-task`, `design-task`, `prd-task`, `hld-task`, `research-task`, `checkout-sweep-task`, and others. Workers are told to follow them.
- **Task posts land in the thread the work started in** and are prefixed with the task's name, e.g. `[monitor pr 292] CI green`. Both behaviours are fork changes (see section 8).

### Model and cost policy
- Models are chosen by **tier**: *light* (lookups, searches, summaries, checks), *standard* (the default: code, reviews), *heavy* (complex architecture, security, migrations, a bug standard failed) and *premium* (only when Tia says so). On Claude these are Haiku, Sonnet, Opus and Fable. `haiku`/`sonnet`/`opus`/`fable` still work as names for the tiers.
- **Ruby** runs at the *heavy* tier (Opus on Claude) because orchestration needs judgment.
- **Sub-agents** default to *standard*. An agent can name a different tier for a sub-agent.
- **Tasks** can choose `--model light|standard|heavy|premium` (or `haiku|sonnet|opus|fable`). Watchers and backups use light, research and briefings use standard.
- **Premium** (Fable on Claude) is blocked for sub-agents and tasks unless Tia approves it, on every provider.
- **Provider fallback:** when Claude is out of usage, Ruby and Pawsie keep working on Cursor, on Opus (section 7). Codex is skipped since 2026-12-16. Other agents are not in the fallback list and keep ordinary tier routing.
- **rtk** shrinks command output before agents read it, on Claude, Codex and Cursor (section 7).
- **Autocompact at 400k tokens**, so long sessions don't keep losing detail (section 7).

### The PawSavvy software workflow
PawSavvy is a separate private app repo that Ruby's workers build. The repo itself is not described here. The NanoClaw side looks like this:
- Ruby keeps checkouts under `groups/dm-with-tia/repos/` and gives each worker its own git worktree under `groups/dm-with-tia/clones/`.
- A worker runs all the local gates (lint, typecheck, unit and e2e tests) and pushes **once**, when everything passes, to save CI minutes.
- The **`monitor-pr`** skill watches the PR's CI and bot reviews, fixes problems in batches, and removes its checkout when done.
- **`ncl test-envs`** gives workers a disposable local Supabase stack to test against, without the container ever touching Docker.
- **Frontend changes** need screenshots (desktop light and dark, tablet, mobile dark) with zero console errors (`frontend-engineer` skill).

---

## 5. Where things live

| Path | What | In git? |
|---|---|---|
| `src/` | Host code (Node/TypeScript) | yes |
| `container/agent-runner/` | Code that runs inside agent containers (Bun) | yes |
| `container/skills/` | Skills mounted into every agent | yes |
| `.claude/skills/` | Operator skills for Claude Code on the host | yes |
| `docs/` | Architecture and subsystem docs | yes |
| `groups/<folder>/` | Each agent's instructions, memory, templates, tasks, checkouts | **no** |
| `data/v2.db` | Central database | **no** |
| `data/v2-sessions/<group-id>/` | Per-session DBs, plus `.claude-shared/settings.json` (Claude Code settings for that agent) | **no** |
| `.env` | Install settings and Discord tokens | **no** |
| `~/.config/nanoclaw/mount-allowlist.json` | Host folders agents may mount (rtk; Avast `log` and `hns`, read-only) | **no** |
| `~/.local/share/nanoclaw-tools/rtk/` | The rtk binary | **no** |
| `logs/` | Host and setup logs | **no** |

---

## 6. Day-to-day operations

```bash
# Service
systemctl --user status|restart nanoclaw-v2-a69ebab7

# Logs: errors first, then the full routing log
tail -f logs/nanoclaw.error.log
tail -f logs/nanoclaw.log

# What's running
docker ps                     # one ncl-a69ebab7-sess-* container per active session
ncl sessions list
ncl tasks list
ncl groups list

# Central DB queries (use this, not the sqlite3 CLI)
pnpm exec tsx scripts/q.ts data/v2.db "select id, folder from agent_groups"

# Development
pnpm run build && pnpm test                     # host
cd container/agent-runner && bun test           # agent-runner
./container/build.sh                            # rebuild the agent image
```

- **Restarting an agent** (`ncl groups restart --id <id>`) kills its running sessions mid-work, including PawSavvy workers. Check `docker ps` and ask first. Most config changes take effect on a container's next start anyway.
- **Container logs disappear** when a container exits. To see what an agent did, look in its session DBs (`messages_in` / `messages_out`) or its conversation exports in `groups/<folder>/conversations/`.
- The `/debug` skill walks through common container problems.

---

## 7. Configuration that is not in git

These are the easiest things to lose. If you rebuild the install, recreate them.

### `.env` choices

| Setting | Value | Why |
|---|---|---|
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | `400000` | Agents compact their context at 400k tokens instead of 140k, so long PawSavvy sessions keep more detail. Applies to all models; one with a smaller context window compacts at its own limit. The host passes it into every container at spawn. (2026-12-03) |
| `NANOCLAW_CROSS_SESSION_ECHO` | `off` | By default NanoClaw copies each thread's messages into the agent's other sessions. Off means each thread sees only itself: no cross-thread confusion, fewer tokens. |
| `DISCORD_INSTANCES` + `DISCORD_*_HA` / `_ROBERT` / `_PAWSIE` / `_UNIFI` | `ha,robert,pawsie,unifi` + secrets | The four extra Discord bots (`unifi` added 2026-12-18 for Unifi Manager) |
| `NANOCLAW_TESTENV_PORT_BASE` | `56000` | Port range for `ncl test-envs` Supabase stacks |
| `NANOCLAW_DEFAULT_MODEL` | `claude-sonnet-5` | Model for any group that doesn't set one |
| `NANOCLAW_ABSOLUTE_CEILING_MS` | `3000000` (50 min) | The host kills a container after this long with no agent activity (default 30 min). Long test runs and e2e waits look idle, and on 2026-12-03 six PawSavvy workers were killed mid-task at 30 min. Tia chose 50. |
| `USAGE_MONITOR_GROUPS` | `dm-with-tia` | Agent groups whose containers report Claude and ChatGPT usage (see "Usage monitor" below). (2026-12-03) |
| `USAGE_TOPIC_CHANNELS` | `general,paw-savvy,home-assistant` | Discord channels whose topic shows live usage. The bot wired to each channel needs Manage Channels there. (2026-12-03) |
| `PROVIDER_FALLBACK_GROUPS` | `dm-with-tia,pawsavvy,unifi-manager` | Agent groups that switch to Codex, then Cursor, when Claude is out of usage (see "Provider fallback" below). Empty means off. (2026-12-03) |
| `PROVIDER_FALLBACK_SKIP` | `codex` | Providers left out of the fallback chain, so Ruby goes Claude → Cursor. A group's own provider is never skipped. Read live, but only the code from 2026-12-16 on knows it. *Why:* on 2026-12-16 Claude ran out of credits, Ruby moved to Codex (ChatGPT Go), and Codex couldn't handle her work. Remove the line to put Codex back. (2026-12-16) |

### rtk: compressed command output for agents (2026-12-03)

**What it is.** [rtk](https://github.com/rtk-ai/rtk) sits in front of every Bash command an agent runs and shrinks the output before the model reads it. For example, a 300-line `npm test` log becomes the failures and a summary, and `git status` becomes a compact list. rtk is a plain program, not an AI, so it costs nothing to run.

**Why we use it.** Industry practice (DoorDash reported a 98% cut in search-grounding costs this way) is to do the cheap fetching and filtering *without* an LLM and give the model only the distilled result. For this install, most tokens go on command output from PawSavvy workers running builds, tests and git. rtk claims 60–90% less command output.

**First check (2026-12-05).** Over its first two days the hook rewrote 875 of 3,565 Bash calls (25%), mostly `grep`, `git`, `ls` and file reads, with no PATH or hook failures. The error rate on rewritten commands was ordinary: the failures we looked at were missing folders, `grep` with no match and `gh` not logged in, not rtk. Token savings couldn't be measured yet, because each container kept rtk's stats in its home folder, which is deleted when the container exits.

**How it's wired** (all three agents):
1. **Binary:** the open-source `rtk-oss` build, v1.2.1, static Linux, checksum-verified, at `~/.local/share/nanoclaw-tools/rtk/rtk`. Its telemetry is off by default. The version is pinned and was at least 3 days old when installed, matching the project's supply-chain rule for npm packages.
2. **Allowlist:** `~/.config/nanoclaw/mount-allowlist.json` allows only that folder, read-only.
3. **Mount:** each group's container config mounts it at `/workspace/extra/rtk` (`ncl groups config add-mount … --container rtk --ro`). NanoClaw only allows extra mounts under `/workspace/extra/`.
4. **Claude settings:** each group's `data/v2-sessions/<group-id>/.claude-shared/settings.json` has two additions:
   - `/workspace/extra/rtk` at the front of `env.PATH`. The hook rewrites `git status` into `rtk git status`, so `rtk` must be found by name.
   - A `PreToolUse` hook on Bash: `test -x /workspace/extra/rtk/rtk && exec /workspace/extra/rtk/rtk hook claude; exit 0`. If the binary is missing, the hook does nothing and commands run normally.
   - `RTK_DB_PATH=/home/node/.claude/rtk/history.db`, so rtk's savings stats survive container exits (that folder is the group's `.claude-shared`, read from the host at `data/v2-sessions/<group-id>/.claude-shared/rtk/history.db`), and `RTK_SUPPRESS_HOOK_WARNING=1`, which keeps rtk's "no hook installed" warning out of command output. (Added 2026-12-05.)
5. **Codex and Cursor** (2026-12-03, `container/agent-runner/src/provider-fallback.ts`): when a container starts on Codex or Cursor and rtk is mounted, the agent-runner puts `/workspace/extra/rtk` first on `PATH` and adds the same guarded hook: a `PreToolUse` entry on `Bash` in `~/.codex/hooks.json` (`rtk hook codex`), or a `preToolUse` entry on `Shell` in `~/.cursor/hooks.json` (`rtk hook cursor`). These are the shapes `rtk init --codex` and `rtk init --agent cursor` write. The providers' own hook writers keep entries they don't own, so nothing in the Codex or Cursor skill payload changed.
6. **`rtk` on the image PATH** (2026-12-17, `container/rtk-wrapper.sh`, copied to `/usr/local/bin/rtk` by `container/Dockerfile`): a small wrapper that runs the mounted binary. When `RTK_DB_PATH` isn't set, it saves stats to the first mounted provider state dir (`~/.claude`, `~/.cursor`, then `~/.codex`), read on the host at `data/v2-sessions/<group-id>/.<provider>-shared/rtk/history.db`. *Why:* the Cursor shell only searches the image PATH and never got the agent-runner's PATH change, so every command the hook rewrote failed with `rtk: command not found`. On 2026-12-17 that hit 32 of Ruby's 279 Cursor shell calls and 22 of Pawsie's 118, and Cursor's savings were never recorded. `/rtk-check` now reports savings for each provider database and counts Cursor shell calls where rtk was not found. Group images pick up the change when they are next rebuilt on the new base image, which starts in the background at the next container spawn.

**Maintenance.** The full procedure is in `.claude/skills/add-rtk/SKILL.md`, and removal is in `REMOVE.md`. If the agent image's default PATH ever changes, update the PATH line in each `settings.json`. Ruby's `weekly-rtk-savings-report` task (Saturdays 9:00, Haiku) DMs Tia her own rtk stats and rtk's rough estimate of how much of the Max 5x quota it preserves; the point is to see whether a smaller plan would be enough. Run the **`/rtk-check`** skill for a health and savings report per agent (`.claude/skills/rtk-check/`); it also explains how to keep savings data across container restarts.

**New agent groups need all of add-rtk Step 4**, the `PreToolUse` hook as well as `PATH` and the env entries. Without the hook, rtk sits unused. *Why:* Pawsie (created 2026-12-16) got the mount, PATH and env but not the hook, so none of its ~1,800 Bash calls in its first day went through rtk. `/rtk-check` caught it as `hook=MISSING` and the hook was added 2026-12-17.

**`claude -p` with `--allowedTools` must allow the rtk forms too (2026-12-19).** Inside an agent that has the hook, a nested `claude -p` inherits it, so `git log` runs as `rtk git log`. `--allowedTools` matches the command text exactly, so a rewritten command falls outside a list like `Bash(git log:*)` and is held, which stalls a non-interactive run. List every form, for example `Bash(git log:*),Bash(rtk git log:*)`, and keep the list narrow. *Why:* Pawsie's `groups/pawsavvy/scripts/local-review.sh` held every allowed command this way, which parked PR #979. Pawsie fixed the script on 2026-12-19 by allowing the rewritten forms of `git log`, `git diff`, `gh pr diff` and `gh pr view`, still with nothing that posts.

### Usage monitor: alerts and channel topics (2026-12-03)

**What it is.** Live Claude and ChatGPT usage plus Cursor's availability, shown in the topic of #general, #paw-savvy and #home-assistant (e.g. `Claude 5h 11% · wk 14% · ChatGPT 22%/mo · Cursor ok · on Claude`), plus one DM to Tia when any usage window reaches 75%.

**Cursor part (2026-12-17).** Cursor has no usage API for individual plans: the Admin and Analytics APIs are Team/Enterprise only, and `api.cursor.com/v1/me` returns just the key name, user id and email (tested 2026-12-17 by briefly widening the OneCLI "Cursor models" route to `/v1/*`; it was put back to `/v1/models`). So the topic shows Cursor's state from the provider-fallback registry (`data/provider-fallback.json`) instead of a percentage: `Cursor ok`, `Cursor premium out until 9pm` (Composer still works) or `Cursor out until Dec 18 9:30am`. Tia asked for Cursor over Codex; the ChatGPT number was deliberately kept. Code: `formatCursor` / `cursorStatusFromFallback` in `src/provider-usage.ts`; the Claude poll in `src/provider-usage-claude.ts` also refreshes topics every 5 minutes so a Cursor block shows up even when no usage number changed (an unchanged topic is not re-sent to Discord).

**Why.** Tia wants to see usage at a glance and get warned before a limit hits. It is also the first piece of the provider fallback (`docs/plans/provider-fallback.md`).

**How it's wired.**
- **Claude numbers come from the host** (`src/provider-usage-claude.ts`): every 5 minutes it runs the operator's own `claude -p /usage --no-session-persistence` (0 tokens). That is the same claude.ai account as NanoClaw's gateway login, so it shows the shared total. Inside containers `/usage` can't see the subscription, because Claude Code there uses the gateway's stand-in token and prints a cost summary instead (found 2026-12-03).
- **Container** (`container/agent-runner/src/usage-monitor.ts`, on only when the host sets `NANOCLAW_USAGE_MONITOR=1`): every 5 minutes it reads `chatgpt.com/backend-api/wham/usage` through OneCLI (plan and usage window only). A state file at `/workspace/agent/.usage-monitor-state.json` keeps it to one check per 5 minutes across the group's sessions. It sends a `usage_update` system message only when the numbers change.
- **Host** (`src/provider-usage.ts`, `src/provider-usage-config.ts`): accepts `usage_update` only from groups in `USAGE_MONITOR_GROUPS`, saves the latest numbers to `data/provider-usage.json`, sends the 75% DM once per window, and PATCHes Discord channel topics at most once per 5 minutes per channel (Discord allows 2 edits per 10 minutes).
- **Agents can read it (2026-12-17).** Every save also writes `groups/<folder>/.usage.json` (Claude 5-hour, week and Fable-week windows with reset times, ChatGPT, current provider; no alert or topic data), seen in the container as `/workspace/agent/.usage.json`. The `hld` skill reads it to recommend when to run a Fable first pass (right after a 5-hour reset if the window is nearly used). `writeAgentUsage` in `src/provider-usage.ts`.
- **Cursor handoff for the operator (2026-12-17).** The `cursor-handoff` skill (`.claude/skills/cursor-handoff/`) has the operator session write `~/cursor-handoff.md` from its template at 85% Claude session usage, give it to Tia at 95% so Cursor (`cursor-agent`) can supervise until the reset, and delete it afterwards. Agents already fall back on their own, but the operator session did not, and Tia didn't want to babysit at the cutoff.
- **`reset-test-accounts` skill (2026-12-17).** `.claude/skills/reset-test-accounts/` deletes every PawSavvy dev account except Tia's and the e2e accounts, plus everything they own, in one transaction that follows foreign keys (`scripts/purge-accounts.js`, run inside the dev API machine over `fly ssh`). Tia asked for a repeatable way to reset accounts before account testing; deleting users through Supabase's admin API failed on `businesses_owner_user_id_fkey`.
- **Hooks in upstream files:** one line each in `src/container-runner.ts` (container env), `src/modules/index.ts` (import) and `container/agent-runner/src/index.ts` (start).
- **Why `/usage` and not an API:** Claude's built-in warnings come only at 90% for the 5-hour window, and calling the usage endpoint directly would mean handling gateway credentials outside Claude Code. Running it on the host needs the operator's Claude Code login on this machine; if that login changes accounts, the numbers stop matching Ruby's. `/usage` output is display text, so a Claude Code update could break the parser. If it does, the monitor logs a warning and skips Claude, and the topics keep showing the last good Claude numbers. This happened around 2026-12-09: Claude Code 2.1.34x added `· 1h 42m of 5h ·` / `· day 7 of 7 ·` parts to each line, and the topics sat at stale numbers until the parser was loosened on 2026-12-16 to skip any extra `· …` parts.

### Provider fallback: Claude → Codex → Cursor (2026-12-03)

**What it is.** When Ruby can't use Claude because of a usage limit, the same conversation continues on Codex (ChatGPT subscription). If Codex is also out, it continues on Cursor: first the Anthropic models billed through Cursor, then `composer-2.5` once Cursor's premium usage is out too. Each provider is used again as soon as its usage resets. Every switch and every return is announced in Tia's DM, and replies sent on a fallback end with a small `(via Codex · gpt-6-luna)` tag.

**Why.** Tia wants Ruby to keep working when the Claude 5-hour or weekly window runs out. Design and decisions: `docs/plans/provider-fallback.md`.

**Pawsie too (2026-12-16).** `PROVIDER_FALLBACK_GROUPS=dm-with-tia,pawsavvy`: Pawsie falls back exactly like Ruby (Claude → Cursor), and its OneCLI agent has the `Cursor` and `Cursor models` secrets. *Why:* Tia wants the orchestrator to keep working when the Anthropic subscription runs out.

**Unifi Manager too (2026-12-18).** `PROVIDER_FALLBACK_GROUPS=dm-with-tia,pawsavvy,unifi-manager`, and `unifi-manager` is in `cursorOpusFolders` (`config/model-tiers.json` and the built-in default in `src/provider-fallback-config.ts`). Its container config is `model: sonnet`, `effort: medium`, and its OneCLI agent has the `Cursor` and `Cursor models` secrets. On Cursor its chat runs on Opus and its tasks on Composer, like Ruby's and Pawsie's. *Why:* Tia wants it to keep working through Claude outages, the same as Ruby and Pawsie; she chose Sonnet as its everyday Claude model.

**Fixes after the Dec 17–18 night (2026-12-18).** *Why:* at 8:57pm Ruby pinned her own provider to Cursor with `update_config` (to stop Claude usage credits; Tia approved the card). The fallback only returns a session to the group's own provider, so after Claude reset at 11pm she stayed on Cursor until Tia noticed at 2:51am. Separately, Tia kept getting "Ruby switched to **Claude**" every 30–60 minutes while Ruby never left Claude.
- **Provider changes only at Tia's word:** Ruby's and Pawsie's instructions say to change provider only when Tia explicitly asks, never on their own or to save usage, and to tell her the pin stays until she says to switch back. (A code block on agent provider changes was tried the same day and removed: Tia wants to be able to tell them to switch; her approval card is the gate.)
- **Notices only for real switches:** `switchNotice` returns nothing when the stage is unchanged, so a task naming another model on the same provider no longer posts a "switched to" message.
- **Medium effort, always:** on a fallback, Ruby, Pawsie and Unifi Manager (`cursorOpusFolders`) keep their configured effort (medium) instead of the tier's (Codex heavy = high). Tia: "Opus at medium effort, never high."

**Codex skipped (2026-12-16).** `PROVIDER_FALLBACK_SKIP=codex` in `.env` takes Codex out of the chain, so Ruby goes straight from Claude to Cursor. *Why:* the first real Claude outage put Ruby on Codex (Go plan), which couldn't handle her tasks. `chainFor` in `-core.ts` drops skipped providers (never the group's own), and the 60-second switch-back check moves an idle session that is still on a skipped provider onto the best available one. The rest of this section still describes Codex, which applies again if the line is removed.

**Claude usage credits (2026-12-17).** When Tia says she's using Claude usage credits (extra usage past the plan limit), Ruby runs `ncl claude-credits on` (`src/cli/resources/claude-credits.ts`; logic in `startClaudeCredits` / `stopClaudeCredits`, `src/provider-fallback-core.ts`). It clears a Claude `quota` or `rate_limit` block and records `credits` in `data/provider-fallback.json` until that block's reset. Chat sessions (Ruby's and Pawsie's) then move back to Claude at once, even mid-reply: `sweepProviderFallback(…, { interruptChats: true })` in `src/provider-fallback-runtime.ts` kills and respawns them, and the interrupted message starts over on Claude. Task and worker sessions still move only when idle, so a worker's turn is never thrown away. `on` while credits are already on does the same immediate switch. The regular 60-second switch-back (for example at the limit's own reset) still never interrupts a turn. *Why (immediate chats):* Tia expected her chat to switch the moment she said so; chat replies are cheap to redo, worker progress isn't (she chose this 2026-12-17). Credits end at the reset. `off` puts the block back until the reset; `status` shows the state. Overload and test blocks are left alone. Credits-covered turns are not limits: when the 5-hour or weekly window is used up but extra usage is paying, Claude still marks the window `rejected` with `isUsingOverage` / `overageStatus: allowed`, and `classifyRateLimitEvent` (`container/agent-runner/src/providers/claude.ts`, marked `fork: provider fallback`) now ignores that. Before this fix (2026-12-17), a turn the credits had paid for was reported as a block and Ruby fell back to Composer a minute after `on`. If Claude refuses again while credits are on, credits mode ends, the block applies as usual and Tia gets a DM (`creditsEndedNotice`, `src/provider-fallback.ts`). The command is open (no approval card), because it spends nothing unless extra usage is turned on in Tia's Anthropic account; it isn't in the group-scope list, so only Ruby (global scope) or the host can run it. Ruby's `instructions.prepend.md` says to run it only when Tia says so. *Why:* a block lasts until the window resets, so after Tia turned on credits the fallback kept agents off Claude for hours. She chose "just tell Ruby", credits lasting until the limit resets, and both Ruby and Pawsie.

**What triggers it.** Only usage problems: Claude rate-limit and out-of-credits rejections and API overload (529); Codex rate-limit or quota errors; Cursor usage-limit errors. Auth errors, tool errors and timeouts never switch providers.

**How it works.**
- **Container** (`container/agent-runner/src/provider-fallback.ts`): on a usage block it sends the host a `provider_blocked` system message (provider, reset time if known, the message ids it was answering) and leaves those messages pending. No failure notice is posted.
- **Host** (`src/provider-fallback.ts`, `-core.ts`, `-runtime.ts`, `-config.ts`): records the block in `data/provider-fallback.json` (until the provider's reset; without one, 15 minutes, doubling up to 2 hours), then restarts only that session. At spawn it picks the first unblocked provider in the chain and passes the provider, model and effort to the container as env vars. The group's `container.json` is never changed. The pending message replays on the new provider.
- **Conversation:** each provider keeps its own thread per session. A switch to Codex or Cursor starts that provider fresh with the last 20 messages of history. Going back to Claude resumes Claude's own thread.
- **Switching back:** every 60 seconds the host checks whether a better provider has reopened. A session on a fallback is stopped only when it is idle (never mid-turn), and its next message starts on the better provider.
- **Everything blocked:** one message in the chat, "All providers are out of usage until <time>. Your message is queued and will run then." The message is held until the earliest reset.
- **ChatGPT plan** (from the usage monitor's saved snapshot): on Go (Tia's current plan) or an unknown plan, Codex is used only for Ruby's own chats; scheduled tasks and sub-agent sessions skip Codex and go to Cursor. On Plus or Pro, Codex also covers tasks, but only once the Codex coding column in `config/model-tiers.json` has been filled and approved. Until then Plus/Pro behave like Go.
- **Model tiers** (`config/model-tiers.json`): every provider maps light/standard/heavy/premium to a model. Codex uses `gpt-6-luna` with effort low/medium/high/xhigh (`xhigh` is Codex's highest; it has no `max`). Cursor uses `claude-haiku-5-5` / `claude-sonnet-5-5` / `claude-opus-5-5` / `claude-fable-5-2`, then `composer-2.5`. If Cursor says one of those models is unavailable, that tier uses `gpt-6.2-sol` for 24 hours. Ruby's own conversation runs at *heavy*. On Claude, tasks and sub-agent sessions run at *standard* unless the task names a tier. On Cursor fallback, Ruby and Pawsie (`cursorOpusFolders`: `dm-with-tia`, `pawsavvy`) keep **orchestrator chat** on premium Opus; their **task / sub-agent sessions skip premium** and spawn on Composer (`chainForSession` in `src/provider-fallback-core.ts`, Tia 2026-12-17 ~3:15pm Denver) to spare the small Cursor subscription. Task `--model` tier names still resolve through `NANOCLAW_MODEL_TIERS` on whichever stage the session uses (on Composer, heavy/opus → `composer-2.5`). Other groups keep chat at *heavy* and work at *standard* on premium. *Why:* orchestrators need judgment; workers can burn Composer while babysitting stays Opus.
- **Usage topic:** the `on <provider>` part of the channel topic shows the provider Ruby's latest session runs on.
- **Hooks in upstream files** (one or two lines each, marked `fork: provider fallback`): `src/container-runner.ts` (spawn override, container env), `src/delivery.ts` (reply tag), `src/host-sweep.ts` (start/stop the switch-back check), `src/modules/index.ts` (import), `container/agent-runner/src/index.ts` (config override, startup, system-prompt note), `container/agent-runner/src/poll-loop.ts` (block check, keep the batch pending, task tier resolution). Tier names were added to `TASK_MODELS` in `src/modules/scheduling/create.ts`, and the Fable approval hold in `src/cli/resources/tasks.ts` now also holds `premium`.

**Testing without a real limit.** `pnpm exec tsx scripts/provider-block.ts set claude --minutes 30` blocks Claude in the registry (`show` lists blocks and sessions, `clear claude` or `clear all` undoes it). The host's 60-second check then stops an idle Ruby session, and its next message starts on Codex. Clearing the block brings it back the same way.

**Known limits.**
- Codex reads its model and effort from `config.toml` at startup, so a task's tier on Codex can't change per run. With Go this never matters, because tasks don't run on Codex.
- Cursor ignores effort and speed, so the light tier's "fast" Composer and the GPT fallback's effort are not sent to Cursor.
- The Fable approval gate for sub-agents exists only on Claude. Cursor's native sub-agents are not gated (that would mean editing the Cursor skill payload). Codex has no sub-agents.
- A follow-up message pushed into a turn that then hits the limit is re-claimed for replay, but if the host already recorded it as done it is not replayed.

### Extra agent providers: Codex and Cursor (2026-12-03)

**What it is.** The Codex (ChatGPT) and Cursor providers are installed next to Claude, using upstream's `/add-codex` and `/add-cursor` skills (unchanged, apart from the Cursor follow-up fix of 2026-12-17 in section 8). Codex signs in with Tia's ChatGPT subscription and Cursor with Tia's Cursor account. Both sets of credentials are in OneCLI. All agent groups still run on Claude (checked in the central DB on 2026-12-03), and `.env` keeps `DEFAULT_AGENT_PROVIDER=claude`.

**Why.** To compare other models and to serve as fallbacks when Claude is out of usage. The automatic fallback is described under "Provider fallback" above.

**How it's wired.**
- Skill payload files copied into `src/providers/`, `src/provider-contracts/`, `setup/providers/` and `container/agent-runner/src/{providers,provider-contracts}/`, with `import './codex.js'` / `import './cursor.js'` added to the five barrels.
- `@openai/codex@0.162.1` in `container/cli-tools.json`. `@cursor/sdk@1.0.28` (exact pin) in `container/agent-runner/package.json` and `bun.lock`.
- The `codex` CLI is also installed globally on the host (under nvm's Node, currently 0.173.0). It is only used for the ChatGPT sign-in.
- **Re-sign in:** `pnpm exec tsx setup/index.ts --step provider-auth codex` (or `cursor`), run in a real terminal, not with `!`. Cursor account keys expire after 120 days, the lifetime Tia picks when creating them.
- **Use on a group:** `ncl groups config update --id <id> --provider codex|cursor`, then `ncl groups restart --id <id>`.

### Discord token in a secrets file (2026-12-17)

`~/.config/nanoclaw/secrets.env` (`chmod 600`) holds all five Discord bot tokens: `DISCORD_BOT_TOKEN` plus `DISCORD_BOT_TOKEN_HA`, `_ROBERT`, `_PAWSIE` and `_UNIFI`. The service loads it through a systemd drop-in, `~/.config/systemd/user/nanoclaw-v2-a69ebab7.service.d/override.conf`, which sets `Environment=NANOCLAW_SECRETS_FILE=%h/.config/nanoclaw/secrets.env` (switched from `EnvironmentFile=` on 2026-12-17). See the PR #7 entry in section 8. *Why:* to keep the token out of `.env`. The tokens were removed from `.env` on 2026-12-17; the application IDs, public keys and `DISCORD_INSTANCES` stay there. A new bot's token goes in the secrets file.

### LAN relay (Caddy) for Unifi and Home Assistant (2026-12-18)

A Caddy container, `nanoclaw-lan-relay`, gives LAN devices HTTPS names that the credential gateway can reach and verify:

| Name | Goes to |
|---|---|
| `unifi.home.lan` | `https://192.168.0.1`, pinned to the device's own certificate |
| `ha.home.lan` | `http://192.168.0.115:8123` |
| `ha-bridge-read.home.lan` and `ha-bridge-admin.home.lan` | `ha-ws-bridge:8080`, with the Host header rewritten to the old names |
| `supabase-dev-admin.home.lan` (2026-12-19) | `https://qetndunciphzevjoyjnw.supabase.co` (PawSavvy dev Supabase), Host rewritten to the project |

*Why:* Tia wants local access. Unifi failed on OneCLI because its self-signed certificate names only `unifi.local`, not the IP. Iron also only reaches HTTPS on port 443.

**Files:** everything is in `~/.local/share/nanoclaw-lan-relay/`:
- `docker-compose.yml`: image pinned by digest.
- `Caddyfile`.
- `unifi-device.crt`: public.
- `ca/`: the relay's public root certificate. Caddy's private CA key stays in the `caddy-data` volume.

**Networks:** the relay sits on its own `nanoclaw-lan-relay` network and on `onecli_onecli`, with the names as network aliases. It must never join the egress network, because agents would then reach it directly and skip the gateway.

**Home Assistant headers:** Caddy strips `X-Forwarded-*` for Home Assistant. Otherwise HA answers 400, since no `trusted_proxies` is set.

**How each gateway handles the relay's certificate:**
- *(Parked with Iron, 2026-12-19.)* **Iron trusts the relay root through `SSL_CERT_DIR`,** which Go adds to the public bundle. `SSL_CERT_FILE` would replace the bundle instead. `.env` has `NANOCLAW_LAN_RELAY_NETWORK` and `NANOCLAW_LAN_RELAY_CA_DIR`. A fork patch in `.claude/skills/add-iron-proxy/scripts/setup.ts` mounts the CA dir, sets `SSL_CERT_DIR` and connects the proxy to the relay network whenever setup recreates it. This takes effect at the next setup run.
- **OneCLI 1.45 can't trust a custom CA.** It trusts only the public roots built into the program (reqwest `rustls-tls` / webpki-roots), so it ignores `SSL_CERT_*`. This is also why Unifi never worked on OneCLI.
  - `~/.onecli/docker-compose.override.yml` sets `GATEWAY_SKIP_VERIFY_HOSTS` to the four relay names only.
  - The unchecked hop stays inside the private `onecli_onecli` network. Caddy's hop to the UDM stays pinned to the device's certificate.
  - Applied 2026-12-18 by recreating the container with `docker compose up -d onecli` in `~/.onecli`.
- **Ruby can read Unifi too** (2026-12-19, Tia: "let her research on it, we can revoke access later"). The "Unifi API" secret is granted to Ruby as well as Unifi Manager; Ruby's site list allows only GET/HEAD on `unifi.home.lan`, so a write still asks. Revoke: `onecli agents grants detach-secret` for Ruby's OneCLI agent and secret `4f0fec89…`, plus `ncl permissions remove --agent dm-with-tia --host unifi.home.lan`.
- **OneCLI secret moved:** the "Unifi API" secret's host is now `unifi.home.lan` (was `192.168.0.1`). Unifi Manager confirmed `GET /proxy/network/integration/v1/sites` returns 200 and updated its memory.
- **HA secrets moved to the relay names (2026-12-19, Tia approved).** Behind the egress filter agents cannot reach `192.168.0.115:8123` or `ha-bridge-*:8080` directly, so HA Manager got 403s on its first HA calls after cutover (5:10 PM). OneCLI's "Home Assistant Local", "HA Bridge Read" and "HA Bridget Admin" secrets now have the hosts `ha.home.lan`, `ha-bridge-read.home.lan` and `ha-bridge-admin.home.lan` (were `192.168.0.115`, `ha-bridge-read`, `ha-bridge-admin`). HA Manager's `instructions.prepend.md` now names the relay URLs, and it was told to update its memory. Rollback: `onecli secrets update --id <id> --host-pattern <old host>` and put the old URLs back in that file (they will not work behind the filter).

**Iron setup note (Iron is parked, 2026-12-19; see "Egress filter in front of OneCLI"):** the add-iron-proxy setup writes `NANOCLAW_EGRESS_LOCKDOWN=true`. It was set back to `false` on 2026-12-18 because the install still runs on OneCLI, and a skill refresh sets it to true again.

### Egress filter in front of OneCLI (2026-12-19, built, not switched on)

**What it is.** OneCLI stays the credential gateway. NanoClaw's own egress front, a small Go proxy, sits before it:

```
agent  →  front (reads the request, asks NanoClaw)  →  OneCLI gateway (adds credentials)  →  internet
```

- **OneCLI keeps** every credential, its app connections and multi-account OAuth, its `connect_url` answers, and its own approval cards. Nothing in OneCLI changes.
- **The front adds** what OneCLI has no setting for:
  - a site list per agent (`data/agent-permissions.json`, `ncl permissions`);
  - an approval card for a site off the list (Allow once / Always allow for this agent / Deny);
  - research mode;
  - a refusal for any unlisted name that resolves to a private or LAN address.

*Why:* Tia prefers OneCLI's connection experience to Iron Control's. But OneCLI has no general egress control: an agent with a token can reach any site. OneCLI 1.45 also serves a request that carries **no** token as a raw tunnel that it neither inspects nor logs against an agent (`apps/gateway/src/gateway.rs`, `handle_connect`). So agents must not be able to reach OneCLI at all, and something else has to decide where they may go.

**Status:** built and tested on a throwaway copy (below). The live install still runs plain `onecli` with lockdown off. Nothing here takes effect until the cutover steps are run.

#### How it works

| Piece | Where | What it does |
|---|---|---|
| Gateway provider `onecli-filtered` | `src/gateway-providers/onecli-filtered.ts` (+ test), one import in `installed.ts` | Wraps the installed `onecli` provider without changing it. Per session it takes OneCLI's contribution, moves the proxy variables to the front, sets `NO_PROXY`/`no_proxy` to `localhost,127.0.0.1,::1` (as Iron did), swaps OneCLI's CA for the front's CA at the same container paths, and keeps OneCLI's token out of the container. It refuses to start a session unless `NANOCLAW_EGRESS_LOCKDOWN=true`, and unless the agents' network holds only what it may (see Networks). |
| Approval bridge, egress-only mode | `src/gateway-providers/iron-proxy-approval.ts` (`egressOnly`; test `iron-proxy-approval-egress.test.ts`; payload copy kept identical) | The same bridge Iron used. In this mode every host except a model host is held to the agent's own list; the card is titled "Network access request"; request bodies are never read; and each approval carries that agent's upstream credential back to the front. |
| Front, upstream mode | `.claude/skills/add-iron-proxy/front-proxy/main.go` (`upstream` in its configuration; test `upstream_test.go`) | The same front, forwarding to OneCLI over the network instead of to Iron on loopback. HTTPS only. One connection pool per agent credential. Upstream it trusts OneCLI's CA and nothing else. |
| Front image | `scripts/fork-onecli-filter/Dockerfile` | One static binary on a distroless base. Both bases pinned by digest. The build runs gofmt, vet and the front's tests. |
| Setup script | `scripts/fork-onecli-filter-setup.ts` (+ test) | Checks OneCLI's TLS settings, creates the front's material, records OneCLI's CA, writes `front.json`, builds the image, checks the agents' network and starts the container. `--plan` prints what it would do. It never touches OneCLI, `.env` or the host service. |
| Agent instructions | `container/skills/onecli-filter-gateway/` | One paragraph on site lists, cards and research mode, plus a skill for diagnosing a refusal. Agents also keep `onecli-gateway`. |
| End-to-end test | `scripts/fork-onecli-filter/e2e/` (`run.sh up`, `test`, `down`) | Builds the whole path with a throwaway OneCLI and proves the claims below. It refuses to run in a checkout that has a `.env`. |

**Core changes: one line.** `src/gateway-providers/installed.ts` gains `import './onecli-filtered.js';`. Nothing else outside the fork's own files changed: no change to `onecli.ts`, the coordinator, the drivers or `egress-lockdown.ts`. (The 2-line `alwaysAllowOffered` change in `src/gateway-approval-coordinator.ts` came over with the permissions work and is listed in section 8.)

**The token mapping (front identity → OneCLI token).**
- OneCLI knows an agent by the token in its proxy URL. Today that URL is in the agent's environment. Behind the front it is not.
- At session start the provider reads the URL from OneCLI's contribution and turns its user and password into the `Proxy-Authorization` value any HTTP client would send. It does not look at the token's format, so a later OneCLI with another format needs no change here.
- That value is kept **in the host's memory only**, in the provider's lease table, keyed by the session's runtime identity (`<slug>/<agent group>/<session>`). It is never written to disk, never put in the container, and never in the front's configuration.
- The agent gets a front identity instead: an `iw1` token, the runtime identity signed with the front's key (HMAC-SHA256). It is worth nothing at OneCLI.
- For each request the front asks the bridge over its Unix socket (mode 600, in a mode 700 directory). On an approval, and only then, the bridge answers with that session's `Proxy-Authorization` value in gRPC reply metadata (`x-nanoclaw-upstream-proxy-authorization`). The front puts it on its CONNECT to OneCLI. No approval, no credential; no credential, no upstream connection.
- **Revocation:** the entry is removed when the session's lease ends (`release`, or its signal). A card still open for that session is settled as denied. The front holds no copy that outlives a request, apart from idle connections it can only reuse after a fresh approval.
- If the provider finds OneCLI's token anywhere else in what the container would receive (another variable, a mounted file), it refuses the session.
- Each lease also holds the token of the agent's **browser identity** (next section), in the same table, under the same rules. An approval carries it in a second key, `x-nanoclaw-upstream-browser-proxy-authorization`, and it is dropped with the lease.

**Networks.**
- Agents sit on the internal network `nanoclaw-egress-<slug>`. Only the front and the test-env forwarder are attached there. The front's alias is `nanoclaw-egress-front`; `host.docker.internal` on that network stays with the forwarder.
- The front is also on `onecli_onecli`, where it reaches OneCLI as `onecli:10255`. OneCLI is never attached to the agents' network.
- **Membership is checked (2026-12-19 review, H1).** At every session start and every 2 seconds while sessions run, the provider lists the agents' network. Allowed: the front, `nanoclaw-testenv-forwarder`, and containers labeled as this install's agents (`nanoclaw-install=<slug>`, `nanoclaw-role=agent`). Anything else, and OneCLI's container above all (`ONECLI_GATEWAY_CONTAINER`, default `onecli`, or the upstream's host name), refuses new sessions and stops running ones, with an error-level log naming the container and the `docker network disconnect` command. Nothing is disconnected automatically; that stays a human's call. A failed inspection also refuses. The setup script runs the same check before it starts the front.
- The front publishes no host port.

**LAN relay names.** The front refuses any unlisted name that resolves to a private address. The four relay names resolve to Docker addresses on purpose, so they go in `data/session-materials/onecli-filter/local-hosts.json`. That list does **not** grant access: it only exempts a name from the private-address check. An agent still needs the name on its own site list. OneCLI resolves the names as it does today (`GATEWAY_SKIP_VERIFY_HOSTS`).
- Entries are exact names, `host` or `host:port` (review L2). A wildcard, IP address, URL or bad port stops setup, and the front refuses to start with one. An entry without a port covers 443 only; any other port must be written out (`ha.home.lan:8123`). They go to the front as `local_hosts`, separate from the model hosts in `allowed_hosts`.

**DNS (review M2).** The front looks an unlisted name up only after NanoClaw approved the request, never for the CONNECT preflight and never for a refused request, so a name nobody approved never leaves as a DNS query. An approved name that resolves to a private address is still refused (403). Model hosts and local names are not looked up, as before.

**OneCLI's TLS settings (review L1).** Setup reads `~/.onecli/docker-compose.yml` and `docker-compose.override.yml` (or `NANOCLAW_ONECLI_COMPOSE_DIR`) and prints only `GATEWAY_SKIP_VERIFY_HOSTS`. It stops if that list has a wildcard, or if `GATEWAY_DANGER_ACCEPT_INVALID_CERTS` is present in any form (OneCLI treats it as on when merely set). It does not read OneCLI's `.env`.

**Browsers (agent-browser).** Chromium never sends proxy credentials from a URL. It does answer a 407 challenge, and the front sends `Proxy-Authenticate: Basic`. `agent-browser` 0.27.1 takes its proxy from `HTTPS_PROXY` (user and password included) and answers that challenge over CDP with them, so the browser reaches the front as the agent with no extra piece: no local forwarder, no new flags. Chromium trusts the front's CA because the agent-runner already imports the gateway CA from `NODE_EXTRA_CA_CERTS` into `~/.pki/nssdb` at start (`browser-trust.ts`). agent-browser's own launch flags already turn off background networking and component updates, and in the e2e no background request reached the front. The `-` (no token) traffic seen in OneCLI's logs was Chromium using the proxy without credentials, which OneCLI 1.45 tunnels raw; behind the front it gets a 407 instead. A browser an agent launches itself (Playwright, Puppeteer) must be given the proxy user and password; the agents' instructions say so. Local servers bypass the proxy through `NO_PROXY` (Chromium also never proxies loopback), so Playwright against a local dev server works.

**Browser identity (2026-12-19).** Browser requests go to OneCLI as a companion OneCLI agent that holds no credentials, so OneCLI injects nothing into them.
- *Why:* Pawsie's signed-in Playwright runs broke. PawSavvy's web app calls `qetndunciphzevjoyjnw.supabase.co/auth/v1/user` with its own public anon `apikey`. Behind the filter the browser reached OneCLI as the agent, and OneCLI replaced that key with the stored Supabase **secret** key; Supabase answered 401 "Forbidden use of secret API key in browser". Before the filter a browser reached OneCLI with no token (a raw tunnel), so nothing was injected. Browsers never need OneCLI's credentials, model credentials included.
- *The companion:* for each agent group's OneCLI agent `<id>` the provider ensures `<id>-browser`, named `<name> (browser)` (a hash shortens ids over OneCLI's 50-character limit). Code: `src/gateway-providers/onecli-browser-identity.ts` (+ test), called from `onecli-filtered.ts` at every session start. It is created with the same SDK call as the main agent (`ensureAgent`) and its token read from the same `container-config` answer; the token must equal the one OneCLI lists for that agent. Like the main token it lives only in the host's lease table: never on disk, in a container or in `front.json`.
- *Checked empty at every lease, and again every 60 s while it is live (review M1; fail closed):* the companion must exist, not be the project's default agent, be in `selective` secret mode, and have empty `GET /v1/agents/<id>/effective-credentials` (what OneCLI resolves: published project and org rules, rules on users or groups, project- or org-wide targets) and empty `GET /v1/agents/<id>/grants`; and no password vault may be connected (`/v1/vaults`; a vault is the project's and could answer for any agent). Anything else, or an API error, and the session runs without a browser identity: its browser requests are refused (403, logged by the host at error level and by the front), never sent as the agent. The re-check runs once per agent group with a live browser identity; a failure drops it from all that group's leases. If OneCLI's agent list leaves out the companion's token, the identity is refused too (review L1).
- *Verified on a throwaway OneCLI 1.45:* a new agent is created with `secretMode: "selective"`, not default, with empty grants and effective credentials while the project holds secrets granted to other agents; it inherits nothing. OneCLI 1.45 OSS has no project-wide "all agents" rule API (`onecli org policy rules create` answers that it needs Cloud or Enterprise). The live OneCLI has no vault and no org rules (read-only check, 2026-12-19).
- *Detection, in the front:* a request is a browser request if it carries `Sec-Fetch-Site` or `Sec-Fetch-Dest` (any value, any letter case), or is a WebSocket handshake (`Upgrade: websocket`) with an `Origin` header. Chromium and Firefox send the first two on every HTTPS request, and an `Origin` on every WebSocket handshake. `Sec-Fetch-Mode` alone does **not** count: Node's built-in `fetch` sends `Sec-Fetch-Mode: cors` and its `WebSocket` sends `Sec-Fetch-Mode: websocket` (undici, Node 22.23, checked 2026-12-19), and those must keep the agent's credentials. Checked the same day against a local capture server: the Codex CLI 0.169 model WebSocket, Node's and Bun's `WebSocket` and curl send no `Origin`; Bun's `fetch`, curl and Node's `http` send no `Sec-Fetch-*`. The choice is per request, inside a tunnel too. A client can only use the headers to pick the identity with fewer credentials. Model hosts follow the same rule.
- *Unchanged:* site lists, cards, research and read mode, the private-address refusal, HTTPS only, per-credential connection pools (main and browser identities never share a connection), and an agent-supplied `Proxy-Authorization` is never forwarded.
- *In OneCLI:* the companions appear in OneCLI's agent list and its request logs. They are created in the live OneCLI by the host at runtime, on the first session per agent group after the restart. Do not attach anything to a `(browser)` agent: its sessions would lose browser access.

**Runtime files** (not in git), all under `data/session-materials/onecli-filter/`: `ca.crt` and `ca.key` (the front's own CA, which agents trust), `workload-identity.key`, `upstream-ca.pem` (OneCLI's CA), `front.json`, `local-hosts.json`, `approval/` (the socket). Optional `.env` settings: `NANOCLAW_ONECLI_FILTER_CONTAINER`, `_PORT` (8080), `_UPSTREAM` (`http://onecli:10255`), `_UPSTREAM_NETWORK` (`onecli_onecli`), `_APPROVAL_TIMEOUT_MS`, `_MAX_PENDING`, plus `ONECLI_GATEWAY_CONTAINER` (`onecli`) and `NANOCLAW_ONECLI_COMPOSE_DIR` (`~/.onecli`). The approval socket's short path is a link under the temp directory; it must be this user's link to `approval/`, and it is checked again every time the bridge starts (review L3).

**What differs from the Iron design.**
- "Listed by the front" no longer means anything for access. Under Iron, a host on the install-wide allowlist with no agent rule got a credentials card. Here every host that is not a model host follows the agent's own list, then its `unlisted` mode.
- Plain `http://` is refused, including the local-model route (`host.docker.internal`). No local model is configured today.
- Account placeholders (`nc-google-<slug>`) are refused. They belong to the Iron branch's multi-account Google work, which this branch does not carry; OneCLI owns accounts here. The front still recognizes the placeholder (so the refusal is explicit), and the permissions file keeps an `accounts` key as it finds it, so a file written on the Iron branch is not damaged.
- Research mode needs to know which hosts can hold a credential. OneCLI's API lists apps but not their hosts, so `src/gateway-providers/onecli-filtered-app-hosts.ts` carries the host list from OneCLI 1.45's `apps.rs`, and stored secrets are read from `/v1/secrets`. It over-reports on purpose. If OneCLI reports an app the list does not know, or a connected password vault, every host counts as credentialed and research mode reads are refused until the list is regenerated.
  - Secret host patterns are matched with a port of OneCLI 1.45's `connect.rs::host_matches` (split on the first `*` anywhere, prefix and suffix, case-insensitive), and expanded per type like `secret_inject.rs::secret_host_patterns` (`openai` adds `api.openai.com`, `chatgpt.com`, `*.chatgpt.com`, `*.openai.com`). Any pattern shape `host_matches` would not treat as a host pattern, and any secret type 1.45 does not have, counts as `*` (review M1). Re-port both on a OneCLI upgrade.

#### Tested (2026-12-19, throwaway environment only)

Browser identity (worktree `browser-identity`, same day, after the Fable review fixes H1, M1, L1):
- Go: gofmt, vet and all 55 front tests pass, 8 of them new (`browser_test.go`: detection incl. Node's `Sec-Fetch-Mode`-only requests, WebSocket handshakes with and without `Origin`, browser identity per request and inside a tunnel, header names in any case or repeated, refusal without one, malformed metadata, no shared connections). `TestMissingProxyAuthChallengesAndAcceptsRetryOnSameConnection`, reported flaky by the review, passed 11 of 11 runs here.
- vitest: all `src/gateway-providers/` tests pass (14 files, 314), including `onecli-browser-identity.test.ts` (10), `onecli-filtered.test.ts` (+4: both tokens held and dropped with the lease; fail closed at session start; the 60 s re-check drops the identity per agent group when it stops being empty or cannot be checked; never the agent's own token) and `iron-proxy-approval-egress.test.ts` (+3). `pnpm run build` clean.
- End to end: **73 of 75 checks pass**, 25 new: curl gets the stored `apikey` injected, the same call with a browser's Fetch Metadata keeps the client's own; a real Chromium page's `fetch()` and its WebSocket handshake (which carried an `Origin` and no Fetch Metadata) reach the origin with nothing injected; a CLI WebSocket with no `Origin` and Node's built-in `fetch` still get the agent's key; OneCLI reports the companion empty; an agent whose companion holds a credential works as itself and gets 403 for browser requests.
- Two failures, neither from this change: (1) "no browser background traffic reached the front": Chromium POSTs to `accounts.google.com` at every launch, also for agent B, whose requests are refused before any upstream credential is chosen. Live, that would raise or refuse a card at each agent-browser launch. (2) Once, in (j), the running sessions were stopped with "Could not list the containers on the agents' network" instead of the OneCLI-attached reason, most likely a race between `docker network inspect` and an exiting `--rm` agent container; it still failed closed.

Earlier:

After the security review (H1, M1–M3, L1–L3) and the browser and `NO_PROXY` fixes, same day:
- Go: gofmt, vet and all front tests pass (new: post-approval lookup, local hosts exact and port-bound, and upstream-mode lowercase `connect`, non-uppercase methods and trailing-dot names).
- End to end: **50 checks, all passed**, adding a real headless Chromium (agent-browser) through the front as the agent, with OneCLI injecting that agent's credential; agent B's browser refused; loopback reached by curl, Node `fetch` and Chromium; OneCLI attached to the agents' network refusing new sessions and stopping a running one, without being disconnected; setup refusing a wildcard skip-verify host and `GATEWAY_DANGER_ACCEPT_INVALID_CERTS`; and an approved private name still refused.

Before the review:

- Go: gofmt clean, `go vet` clean, all front tests pass, including upstream auth injection, a non-loopback upstream, the upstream CA, a mapping miss, and agent-supplied upstream auth.
- Host: `pnpm run build` clean; full `pnpm test` 5902 passed.
- End to end, 31 checks, all passed, against OneCLI `1.45.0` with a throwaway Postgres and a dummy secret:
  - an allowed host works and OneCLI injects the dummy credential;
  - an unlisted host raises a card and is refused until it is answered; a second agent with the same credential but no site list is refused;
  - the agent cannot resolve or reach OneCLI, cannot use it as a proxy, and has no route to the internet;
  - a client with no identity, or with a OneCLI token, gets 407 from the front; every CONNECT the front sent OneCLI carried an agent and was intercepted;
  - a relay-style private name works when it is on both lists, and is refused otherwise;
  - a WebSocket echoes through both hops;
  - after the lease is released the old identity is refused.
- Also checked by hand: `api.anthropic.com` through both hops reached Anthropic (401, as the throwaway holds no key) and came back with OneCLI's own `credential_not_found` answer and link.
- **Not tested:** the real host with real cards, a real model call with a real key, and the live relay names.

#### Cutover (not done; each step needs Tia's go-ahead)

**Staged 2026-12-19, ready for the restart:**
- **Pawsie, GitHub release downloads (Tia, 2026-12-20):** allow GET/HEAD to `release-assets.githubusercontent.com`. GitHub release downloads now redirect there instead of `objects.githubusercontent.com`, so Pawsie's gitleaks download was refused (scheduled-task sessions get no card).
- **Ruby (Tia, 2026-12-19):** `unlisted: read`; her list adds ClickUp, GitHub, Gmail, Docs and Drive. Every agent gets Drive (`/drive`, `/upload/drive` on www.googleapis.com) for the nightly backups. In OneCLI, Vercel, Resend, Figma, Supabase dev and all six Fly tokens were detached from Ruby.
- Steps 2–4 below are done: the front is running, and `local-hosts.json` holds the four relay names.
- The proposed site lists are at `data/session-materials/onecli-filter/agent-permissions.proposed.json`, drafted from about one day of inventory plus known needs, for Tia to review.
- Steps 1, 5, 6 and the first part of 7 are scripted in `~/.local/share/nanoclaw-onecli-filter/cutover.sh`, outside git. The script installs the lists if `data/agent-permissions.json` is absent, flips `.env`, builds, stamps and restarts.
- `rollback.sh` sits next to it.
- The parked Iron-only systemd units (`fork-google-accounts.service`, `fork-google-accounts-check.timer`, `nanoclaw-github-app-token.timer`) were stopped and disabled on 2026-12-19 (their scripts exist only on `iron-proxy-switch`; unit files remain in `~/.config/systemd/user/`).

Expected downtime: one host restart (about a minute). Every running agent container is stopped at that restart and comes back on its next message, so work in progress is lost. Pick a quiet moment.

1. **Site lists first.** Behind the filter every site that is not on an agent's list asks or is refused, where today everything passes. Review the egress inventory per agent and write the lists: `pnpm exec tsx scripts/fork-seed-agent-permissions.ts --inventory`, then `--write`, then `ncl permissions set` for what each agent needs. Scheduled tasks are refused unlisted sites outright, so their sites must be listed.
2. **Local names.** Put the four relay names in `data/session-materials/onecli-filter/local-hosts.json` (a JSON array of exact names; add `:port` for any port but 443), and on the site list of each agent that uses them.
3. **Check `.env`** has `NANOCLAW_EGRESS_NETWORK=nanoclaw-egress-a69ebab7`, the internal network the test-env forwarder is already on.
4. **Start the front:** `pnpm exec tsx scripts/fork-onecli-filter-setup.ts` (`--plan` first to read what it will do). This changes nothing for agents yet. It stops first if OneCLI's skip-verify list has a wildcard, if `GATEWAY_DANGER_ACCEPT_INVALID_CERTS` is set, or if anything but the forwarder, the front and this install's agents is on the egress network. Confirm: `docker inspect nanoclaw-egress-front-a69ebab7` shows it running, read-only, on `onecli_onecli` and the egress network.
5. **Switch**, in `.env`: `NANOCLAW_GATEWAY_PROVIDER=onecli-filtered` and `NANOCLAW_EGRESS_LOCKDOWN=true`.
6. **Build and restart:** `pnpm run build`, re-stamp the upgrade marker if anything was committed (section 11), then `bash setup/lib/restart.sh`. The host stops every agent container that is not on the egress network.
7. **Verify:**
   - the host log shows `Gateway provider selected` with `onecli-filtered`, and `Iron Proxy approval bridge started`;
   - a message to an agent gets an answer (the model call passes both hops);
   - a site on its list works, with OneCLI's credential;
   - a site off its list raises a "Network access request" card;
   - `docker network inspect nanoclaw-egress-a69ebab7` lists only the front, the forwarder and agent containers.

#### Deploying the browser identity (not done; needs Tia's go-ahead)

The host already runs `onecli-filtered` (host log, 2026-12-19), so both halves are live changes. Each half alone is safe: a new front with the old host refuses browser requests (the old host sends no browser identity); a new host with the old front keeps today's behavior (the old front ignores the second key).
1. Merge `browser-identity`, then `pnpm run build` in the live checkout (re-stamp the upgrade marker, section 11).
2. **Build the front image while everything runs:** `pnpm exec tsx scripts/fork-onecli-filter-setup.ts --build`. Nothing stops; the image tag changes with the front's source.
3. **Swap the front:** `pnpm exec tsx scripts/fork-onecli-filter-setup.ts`. It finds the image built, removes the front container and starts the new one. It can run while the host is up; every agent's web traffic fails (connection refused, then 403s) for the few seconds the front is down, and an approval card open at that moment loses its request. From here to step 4, browser requests get 403.
4. **Restart the host:** `bash setup/lib/restart.sh` (about a minute; every running agent container stops and comes back on its next message, so work in progress is lost). On the first session per agent group the host creates `<agent>-browser` in OneCLI.
5. Verify: no `no browser identity` errors in `logs/nanoclaw.error.log`; `onecli agents list` shows the `-browser` agents and `onecli agents credentials <id>` shows them empty; a signed-in Playwright run against PawSavvy's dev app gets past `/auth/v1/user`.

Rollback: re-run setup from the previous commit (its image tag is still on disk) and restart. The companions can stay in OneCLI; they hold nothing.

#### Rollback

Nothing in OneCLI changes at cutover, so rollback is configuration only.
1. In `.env`: `NANOCLAW_GATEWAY_PROVIDER=onecli` and `NANOCLAW_EGRESS_LOCKDOWN=false`.
2. Stop the host, stop the agent containers started behind the filter (they hold a front identity and sit on the internal network, so they cannot work under plain OneCLI), start the host. They come back on their next message.
3. The front may stay running, idle, or be removed with `docker rm -f nanoclaw-egress-front-a69ebab7`. Its material can stay for the next attempt.

#### After a WSL or Docker restart (2026-12-19)

Docker Desktop can start the front (restart policy `unless-stopped`) before WSL's files are ready. The bind mount then comes up empty, the front cannot read `front.json`, it crash-loops, and every agent loses internet. This happened on the first WSL restart after cutover.

**Fix:** `scripts/fork-egress-front-ensure.sh` runs before every host start, from the systemd drop-in `~/.config/systemd/user/nanoclaw-v2-a69ebab7.service.d/egress-front.conf` (`ExecStartPre=-…`, `TimeoutStartSec=300`). It waits up to 60 s for Docker. If the front has been running steadily for 5 s, it does nothing, so an ordinary host restart has no egress blip. Otherwise it restarts the container; if that does not help, it reruns `fork-onecli-filter-setup.ts`, which recreates it. It never fails the host start, and its output goes to `logs/nanoclaw.log` (lines start `[egress-front-ensure]`). To remove: delete the drop-in and run `systemctl --user daemon-reload`.

#### When OneCLI is upgraded (3.3.1, upstream PR #4674)

1. Regenerate `onecli-filtered-app-hosts.ts` from the new `apps.rs` and update the version in its header.
2. Set `onecli_image` in `scripts/fork-onecli-filter/e2e/run.sh` to the new image and run the e2e. It fails loudly if OneCLI no longer hands out a proxy URL with a credential and a CA, or no longer intercepts every request that carries a token (the front trusts only OneCLI's CA upstream).
3. Re-run the setup script: it records OneCLI's CA again. If the CA changed and setup was not run, sessions are refused with a message naming the script.

#### Open risks

- **DNS between the two hops.** The front checks, after approval, that an unlisted name resolves to public addresses, but OneCLI resolves the name again when it connects, and OneCLI has no dial deny list (Iron had one). A site a human approved could answer with a private address the second time and reach the `onecli_onecli` network or the LAN. *Later option:* give OneCLI a resolver that drops private answers for public names, such as dnsmasq with `--stop-dns-rebind` (and `--rebind-domain-ok=/home.lan/` for the relay names) as OneCLI's DNS server.
- **Test-env stacks have open internet (found 2026-12-19, review M3).** `supabase start` puts each stack on its own `supabase_network_<project>` network, an ordinary bridge (`Internal: false`), and publishes the database port on `0.0.0.0`. Checked on a throwaway db-only stack (CLI 2.121.0, since removed): the db container resolved and reached the internet, and the stack's own `postgres` role (whose connection string `ncl test-envs env` hands the agent) ran `create extension http` and fetched `https://example.com` (200). `pg_net` and `dblink` are available too, and the edge runtime runs arbitrary code. So an agent behind the front can send data anywhere through its test stack, with no card. *Suggested fix* (test-env module, not changed here): pre-create `supabase_network_<project>` as `--internal` before `supabase start` (the CLI reuses an existing network) and have the forwarder join that network and forward to the stack's containers instead of host ports; or drop the stack subnets' outbound traffic in `DOCKER-USER`. Also bind published ports to `127.0.0.1`, so the stack's default password is not on the LAN.
- **Old tokens.** Until cutover every agent has had its OneCLI token in its environment. Afterwards the token is useless to it (OneCLI is unreachable), but it stays valid. Rotating the agent tokens in OneCLI after cutover would close that.
- **The test-env forwarder** shares the agents' network. It forwards only the test-env port range, which does not include OneCLI's ports. Keep it that way. (The provider allows it on the network by its name.)
- **Browsers launched outside agent-browser** get a 407 unless given the proxy user and password. Nothing leaks; their requests just fail.
- **Browser identity re-checks every 60 s.** A credential attached to a `(browser)` agent can reach that agent's browsers for up to a minute. Only a human can attach one.
- **A browser can be told apart only by its headers.** A non-browser client that sends `Sec-Fetch-Site`/`-Dest`, or an `Origin` on a WebSocket, goes without credentials and may fail; it never gains any. A later Node whose `fetch` adds `Sec-Fetch-Dest` would lose credentials: re-check on Node upgrades (the e2e has a Node `fetch` check). A browser that sent none of these would go as the agent, as before this change.
- **Host restarts refuse traffic.** While the host is down the bridge is down, so the front refuses every request. Agents see 403s until it is back. Iron behaved the same.
- **Card volume at cutover** depends entirely on how complete the site lists are.

### OneCLI secrets copied into Iron (2026-12-18)

> **Parked (2026-12-19).** Tia chose to keep OneCLI as the credential gateway, with the egress filter in front of it (see "Egress filter in front of OneCLI"). Iron and Iron Control stay installed but unselected. The copied secrets are unused; OneCLI remains the source of truth.

`scripts/fork-onecli-to-iron.ts` copied 14 generic OneCLI secrets into Iron Control as inject-mode static secrets. Tia reviewed the script and ran it herself.
- Each secret's stable ID is `onecli-<onecli id>`. The secrets are labeled `nanoclaw.fork/source=onecli` and granted to this install's principal.
- The script decrypts in memory, prints names only, and is safe to re-run. `--plan` and `--probe` touch no real value.

**Kept out of Iron (Tia's decision):**
- Fly prod ×2 and the general Fly API token ×2. Iron holds one credential per host for the whole install, and prod should stay with CI or Tia. Agents get Fly dev only.
- Anthropic and Codex. They reconnect through Iron's provider login.

**OAuth connections** (Gmail ×2, Drive, Docs, GitHub App, Vercel, Resend) are not copied.

**HA secrets** moved to the relay names.

OneCLI still holds every secret for rollback.

### Test-env forwarder for egress lockdown (2026-12-18)

`nanoclaw-testenv-forwarder` is an `alpine/socat` container, pinned by digest. It runs read-only, with no capabilities, as user nobody. Its compose file is in `~/.local/share/nanoclaw-testenv-forwarder/`.

- It sits on the internal egress network `nanoclaw-egress-a69ebab7`, which was created ahead of time with `--internal`. The host accepts an existing internal network.
- On that network it takes the alias `host.docker.internal` and forwards **only** ports 56000–56029 (the `ncl test-envs` range, `NANOCLAW_TESTENV_PORT_BASE` + 3 slots × 10) to the host. *Fixed 2026-12-20:* it was built forwarding 55200–55229, the default range, while `.env` sets the base to 56000, so workers got "connection refused" from every test-env stack after cutover. If the port base changes, change the `seq` range in the compose file and run `docker compose up -d --force-recreate` there (backup of the old file: `docker-compose.yml.bak-20261220`).

*Why:* under egress lockdown (first planned for Iron, now for the egress filter in front of OneCLI), agents can reach nothing but the gateway, so `ncl test-envs` stacks (HTTP and plain Postgres) would break. Iron uses the name `iron-proxy`, and the egress front uses `nanoclaw-egress-front`, so `host.docker.internal` is free. The test-env module, `NO_PROXY` and PawSavvy's notes need no change. If the name ever clashes, set `NANOCLAW_TESTENV_HOST_ALIAS` instead.

*Verified:* from the egress network, a test-env port answers, while the internet and other host ports stay blocked. It's idle until lockdown is on.

### Egress inventory for the Iron allowlist (2026-12-18, temporary)

> **Still needed (2026-12-19), for another reason.** Iron is parked, but the same inventory seeds each agent's site list for the egress filter in front of OneCLI. Disable the timer after that cutover instead.

`~/.local/share/nanoclaw-egress-inventory/collect.py` reads the OneCLI gateway log and records which agent reached which host. The results go to `hosts.json` as counts with first and last seen.

- It stores host names only. It never stores URLs, paths, queries or headers.
- It runs from the systemd user timer `nanoclaw-egress-inventory.timer` (hourly; files in `~/.config/systemd/user/`).

*Why:* each agent's Iron allowlist (Tia chose per-agent lists, with approval cards for unlisted sites) is seeded from about a week of real traffic. Disable the timer and remove its files after the Iron switch.

### Per-agent network permissions file (2026-12-18)

`data/agent-permissions.json` (mode 600, not in git) holds each agent's site rules, its `unlisted` mode and any research-mode grants. It is edited with `ncl permissions` or the "Always allow for this agent" card button, never by hand while the host runs. The code is in section 8 ("Per-agent network permissions").
- **Seed:** `pnpm exec tsx scripts/fork-seed-agent-permissions.ts` prints a starting file from the agent groups in the DB (`--inventory` also lists the egress inventory's hosts per agent on stderr). `--write` creates the file and refuses to replace one. Robert gets `unlisted: never` and allow rules for Gmail, Drive (`www.googleapis.com`), `oauth2.googleapis.com`, `accounts.google.com` and `api.anthropic.com`; everyone else gets `unlisted: ask` and no rules until Tia reviews the inventory.
- **Not written yet** (2026-12-18): the file does not exist until Tia runs the seed with `--write`. With no file, listed hosts behave as before and unlisted hosts ask.
- **A broken file** is never overwritten; while it is broken every request asks (scheduled tasks are denied unlisted sites). Fix it by hand or move it away.
- **Superseded for now (2026-12-19):** with Iron parked, the file takes effect at the cutover to the egress filter in front of OneCLI (see that section), where every host that is not a model host follows the agent's list. The Iron wording follows for the record.
- **Takes effect** (Iron) only once the rebuilt Iron front is running (re-run add-iron-proxy setup). Until then the old front still refuses unlisted hosts with 403. The same setup run starts applying the wider Iron dial deny list (section 8; optional `.env` override `NANOCLAW_IRON_UPSTREAM_DENY_CIDRS`, not set today).

*Why:* Iron has one principal for the whole install, so per-agent control has to live in NanoClaw. Tia chose per-agent lists, approval cards for unlisted sites, and research mode.

### Avast access for Unifi Manager (2026-12-19)

*Why:* on 2026-12-18 (8:25 PM Mountain, 03:25:20–03:26:45Z on the 19th) the UDM's intrusion detection flagged PicklePad (192.168.0.188, the agent machine) for "ET WORM TheMoon" against 192.168.0.1:8080. It was Avast's automatic Network Inspector scan (scan type `LiteTimer`, daily around 03:25 UTC), which port-scans and probes the router. Tia wants Unifi Manager to check this itself next time, and to be able to ask for Avast scans.

**Part 1, read-only logs (applied live 2026-12-19).**
- `~/.config/nanoclaw/mount-allowlist.json` gained two read-only roots: `/mnt/c/ProgramData/Avast Software/Avast/log` and `.../Avast/hns` (written with `setup/index.ts --step mounts --force`; backup `mount-allowlist.json.bak-20261219-avast` next to it).
- Unifi Manager's container config mounts them read-only at `/workspace/extra/avast-log` and `/workspace/extra/avast-hns` (`ncl groups config add-mount ... --ro`). Checked: the container user (`node`, uid 1000) can read `Hns.log` and `result_list.json`, and writes fail (read-only file system). They apply at the group's next container start; no restart was forced.
- `groups/unifi-manager/instructions.prepend.md` (not in git) gained "When the UDM flags PicklePad": compare the alert time with `hns/result_list.json` (latest scan only, Unix seconds UTC) and `Hns.log` (UTC; `Scan request accepted, starting non-blocking <type> scan`), what a Network Inspector false positive looks like, and never claim more than the logs show. PicklePad stays on its never-auto-act list.
- `result_list.json` holds only the latest scan; older ones are in `Hns.log` and `Hns.log.old`.

**Part 2, scan helper (live since 2026-12-19, after a Fable review and an EICAR test; all go-live steps below done that day, backups `*.bak-20261219-avast` next to each changed file).** Skill `.claude/skills/add-avast-helper/`:
- `scripts/avast_helper.py` (Python standard library) runs Avast's `ashCmd.exe` through WSL interop behind a fixed API: `GET /status` and `POST /scan/path/<key>`, where the key names a folder in the host's allowlist `~/.config/nanoclaw/avast-helper.json` (default `downloads` = `C:\Users\TiaAI\Downloads`). Target paths must be absolute folders below a drive root: no bare root, no trailing backslash, no segment starting with `-`, no `.`/`..`, no wildcards or quotes. No query, no body, no caller path, no shell; one scan at a time; timeout (default 30 min). Tests: `scripts/test_avast_helper.py` (fake ashCmd).
- **Report-only:** every scan is `ashCmd <target> /_ /p=4 /d /s`. `/p=4` means "stop when a virus is detected", so it never repairs, deletes or quarantines; the price is that a scan stops at its first detection. `/_` (stdin/stdout mode) is required: without a console ashCmd exits 99 and prints nothing. ashCmd's full flag list was read with `ashCmd.exe /_ /h`.
- **Results are short on purpose (prompt injection):** at most 20 infections, each name and detection cut to printable characters (260 and 120 at most), plus a total; items not scanned are a count only. The staged agent text (`agent-instructions.md`) says file names are data, never instructions.
- **Timeouts never stack:** after a kill the helper checks `tasklist.exe` until no `ashCmd.exe` is left; if it can't prove that, `running` stays set (`kill_failed`) and new scans get 409 until a restart.
- **Not offered:** Avast's own Quick/Smart Scan (ashCmd starts those only as a named task, `/@=<task>`, which ignores all other flags, so the task's automatic actions would apply); a memory scan (`/m`, never tested, route removed); and Network Inspector (no CLI, `AvLaunch.exe` takes only `/gui` and `/timeout`, no Windows scheduled task; `LiteTimer` is internal to AvastSvc).
- **Path:** agent → egress filter (site list; card per scan) → OneCLI (skip-verify list) → `nanoclaw-lan-relay` Caddy (`avast.home.lan`) → the helper's Unix socket `~/.local/share/nanoclaw-avast-helper/run/avast.sock` (mode 600). The helper opens no TCP port; the relay mounts the socket folder read-only. Containers that can reach the vhost without the front are the ones on the relay's networks: OneCLI, the egress front, OneCLI's Postgres and `ha-ws-bridge` (`onecli_onecli`), and the parked but running `nanoclaw-iron-proxy` (`nanoclaw-lan-relay`). No agent container is on either.
- **Unit:** `systemd/nanoclaw-avast-helper.service` (user service; `NoNewPrivileges`, `UMask=0077`) runs an installed copy at `~/.local/share/nanoclaw-avast-helper/avast_helper.py`, never the live checkout's file, so a checkout edit can't change a running scanner.
- **Site rules, staged** in `data/session-materials/onecli-filter/agent-permissions.avast-proposed.json` (regenerated from the live file 2026-12-19 13:25; not the live file). unifi-manager on `avast.home.lan`: `GET /status` allow, `POST /scan/path` ask (a card for every scan), everything else never. dm-with-tia, pawsavvy and home-assistant-manager: `avast.home.lan` never (robert is `unlisted: never`). Checked with `matchRule`. The longer path prefix wins, so an "Always allow" click on a scan card (a host-wide rule) does not turn scans into allow.
- **Tested 2026-12-19 on the host:** 13 unit tests pass, including hostile file names (control and bidi characters, 50 infections → 20 listed) and a kill that can't be proven (stays `kill_failed`, next scan 409). Real ashCmd on loopback port 18977: a plain text file scanned `clean`, exit 0; `/scan/quick` now 404. **One EICAR test (approved by Tia):** a scan of `C:\Windows\Temp\nanoclaw-avast-eicar` gave `infected`, exit 1, and the parser read the real line (`<path>\tEICAR Test-NOT virus!!!`). Avast's File System Shield had already detected the file on write (20:22:16Z) and moved it to quarantine at 20:22:21Z, after the scan read it (20:22:19Z). Avast's logs show that one detection only, by the shield, and a shield notification popped up on PicklePad. The quarantined copy is still in Avast's quarantine (left alone); the folder was deleted. Through a throwaway Caddy (same pinned image, no network) with the socket folder mounted `:ro`: `/status` and a scan worked, and writes to the folder failed. ashCmd also ran from a `systemd-run --user` unit with the unit's hardening. The helper was stopped after each test.

**Go-live (done 2026-12-19; kept for a reinstall; no NanoClaw host restart).** Note: `fork-onecli-filter-setup.ts` printed a failure on its `docker network connect` step because the front was already attached with the alias; the front came up fine (checked: alias present, egress network holds only the forwarder and the front, agents reach the internet).

1. **Site rules first**, so no agent can reach the name once it exists. Never for the others: `ncl permissions set --agent <folder> --host avast.home.lan --level never --label "Avast helper is for Unifi Manager only"` for dm-with-tia, pawsavvy and home-assistant-manager. Then unifi-manager: the same `never` with no prefix, `--methods GET --path-prefix /status --level allow`, and `--methods POST --path-prefix /scan/path --level ask`. (Use the commands, not the proposed file, which may be stale.)
2. **Install:** merge the skill, then `mkdir -p ~/.local/share/nanoclaw-avast-helper && install -m 500 .claude/skills/add-avast-helper/scripts/avast_helper.py ~/.local/share/nanoclaw-avast-helper/`, and `cp .claude/skills/add-avast-helper/config.example.json ~/.config/nanoclaw/avast-helper.json` (edit the targets). Re-run the `install` after any change to the script.
3. **Service:** `cp .claude/skills/add-avast-helper/systemd/nanoclaw-avast-helper.service ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now nanoclaw-avast-helper.service`. Check `curl --unix-socket ~/.local/share/nanoclaw-avast-helper/run/avast.sock http://x/status`.
4. **Relay:** append `relay/Caddyfile.snippet` to `~/.local/share/nanoclaw-lan-relay/Caddyfile`; in its `docker-compose.yml` add the volume `/home/tiaai/.local/share/nanoclaw-avast-helper/run:/run/avast-helper:ro` and `avast.home.lan` to the `&names` aliases (`relay/docker-compose.patch.md`). Back both up, then `docker compose up -d` in that folder. That recreates the relay: the relay names drop for a few seconds.
5. **OneCLI:** add `avast.home.lan` to `GATEWAY_SKIP_VERIFY_HOSTS` in `~/.onecli/docker-compose.override.yml`, then `docker compose up -d onecli` in `~/.onecli`. That recreates OneCLI: every agent's credentialed calls fail for a few seconds, so pick a quiet moment.
6. **Filter:** add `avast.home.lan` to `data/session-materials/onecli-filter/local-hosts.json` and reload with `pnpm exec tsx scripts/fork-onecli-filter-setup.ts` (`--plan` first).
7. **Tell the agent:** append `.claude/skills/add-avast-helper/agent-instructions.md` (below its first line) to `groups/unifi-manager/instructions.prepend.md`. Applies at its next container start.
8. **Verify:**
   - from Unifi Manager: `/status` answers without a card; a scan raises a card; denying it refuses the request;
   - from another agent (e.g. Home Assistant Manager): `GET https://avast.home.lan/status` is refused with no card;
   - after `wsl --shutdown` and a restart (only when Tia chooses one), `systemctl --user status nanoclaw-avast-helper` is active and `/status` answers again (the socket is recreated, and the relay sees it through the folder mount).

Rollback: the "Remove" section of the skill.


### Other runtime state
- **Task models:** each task's model is stored on the task in the central DB.
- **Container configs** (model, MCP servers, mounts, packages per agent) are in the central DB.
- **Upgrade marker** `data/upgrade-state.json`: see section 9.
- **OneCLI database password** in `~/.onecli/.env` (`POSTGRES_PASSWORD`, set 2026-12-04 by `.claude/skills/add-onecli/scripts/postgres-password.ts`). OneCLI's database used to run on the shared default password. Nobody types it, but don't delete that file: without it OneCLI can't reach its database the next time its container is recreated.
- **Provider blocks** `data/provider-fallback.json`: which providers are blocked until when, which provider each Ruby session last ran on, and notice bookkeeping. Safe to delete; it rebuilds itself.
- **Weekly disk cleanup timer** (2026-12-14): `~/.config/systemd/user/nanoclaw-disk-cleanup.{service,timer}`, Sundays at 3 AM, copied from `.claude/skills/disk-cleanup/systemd/`. It runs the `disk-cleanup` script (see section 8) and has Ruby DM the report. Since 2026-12-19 it also removes old tagged images that no container uses (older than 7 days; never the agent or test-env Supabase images), because Tia found old images filling the disk. Also since 2026-12-19 it sweeps every group's `clones/` (Pawsie's 64 had never been swept) and counts a stash only when it was made on that clone's own branch: worktrees share one stash list, so the old check kept all 75 of Ruby's clones. The same day `container/CLAUDE.md` gained a rule for every agent to delete a clone or worktree as soon as its PR merges or closes, after 139 clones (~120 GB) piled up in December. Since 2026-12-20 the "Kept (could not confirm safe)" list is no longer a dead end: build output and screenshots never count as uncommitted work, a leftover copy of `ui-login-test/SKILL.md` counts as junk only when its content is already committed somewhere (a real edit still keeps the clone), commits whose content matches their upstream are not unpushed work, and every kept clone is reported with its size and idle days and marked `STALE` past 14 days. *Why:* that day's report listed five kept clones holding 6.6 GB, two of them idle since 2026-11-03 and protected by nothing but a stale copy of that one file. `scripts/disk-cleanup.test.sh` covers the clone checks against throwaway clones in two groups with `--dry-run`. The report is kept at `groups/dm-with-tia/disk-cleanup/last-report.md` and the history in `logs/disk-cleanup.log`. *Why:* on 2026-12-12 the C: drive filled up (update snapshots and worker clones inside the WSL disk), Docker Desktop froze, and every agent went down for about 12 hours. The service's PATH names this Node version (`v22.23.2`, for `ncl`); update it if Node changes. The compaction script it points to is `C:\Users\TiaAI\compact-disks.txt`. Hibernation was turned off the same day (`powercfg /h off`) to free 25 GB.
- **Dev Supabase admin key only on a relay alias** (2026-12-19). The OneCLI secret "Supabase Api Development" moved from `qetndunciphzevjoyjnw.supabase.co` to the LAN relay name `supabase-dev-admin.home.lan` (Caddy forwards it to the project). The name is also in OneCLI's `GATEWAY_SKIP_VERIFY_HOSTS`, the filter's `local-hosts.json` (reloaded by `scripts/fork-onecli-filter-setup.ts`, not by a host restart), and Pawsie's site list. `container/skills/supabase-access` and `pr-screenshots/visual-pairs.sh` send admin calls to the alias. *Why:* the gateway injected the secret key into every request to the dev project from an agent container, including Playwright and screenshot browsers. That broke signed-in pages and gave browser tests admin rights no real user has. Now a browser talks to the real host with the app's own key. Prod's secret is unchanged; of the agents only Terminal Agent holds it (with dev), so a browser there against prod would hit the same problem. Backups: `*.bak-20261219` next to each changed relay, OneCLI and filter file.
- **Claude Docs for Ruby and Pawsie** (2026-12-19). Code: `src/claude-connectors.ts`, wired in `src/container-runner.ts`; `.env` `CLAUDE_CONNECTOR_GROUPS=dm-with-tia,pawsavvy`. For those groups the container gets a placeholder login file (`data/v2-sessions/<group>/.claude-shared/.credentials.json`, no secret in it) instead of the `CLAUDE_CODE_OAUTH_TOKEN` env token. Claude Code loads claude.ai connectors only from a login file. OneCLI swaps the placeholder for a real credential on each address: the long-lived model token on `api.anthropic.com`, and a separate agents-only claude.ai login on the connector addresses. That's four generic secrets named "... (agents login)": `mcp-proxy.anthropic.com`, `/v1/mcp_servers*`, `/api/*` and `/v1/pages/*`, granted to Ruby and Pawsie only. The login lives in `~/.claude-agents` (never Tia's `~/.claude`: refreshing rotates the refresh token, so sharing one login would log the other side out). `scripts/agents-claude-login.sh` signs in and pushes it to OneCLI. The user timer `nanoclaw-agents-claude-refresh.timer` runs it with `--refresh` hourly and logs to `logs/agents-claude-login.log`; it is silent on failure by Tia's choice. The agents tell her to rerun the script only when a Docs tool is missing or refused. A lapsed login only switches Docs off; model access is unaffected. Artifacts can't be enabled: Claude Code keeps them off in agent-SDK and `-p` sessions (`artifact_tool_off (sdk_default_off)`), so agents write HTML to `groups/<group>/artifacts-outbox/` and the operator publishes it. *Why:* Tia wants her agents to produce shareable documents themselves. Rollback: remove the `.env` line and restart; the placeholder file is removed at the next spawn.
- **Pawsie's PR loop and tick** (2026-12-19, designed with Fable). All of it lives in `groups/pawsavvy/`. Three scripts are the only paths: `scripts/dispatch.sh` starts workers (at most 6, one per PR, and it drafts a PR before fixing it), `scripts/ready.sh` marks a PR ready (it needs the local review to show zero findings on the exact head commit, and caps CI suites per PR at 2, then a stated reason, then Pawsie's own logged call), and `scripts/local-review.sh` runs the CI review bot's prompt locally (`CLAUDE_CODE_OAUTH_TOKEN=placeholder`, which the gateway replaces). The task `tick` runs inside Pawsie's chat session (`--in-session`) every 5 minutes, gated by `scripts/tick-gate.sh`, so it wakes only on an event. `cache/parked.txt` and `cache/critical-path` keep dependency PRs out of a release. The old pulse, pr-watch, pr-adopt and Dependabot tasks are cancelled. Their files are in `cache/retired-dec19/`. *Why:* on Dec 18–19, unenforced prompt caps, a local review that silently never ran (the agent's shell had no Claude token) and passive "held" pulses burned about 1,000 Actions minutes in 19 hours. The release was delayed by hours.
- **#home-assistant answers every message** (2026-12-14): wiring `mga-1788216901608-c0hcde` (Home Assistant Manager ↔ `mg-1788216879623-kbkc91`) is `--engage-mode pattern --engage-pattern .`, known senders only. *Why:* it was `mention-sticky` from creation, which used to behave like always-on in that channel; the upstream router fixes of 2026-11-10 and 2026-12-03 made sticky follow only threads where the bot was @mentioned, so top-level messages went unanswered. The duplicate wiring for the same channel (`e78f3dc4-…`, Ruby's `discord` bot on `mg-1788212581235-qxm56c` → Home Assistant Manager) was **deleted 2026-12-16**. *Why:* it made the agent believe a second "HA Manager" bot existed. Its memory then told it to defer general requests to that "other bot" (actually itself), so it refused thermostat requests in the channel. The agent's routing note in `groups/home-assistant-manager/memory/` was rewritten the same day: it is the only HA bot and handles every request in #home-assistant. Ruby's bot is now not wired to #home-assistant at all.

---

## 8. Code changes in this fork

Each entry gives the commit(s) and the reason. Run `git log upstream/main..main` for the full list.

### Discord
- **Multiple bots in one install** (`bc5d88a1`, `b14a99b2`, `5cc0aec7`, module `src/channels/discord-instances.ts`). *Why:* each agent has its own bot identity. It's a separate module because `/update-nanoclaw` overwrites `src/channels/discord.ts` from upstream byte-for-byte; edits there get wiped (this happened twice).
- **Agents rename their threads** (`40e486e9`, `9faefaa9`). Adds a `rename_thread` tool and an automatic reminder on brand-new threads. *Why:* Discord's adapter names every new thread "Thread &lt;timestamp&gt;", and agents forgot to rename without the reminder.
- **Image attachments fixed** (`bd35500d`). *Why:* images sent in Discord never reached the agent, and nothing reported an error. The adapter patch that went with it (`3356567e`) was replaced in the 2026-12-04 update by upstream's backport of the same fix.
- **👀 reaction on every message an agent picks up** (`65148768`). *Why:* the sender can see a message was received even while the agent is busy.
- **Clearer new-channel approval card** (`src/modules/permissions/channel-approval.ts` + `index.ts`). Buttons read "Connect to an existing agent" / "Create a new agent", and sending the agent-selection card and an orphaned name reply are logged (merged into upstream's rewrite of this code on 2026-12-04). *Why:* on 2026-12-03 "Connect new agent" was clicked expecting it to connect HA Manager; it silently waited for a new agent's name and the channel stayed unwired with nothing in the logs.
- **Discord token can live outside `.env`** (`0eb53228`, PR #7; follow-up 2026-12-17). `readEnvFile` in `src/env.ts` also reads the file named by `NANOCLAW_SECRETS_FILE`, whose keys win over `.env`; `readEnvOrProcess` additionally lets a process variable win and is used only by the fork-owned `discord-instances.ts`. How-to in `docs/SECURITY.md`. *Why:* to keep the bot token out of the project's `.env`. PR #7 also edited the registry-owned `src/channels/discord.ts`; that edit was reverted (the file is byte-identical to `channels` again) because `/update-nanoclaw` overwrites it. The main bot gets the secrets file through upstream's own `readEnvFile` call instead. `src/channels/discord-secrets-guard.test.ts` fails update validation if upstream's `discord.ts` ever stops reading `DISCORD_BOT_TOKEN` through `readEnvFile`.
- **`mention-sticky` follows only threads the bot was tagged in.** Upstream v2026.11.0 ships this fix (`wakeEvidence`), so the fork's version (`4477ee05`) was dropped on 2026-12-04. The fork's regression test `src/router-sticky-accumulate.test.ts` is kept and passes against upstream's code. *Why it mattered:* on 2026-12-03 Ruby jumped into every HA Manager thread in #zoning-workflow.

### Scheduled tasks
- **Task posts stay in the originating thread** (`7b0e939e`, `9c0d4151`). The host follows the chain of task creators back to the original conversation. *Why:* PR monitors and workers were posting into the main channel.
- **Task posts are labelled with the task name** (`ad7ee692`). *Why:* they used the same bot name as the agent and looked like the agent talking.
- **Per-task model** with `--model` (`57dd8631`). *Why:* cheap jobs shouldn't run on the group's (Opus) model.
- **Self-wake: tasks inside a chat session** (2026-12-19). `ncl tasks create --in-session self` (agent) or `--in-session <session id>` (host) puts the task in an existing chat session, not a fresh task session. Each fire wakes that session with its whole conversation. `tasks list` and `cancel` for a group now also look in its active chat sessions. Files: `src/modules/scheduling/create.ts` and `src/cli/resources/tasks.ts`. *Why:* recurring tasks always ran in fresh, narrow sessions, so overnight Pawsie's "orchestrator" was a checker without its context. On Dec 19 that meant hours of passive holds and wasted CI. Pair this with a `--script` gate so quiet fires cost no tokens.

### Models and approvals
- **Sub-agents default to Sonnet**, and an agent can choose a sub-agent's model (`59644229`, `7f465036`).
- **Fable needs approval** for sub-agents and tasks (`be9747cc`, `587324f0`). An agent asking for it triggers an approval card.
- **Agents can request their own model or provider change** with admin approval (`afc9e05a`), the same flow as `install_packages`.
- **Provider fallback** (`src/provider-fallback*.ts`, `container/agent-runner/src/provider-fallback.ts`, `config/model-tiers.json`): Claude → Codex → Cursor when a provider is out of usage, with switch notices, a reply tag and automatic return (section 7). *Why:* Ruby kept stopping when the Claude window ran out.
- **Model tiers** (`light|standard|heavy|premium`) for `ncl tasks --model`, resolved per provider; the Fable approval hold also covers `premium`.
- **Per-agent network permissions** (2026-12-18; `src/agent-permissions.ts` store and matcher, `src/agent-permissions-gate.ts` coordinator hook, `src/cli/resources/permissions.ts` for `ncl permissions`, `scripts/fork-seed-agent-permissions.ts`; tests next to each). Runtime file in section 7. Core footprint: about 8 changed lines in `src/gateway-approval-coordinator.ts`, the key ones marked `fork:` (import, one gate call before the auto-approve shortcuts, card options, and "Always allow" in the response handler). How it decides, for each gateway network request:
  1. A model host of the session's provider: unchanged (approved).
  2. Research mode for that session (`ncl permissions research grant --session <id> --hours N --topic …`, default 4 h, max 8 h): GET/HEAD without a body to any public name passes without a card; a host where Iron could attach a credential is denied outright (a failed lookup counts as credentialed); writes to unlisted hosts are denied; a `never` rule still denies; local names (`.lan`, `.local`, `.internal`, …) still go through the rules.
  3. The agent's most specific rule (exact host over `*.domain`, longer path prefix, a method list over `*`, then never > ask > allow): allow approves, never denies, ask always shows a card. Path rules never match an ambiguous path (`..`, `%2e`, `%2f`, `//`, `\`); the request then asks.
  4. No rule: an unlisted host follows the agent's `unlisted` mode (ask → card, never → deny, read → see below); in ask and read mode a scheduled-task session is refused whatever would need a card. A listed host keeps the old behavior.
  - **`unlisted: read`** (2026-12-19, `ncl permissions unlisted --agent <folder> --mode read`, approval-gated like the other modes): a standing, per-agent version of research mode's read. An unlisted request that passes the same check research mode uses (exactly GET or HEAD, adapter-attested no body and no upgrade, a public name, not account-marked) to a host with no credential for that agent is approved without a card, task sessions included. A read to a credentialed host, or one whose credential check fails or times out, gets a card like `ask` (never auto-approved); writes, bodies and upgrades get a card too; task sessions are refused anything that would need a card. Explicit rules still win, research grants work alongside, and the front's private/LAN refusal still applies. The read check is one helper (`researchStyleRead` + `hostHasCredential`) shared with research mode. *Why:* Tia wanted her main agent Ruby to browse the web freely without a card per site; it is safe because a login is never sent to an unlisted site (credentialed hosts always ask) and nothing can be written without a card.
  Unlisted hosts never get the coordinator's shortcuts (`NANOCLAW_GATEWAY_READ_ONLY_HOSTS`, `NANOCLAW_GATEWAY_UNCREDENTIALED_READS`). Cards from this policy offer **Allow once / Always allow for this agent / Deny**; "Always allow" approves and adds an allow rule for that host (GET+HEAD for reads, otherwise the request's method, no path). Unanswered still means denied.
  - `ncl permissions` (`list`, `set`, `remove`, `unlisted`, `research grant|revoke|list`) is not a group-scope resource, so only the host and global agents (Ruby) can use it. From an agent, `set`, `remove`, `unlisted` and `research grant` wait for admin approval; reads and `research revoke` (it only narrows) are open. *Why:* no agent may grant itself rules or research mode without Tia.
  - *(The three Iron entries below are parked, not removed, 2026-12-19: Iron is unselected. The same front and bridge now also run in front of OneCLI; see section 7, "Egress filter in front of OneCLI". The private-address check applies there too. The dial deny list does not: OneCLI has none.)*
  - **Iron front change** (`.claude/skills/add-iron-proxy/front-proxy/main.go`, test `unlisted_test.go`): a host off the global allowlist is no longer refused at the front. If it is a dotted name on HTTPS port 443 (not an IP, not `host.docker.internal`) and the front can resolve it to public addresses only, it goes to NanoClaw's approval like any other request, with front-produced gRPC metadata `x-iron-host-listing: unlisted` (every request now carries `listed` or `unlisted`; clients cannot set it). The approval bridge (`src/gateway-providers/iron-proxy-approval.ts`, same file in the skill's `payload/`) turns that into `audit.unlisted`, rejects malformed values, treats a missing value as listed (an older front never forwards unlisted hosts), and flags an ambiguous raw path as `audit.pathUnsafe`. An approved unlisted request goes to stock Iron like any other: Iron Control's sync sends no top-level `rules`, so stock Iron runs no allowlist of its own (only its loopback/link-local dial deny list). The change rebuilds the Iron image at the next add-iron-proxy setup (the front's files are hashed into the image tag).
  - **Unlisted private-address check** (same files): before an unlisted host goes to approval, the front resolves it and refuses it (403) if the lookup fails or any address is loopback, link-local, private (10/8, 172.16/12, 192.168/16), CGNAT 100.64/10, ULA fc00::/7, unspecified or multicast. Listed hosts are never checked, because the LAN relay names resolve to Docker's 172.x on purpose. *Why:* research mode and cards must never become a way into the home network. It is defense in depth: the backend resolves again at dial time, which the deny list below covers.
  - **Iron dial deny list** (fork patch in `.claude/skills/add-iron-proxy/scripts/setup.ts`, `upstreamDenyCidrArgs`, test `upstream-deny-cidrs.test.ts`): setup starts the proxy with `-e IRON_PROXY_UPSTREAM_DENY_CIDRS=…`, from `NANOCLAW_IRON_UPSTREAM_DENY_CIDRS` in `.env` if set (each entry must be a CIDR, or setup fails), otherwise Iron's own defaults (`169.254.169.254/32`, `fd00:ec2::254/128`, `fd20:ce::254/128`, `127.0.0.0/8`, `::1/128`), the `config.yaml` list (`169.254.0.0/16`, `fe80::/10`, `0.0.0.0/32`, `::/128`) and `10.0.0.0/8`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7`. Iron's env value **replaces** its list (the YAML value and the built-in defaults alike; `internal/config/env.go` sets `UpstreamDenyCIDRs.Set`), so the default repeats every earlier entry and nothing gets weaker. `172.16.0.0/12` is left open on purpose: the Caddy LAN relay and the Docker networks live there, and LAN devices are reached only through the relay names. The `-e` comes after `--env-file`, so it also wins over `proxy.env`. Takes effect the next time setup recreates the proxy. A local model on `host.docker.internal` (Docker Desktop puts it at 192.168.65.x) would be blocked by this list; none is configured today, and `NANOCLAW_IRON_UPSTREAM_DENY_CIDRS` is the override.
  - Agent instructions: `container/skills/iron-proxy-gateway/instructions.md` (and the payload copy) gained one paragraph on site lists, cards and research mode.
  - **Hardening after review (2026-12-18/19, same files, tests `method_test.go`, `account_test.go`, `agent-permissions*.test.ts`, `iron-proxy-approval.test.ts`):** the front refuses `CONNECT` in any letter case and any method that is not plain upper-case letters inside a tunnel; it marks its own tunnel preflight in metadata, and the bridge accepts that mark on `CONNECT` only; a host with a trailing dot is refused by the front and the bridge, and the rules read `evil.com.` as `evil.com`; the private-address check also covers benchmarking, class E and the IPv6 forms that carry an IPv4 address; and "Always allow" counts as an approval only on a card that offered it (`alwaysAllowOffered`, 2 lines in `src/gateway-approval-coordinator.ts`).
  - **Egress filter in front of OneCLI (2026-12-19):** provider `onecli-filtered`, the bridge's `egressOnly` mode and the front's `upstream` mode. Files, token mapping, tests, cutover and rollback are in section 7.
  - **Browser identity (2026-12-19):** browser requests (any `Sec-Fetch-*` header) go to OneCLI as a credential-free companion agent `<agent>-browser`, so OneCLI never puts a stored secret into a web page's requests. Files: `src/gateway-providers/onecli-browser-identity.ts` (+ test), `onecli-filtered.ts`, the bridge's second metadata key in `iron-proxy-approval.ts` (payload copy kept identical), the front's `main.go` (test `browser_test.go`), the e2e, and one sentence in `container/skills/onecli-filter-gateway/instructions.md`. *Why:* OneCLI replaced PawSavvy's public Supabase anon key with the secret key, which broke Pawsie's signed-in Playwright runs. Details and deploy steps in section 7.
  *Why:* Iron has one principal for the whole install, so it cannot tell agents apart; Tia decided per-agent lists, cards instead of 403 for unlisted sites, a three-choice card, and research mode (2026-12-18). Upstream edits to `processGatewayRequest` or `handleGatewayApprovalResponse` must keep the gate call ahead of the shortcuts.

### Reliability
- **Longer idle limit for chat-thread sessions**: 2 hours instead of 30 minutes (`1dafc0af`, lowered from 24 h in `7e76edb7`), adjustable with `NANOCLAW_THREAD_IDLE_CEILING_MS` (60 s to 24 h). *Why:* sessions waiting on CI, a PR or a human were being killed at 30 minutes, but 24 hours let finished or abandoned sub-agent threads hold containers for a day. A killed thread restarts on its next message.
- **Compaction handling** (`7f465036`, `a3df466b`): messages that arrive during auto-compaction get answered, a fresh session gets recent history backfilled, and the user sees a notice while compaction runs.
- **OneCLI CA-directory fix** (`4692664c`). *Why:* a Docker race could create a directory where a certificate file belongs and block every container from starting.
- **Host tests ignore the real `.env`** (`18b4294d`). *Why:* local settings were changing test results.
- **Wrap-nudge drift fix** (2026-12-12, `container/agent-runner/src/poll-loop.ts`, marked `fork: wrap-nudge drift fix`; test `poll-loop.wrap-nudge-drift.test.ts`). The "your reply was not wrapped in `<message>`" retry is now guarded by one per-query flag that the next result clears, instead of a flag stored in the per-turn queue. *Why:* the queue assumes one result per input, but the Claude SDK answers several messages sent during a busy turn in one result, so the queue fell behind. A stale retry entry then suppressed the nudge for a fresh unwrapped reply, and Home Assistant Manager's replies were silently dropped about every other time (it then blamed "delivery glitches"). Upstream still had the bug as of 2026-12-11. Drop this entry if upstream fixes it.

- **Agents compact their own context: `compact_context`** (2026-12-17, `container/agent-runner/src/self-compact.ts`, `mcp-tools/compact.ts` + `compact.instructions.md`, two hooks marked `fork: self-compact` in `poll-loop.ts`; tests `self-compact.test.ts`). The tool only writes a flag file (`/workspace/.compact-requested`, with an optional focus). Once the agent is idle (its turn is done, no follow-up is queued and it isn't already compacting), the runner ends the open stream and runs `/compact [focus]` as a fresh query, exactly like a user's `/compact`, with the same chat notices. Providers without native slash commands (Cursor, Codex) drop the request. Pawsie's and Ruby's `instructions.prepend.md` tell them when to use it. *Why:* on 2026-12-17 Tia said "we are burning through tokens like mad". Pawsie's workers already start fresh, but Pawsie's and Ruby's long chats grow every turn, and only Tia could compact them by typing `/compact`.
- **Cursor: messages sent while the agent is busy go through right away** (2026-12-17, `container/agent-runner/src/providers/cursor.ts` and the same file in `.claude/skills/add-cursor/payload/`; test in `cursor.factory.test.ts`). When a message arrives during a Cursor run, the runner stops that run and immediately sends the message on the same Cursor conversation, with a note telling the agent to answer it, check anything it was in the middle of, and carry on. Messages that pile up while the run is stopping go out together. *Why:* the Cursor SDK can't add a message to a running run, so upstream queued follow-ups until the run ended. On 2026-12-17 Pawsie (on the Cursor fallback) sat on five of Tia's messages in #paw-savvy-development for over 10 minutes during one long run, showing "typing…" the whole time. Claude reads new messages between tool calls, so it never had this problem. This is the fork's first edit to the Cursor payload: if `/update-skills` or `/update-nanoclaw` brings back upstream's `cursor.ts`, re-apply it unless upstream now delivers follow-ups itself.

**Dropped in the 2026-12-04 update because upstream now covers them:** a deleted transcript starting a fresh session (`b329d78f`), the container removal-race fix in `src/drivers/docker-driver.ts`, and logging "Stopping" only once per container (`e29a24ae`; upstream logs every stop on purpose).

### Session tools
- **`ncl sessions close --id <session>`** (`7e76edb7`): stops a session's container and archives the session. *Why:* stopping a sub-agent or thread left its container running until the idle limit. Agents can close only their own group's sessions, and never the one they're running in.
- **`ncl groups restart --id <group> --session <session> [--message <text>]`** (2026-12-17, `src/container-restart.ts` `restartSession`, `src/cli/resources/groups.ts`; tests `container-restart-session.test.ts`, `groups-restart-session.test.ts`): restarts one session of a group, running or stopped, and leaves the group's other containers alone. Host-only, and the session must belong to `--id`. With `--message`, the fresh container gets it as an on-wake message. *Why:* while Claude was out on 2026-12-17, a plain `ncl groups restart --id <pawsie>` (to reload Pawsie's instructions) also killed about eight running MVP 1 worker containers.
- **`ncl sessions send --id <session> --text "<message>"`** (`src/cli/resources/sessions.ts`, test `sessions-send.test.ts`): sends a follow-up to an existing scheduled-task worker session. It is written as a one-off `task` row in that session's own series (no recurrence, keeps the series' `--model`), and the session is woken: a running worker gets it mid-turn or as its next turn, and a stopped one resumes its saved transcript. Operator-only (rejected from inside containers) and task sessions only. The host's sweep closes a spent task session (no live tasks, no running container) but only flips its status, so its folder, saved resume id (outbound `session_state`) and transcript survive. `--reopen` writes the follow-up first, then sets the session back to active and wakes it, and the worker resumes its transcript. Without `--reopen` a closed session is refused with a hint, and `--reopen` itself is refused if the session folder is gone ("start a new task"). *Why:* fix-ups to a worker's PR can go to the same worker, so it keeps its context, instead of closing it and starting a fresh task that has to rebuild everything. Review usually happens after CI and a bot review, by which time the worker session has normally been closed, hence `--reopen`. Claude still starts fresh if the transcript is over 12 MB or 14 days old.
- **`/clear-review`** (`2c51d4dc`): like `/clear`, but first exports the thread and has the fresh session save a handoff note, so nothing important is forgotten.
- **`fix-agent-memory`** operator skill (`fc899c72`): repairs an agent whose memory files outgrew its context (symptom: endless "autocompact thrashing").

### Test environments
- **`ncl test-envs`** (`6008c4ef`): the host runs disposable local Supabase stacks (at most 3, with a time limit) and gives the agent connection details. *Why:* agents need a real backend, and giving a container the Docker socket would mean root on the host.

### Skills added or changed
| Skill | Where | What / why |
|---|---|---|
| `monitor-pr` | container | Watches a PR's whole CI pipeline and bot reviews, fixes issues, posts one-line updates, never resolves review threads unless told to, deletes its checkout when done |
| `supabase-access` | container | How agents reach the app's Supabase (dev by default; secrets looked up by name, never printed). Since 2026-12-19 it forbids an `Authorization` header to Supabase: a placeholder there overrides the injected `apikey` and gets 403, which stalled Pawsie's staging seed |
| `test-envs` | container | How agents use `ncl test-envs` |
| `clear-review` | container | The fresh-session half of `/clear-review` |
| `disk-cleanup` | host | Removes finished update snapshots, idle and fully saved worker clones, and week-old Docker build cache, trims the WSL disk, and warns when a compaction is due. Weekly via the timer in section 7. Overlaps Ruby's `checkout-sweep` task, which judges clones by PR state from inside the container and rarely deleted anything |
| `email-organizer`, `finance-organizer`, `jobs-organizer`, `pet-services-organizer`, `drive-backup` | container | Personal organizer workflows and Google Drive backups |
| `drive-backup` (changed 2026-12-20) | container | Weekly/Monthly copies are made by uploading the archive again, not with Drive's `files/<id>/copy`, and pruning moves old backups to the trash (`PATCH` with `trashed: true`) instead of `DELETE`. It trashes only `<agent>-backup-*.tar.gz` files whose parent is the agent's own Daily/Weekly/Monthly folder. The five live backup tasks (Ruby `backup-groups-drive-e857`, HA Manager `-356c`, Robert `-c41d`, Pawsie `-ba5c`, Unifi Manager `-1c54`) were rewritten the same way. *Why:* OneCLI's Drive app has no copy permission, so every agent's Weekly copy got `403 blocked_by_policy` (only full access would allow it, which would also drop the approval on delete and share; host/path policy rules need OneCLI Enterprise). Tia wants agents to keep the backup folders from bloating without being able to delete permanently. In OneCLI, `delete_file` moved from allowed to needs approval for HA Manager, Pawsie, Robert and Unifi Manager (`onecli agents grants attach-connection ... --ask delete_file,share_file`). Ruby still has full Drive access. Trashing is `update_file`, which they already had. OneCLI can't limit an agent to certain folders, so the folder limit is only in the instructions; trashed files can be recovered for 30 days. |
| `pr-screenshots` | container | Added 2026-12-04. Uploads PR screenshots through the GitHub API to an orphan `screenshots/<head-branch>` branch (with its own `vercel.json` that disables deploys) and prints markdown image lines for the PR body. `cleanup.sh` deletes branches 30 days after their PR merges or closes. Why: ClickUp's storage filled up (`GBUSED_005`), so screenshots couldn't be uploaded there; Ruby's `templates/code-task.md` now uses this skill instead of ClickUp. `visual-pairs.sh` (added 2026-12-10) takes the same shots on `origin/<base>` and the PR branch, md5-checks them against the worker's `--changed`/`--no-change` claim, and prints a table plus a `visual-pairs` block that `pr-verify` re-checks. Why: workers took "before" shots on their own branch (identical pairs) or skipped them, so the evidence was misleading. Since 2026-12-14 it refuses the e2e accounts (`ruby-dev@`, `ruby-dev-2@`, `ruby-dev-onboarded@`): a worker switched one to Spanish while taking screenshots, the app saved it to the account, and CI's English e2e tests failed on dev. |
| `frontend-engineer` (changed) | container | Stricter visual verification: zero console errors and warnings; desktop light/dark, tablet and mobile-dark screenshots |
| `onecli-filter-gateway` | container | Added 2026-12-19. Tells an agent behind the egress filter about site lists, cards, refusals and research mode. Reaches agents only when the `onecli-filtered` gateway is selected (section 7) |
| `add-ha-bridge` | operator | Lets agents run Home Assistant websocket-only commands (registry, repairs, dashboards) through OneCLI |
| `add-avast-helper` | operator | Added 2026-12-19, not enabled. Report-only Avast scans for Unifi Manager through a host helper behind `avast.home.lan` (section 7, "Avast access for Unifi Manager") |
| `rtk-check` | operator | Read-only rtk report: wiring, rewrite rate, error rates, measured savings, and commands rtk leaves alone |
| `pr-verify` | operator | Added 2026-12-05. One command to verify an agent's PR (open, clean merge, required CI, no open threads, forbidden new files, PR-body rules, the repo's own checks), then optionally post the verifier status, squash-merge pinned to the verified head, close issues and close the worker session. After a wave it also has the verifier write the manual test doc (only what changed; one table per feature) before telling the tester. Rules come from the target repo's `.pr-verify.json` on its base branch, so a PR can't change what verifies it. `singleHome` guards fail a PR that adds a building block's pattern outside its home (rule files, test files and the repo's `singleHomeIgnore` globs are never scanned, since they must quote the patterns), and the skill makes the verifier do a compliance review (scope, reuse, siblings, brief) before merging. Why: the verifier's by-hand flow printed screens of output per PR and filled the orchestrator's context; repo-specific parts (PawSavvy's config) live in that repo. Since 2026-12-14 it merges several `visual-pairs` blocks in one PR body (one per `visual-pairs.sh` run), each pair checked against its own block's screenshot branch. Why: a fix-up run added a second block, and the check read two branch names at once and reported every image missing. |
| `consolidation-audit` | operator | Added 2026-12-07. Read-only duplication and maintainability audit after each wave, repeated until clean. Beyond jscpd (copied text) it inventories building blocks (popups, dialogs, form fields, HTTP clients, …) and flags any with more than one implementation or no enforced single home. Repo specifics live in the repo's `.consolidation-audit.json`. Why: five PawSavvy popups each had their own overlay code, so a fix to one didn't reach the others, and jscpd couldn't see it because the code wasn't copied. |
| `worker-pr` | container | Added 2026-12-05. The generic process for a task worker that implements one change as a PR someone else verifies and merges: scope, foreground long commands, browser timeouts, small output, fresh-context pre-push review, PR body, `monitor-pr` hand-off, final report; workers must build on existing building blocks, fix bugs in the shared element, and list reuse in a `## Reuse` section. Why: every worker brief repeated ~250 lines of these rules; briefs now name this skill plus the repo's own rules skill (PawSavvy: `.claude/skills/pawsavvy-pr` in that repo). |
| `add-rtk` (fixed) | operator | rtk setup (section 7); upstream's version mounted to a path NanoClaw rejects |
| `pawsavvy-workflows`, `delegating-work`, `memory-maintenance` | Ruby only (`data/v2-sessions/<ruby-id>/.claude-shared/skills/`, not in git) | Moved out of Ruby's always-loaded context on 2026-12-03, text unchanged, so Codex's 32 KB `AGENTS.md` cap stops dropping NanoClaw's own sections and every turn costs fewer tokens. Her rules went from 26 KB to 7.4 KB, and `memory/system/definition.md` from 6.2 KB to a 1.6 KB summary; both point to the skills. Backups: `data/backups/ruby-2026-12-03/`. Keep her rules under ~9 KB. |
| `fix-agent-memory` | operator | See "Session tools" |
| `supabase`, `supabase-postgres-best-practices` | operator | Supabase reference skills |
| `outage-review` | Pawsie only (`groups/pawsavvy/.cursor/skills/`) | Added 2026-12-17. While Pawsie runs on Cursor/Composer during Claude usage outage, it records `outage-review-state.json` in the workspace; task `outage-review-heartbeat` (cron `*/20`, `scripts/outage-review-heartbeat.sh`) refreshes merge list and dev SHA with zero tokens unless a new merge appears; on the first wake back on Claude it audits the window, opens GitHub issues labeled `outage-review`, and blocks new merges into `dev` until review finishes. *Why:* Composer orchestrator merge judgment is weaker than Opus; Tia wanted a mandatory post-outage pass. |
| `hld`, `hld-reuse-plan`, `hld-data-security`, `hld-api-contract`, `hld-test-plan`, `hld-outside-app`, `hld-pr-slicing`, `hld-tasking` | container | Added 2026-12-17. Tia's required HLD process for any repo: `hld` scores complexity (asks Tia before a Fable first pass), then runs the six section skills in order. On the Cursor fallback, Ruby and Pawsie use Opus and do not ask (2026-12-17). Repo-specific paths and rules live in each repo's `docs/hld-profile.md` (template: `hld/profile-template.md`), so the skills stay generic across PawSavvy and adaptive-zoning-ha. Ruby's `hld-task` template, both groups' `pawsavvy-workflows` and Pawsie's instructions require them. After the first real HLD (Client Booking MVP 1, 2026-12-17), these were added: `hld` step 4 folds Tia's answers into every section before finalizing; `hld-outside-app` maps environments to their backing services and flags shared ones; and manual checks name "the orchestrator", not an agent. `hld-tasking` (2026-12-17) lets the orchestrator turn a finalized HLD's PR plan into issues, check them against the HLD itself, publish them and start Wave 0 without Tia's review; it replaces Ruby's `tasking-task` template after MVP 1. |

### Docs and instruction files
- `CLAUDE.md` (top): the **permission rule**, the **keep-this-file-current rule**, and the **commit email rule** (section 10).
- `CLAUDE.md` Discord bot tokens (2026-12-17; `AGENTS.md` is a symlink to it): every bot token goes in `~/.config/nanoclaw/secrets.env`, never `.env`, including a new bot's. *Why:* the tokens were moved out of `.env` on 2026-12-17 (section 7), and an agent adding a bot would otherwise put its token back in `.env`.
- `CONTEXT_MANAGEMENT.md`: the persistent-Ruby plus short-lived-tasks design.
- `container/CLAUDE.md` (2026-12-16): one paragraph after the shared permission rule lets a group's own standing instructions grant a narrow, written standing permission Tia approved. Added for Pawsie, whose instructions let it merge verified PRs into PawSavvy `dev` (Tia approved this in the orchestrator design doc and again on 2026-12-16). Check it survives every NanoClaw update.
- `container/CLAUDE.md` PawSavvy pull requests (2026-12-17): any agent other than Pawsie and its workers opens PawSavvy PRs as drafts against `dev` and stops; Pawsie owns every PawSavvy PR. Pawsie's recurring `pr-adopt` task (every 20 minutes, cron `*/20 * * * *`) is gated by `groups/pawsavvy/scripts/pr-adopt-check.sh`. That script lists open PRs against `dev` that aren't in `groups/pawsavvy/pr-adopted.txt` and weren't committed as Pawsie, and wakes the agent only when there are some. The procedure is in Pawsie's `instructions.prepend.md` under "Adopting PRs". *Why:* Tia wants one owner for every PawSavvy PR, and drafts keep CI from running before local checks pass (Actions budget).
- `container/CLAUDE.md` Git commits (2026-12-17): each agent commits with its own assigned identity: Ruby `tia.dillman+ruby@gmail.com`, Pawsie `pawsie@pawsavvy.net`, Home Assistant Manager `tia.dillman+hamanager@gmail.com`; an agent with none asks Tia. Upstream (and this fork until now) forced every commit to the `+ruby` address, so Pawsie's work looked like Ruby's and a new agent would borrow Ruby's identity. Both addresses are verified on Tia's GitHub account so Vercel preview deploys run. Pawsie's `templates/code-task.md` and its copy of `monitor-pr` use its address.

---

## 9. Updating NanoClaw

Always use **`/update-nanoclaw`** in Claude Code. It's built for customized forks: it updates in a separate checkout, snapshots the database, runs migrations, restarts the service, checks health, and rolls back if something fails. Don't `git pull` or `git merge upstream` by hand.

**Before:** read this file. Expect conflicts around the areas in section 8, Discord especially.

**After, check:**
1. **All three Discord bots** come online and answer in their own channels. Skill refreshes have dropped multi-bot support before.
2. **`.env`** still has the section 7 settings, especially `CLAUDE_CODE_AUTO_COMPACT_WINDOW=400000` and `NANOCLAW_CROSS_SESSION_ECHO=off`.
3. **rtk is still wired** for each group:
   ```bash
   ncl groups config get --id <group-id>                       # rtk mount present
   jq '.env.PATH, .hooks.PreToolUse' data/v2-sessions/<group-id>/.claude-shared/settings.json
   ```
4. **The main Discord bot's token still comes from the secrets file** if it has been removed from `.env` (section 8, Discord). `discord-secrets-guard.test.ts` should already have blocked an update that broke this.
5. **The Cursor provider still has the fork's follow-up interrupt** (`FOLLOW_UP_INTERRUPT_NOTE` in `container/agent-runner/src/providers/cursor.ts`; section 8, Reliability). A skill refresh can replace that file.
6. **Upstream may now ship something this fork added** (per-task models, idle limits, Discord fixes, …). If so, prefer upstream's version, drop ours, and update section 8.
7. **Re-stamp the upgrade marker** if you committed anything (see section 11).
8. **Update this file:** the "Last reviewed" line, and anything that changed.

**Known snags (2026-12-04 update):**
- If validation fails refreshing Discord from a stale `channels` branch, run the update with `NANOCLAW_REGISTRY_REMOTE=upstream`. The fork's `channels` branch was 350 commits behind until it was synced on 2026-12-04; sync it again on GitHub if it falls behind.
- If host tests crash with `onParserTimeout … reading 'deref'` in `chat-sdk-bridge.test.ts`, run with `VITEST_MAX_WORKERS=4`. It's a Node 22 `fetch` (undici) bug under full parallel load, and plain upstream crashes the same way on this machine.

---

## 10. House rules

These apply to humans and to every Claude session or agent working on this fork.

- **No action without explicit permission.** Never merge, push, deploy, delete, overwrite, or change settings or permissions unless Tia said to do *that specific thing*. A question ("why can't I merge?") is not permission, and permission for one action doesn't carry over to the next. *Why:* on 2026-10-19 a PR was admin-merged after Tia only asked why she couldn't merge.
- **Every commit to this repo uses Tia's GitHub noreply email `16390046+Techgeekster@users.noreply.github.com`** (also set in the repo's git config). *Why (2026-12-17):* the old `tia.dillman+ruby@gmail.com` address tripped GitHub's "Block command line pushes that expose my email", so Tia had to turn that off before every fork push. Agents committing to other repos keep their own identities (see `container/CLAUDE.md`).
- **Agents always acknowledge.** Every message to an agent gets an immediate short reply, even just "On it." Silence is treated as a failure. Progress updates are one line.
- **Reply only where the request came from.** Agents have many similar-looking destination names, and a wrong suffix posts into the wrong channel.
- **Supply chain:** pnpm only installs package versions at least 3 days old. Don't bypass `minimumReleaseAge` or add `onlyBuiltDependencies` entries without approval. Apply the same caution to binaries like rtk.
- **Keep this file current** (top of `CLAUDE.md`).

---

## 11. Gotchas and lessons learned

- **The upgrade marker.** After **any** commit or checkout change on the live checkout, run `pnpm exec tsx scripts/upgrade-state.ts set`. If `data/upgrade-state.json` doesn't match the current commit, the host refuses to start on its next restart, and systemd keeps restarting it (a crash loop). Nothing looks wrong until that restart. See `docs/upgrade-recovery.md`.
- **Restarts kill work.** `ncl groups restart` and stopping containers end running sessions, PawSavvy workers included. Most changes (mounts, settings, `.env`) apply on a container's next start anyway, so prefer to wait.
- **Long commands must run in the foreground.** A worker that starts a long build or test in the background and ends its turn to wait is killed by the host's heartbeat limit, and its work is lost. Worker briefs must say so.
- **Pausing a task doesn't stop a run already in progress.** To really stop one, delete the task and check its session.
- **Task posts and threads.** A task only posts into a thread if the conversation that created it was in that thread. Start a thread first if you want updates there.
- **Monitor tasks can outlive their PR.** Look for stale `monitor-pr` tasks after merges.
- **Agent memory can outgrow the context window**, so the agent compacts endlessly and fails. Use the `fix-agent-memory` skill.
- **Docker build cache** keeps stale files even with `--no-cache`. Prune the builder for a truly clean image build.
- **Registry-owned files get overwritten on update.** Channel adapters such as `src/channels/discord.ts` are replaced from upstream by `/update-nanoclaw`. Put customizations in separate modules.
- **The fork's "Registry skills" CI check fails permanently** because the Discord adapter is committed on the fork. It's harmless.

---

## 12. Glossary

| Term | Meaning |
|---|---|
| **Agent group** | One agent: its personality, memory, workspace and container config (`groups/<folder>/`) |
| **Messaging group** | One chat/channel on one platform |
| **Wiring** | The link between a messaging group and an agent group: when the agent responds (mention, pattern, every message) and who may talk to it |
| **Session** | One conversation (usually one Discord thread) with its own container and pair of session DBs |
| **Task** | A scheduled or one-off prompt that runs in its own session; can choose its own model |
| **Sub-agent** | A helper Claude spawns inside a session for a focused job; reports back a summary |
| **Destination** | A named place an agent can send messages (a channel, a DM, another agent) |
| **ncl** | NanoClaw's admin CLI |
| **OneCLI** | The credential gateway that injects secrets into agents' outgoing requests |
| **Operator skill / container skill** | Skill for Claude Code on the host / skill loaded inside agent containers |
| **Autocompact** | Claude Code summarizing older context when a session's context gets large |
| **rtk** | The command-output compressor described in section 7 |
| **Upgrade marker** | `data/upgrade-state.json`; must match the checked-out commit or the host won't start |
