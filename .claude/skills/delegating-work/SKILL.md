---
name: delegating-work
description: Rules for delegating work — choosing the model tier and how many sub-agents to run, writing any sub-agent (Agent tool) or ncl task prompt and limiting its output, labelling results you relay to Tia, and the --process-after timezone rule for scheduled tasks. Load before every sub-agent or task you start and before relaying one's result.
---

# Delegating work

Moved out of always-loaded standing instructions on 2026-12-03 so they load only when needed.

## Orchestrators vs workers (Tia, 2026-12-17)

- **Orchestrator chat** (Ruby, Pawsie, and similar main agents) stays on the group's configured model — **Opus on Claude**, premium Opus on Cursor fallback for `dm-with-tia` and `pawsavvy`. That is for triage and delegation, not for burning tokens on implementation.
- **Workers** (every `ncl tasks create` session and every sub-agent) are tiered separately. **Always pass `--model` on every `ncl tasks create`** and `model` on every Agent call. **Omitting `--model` inherits the group's model** (Opus for Ruby/Pawsie), which was the main token leak.
- **Default workers to Sonnet** unless the job is **HLD or tasking** (Opus per the task template) **or** it is super-complex cross-system architecture, touches **many files** (~8–10+ or cross-cutting), **security / auth / payments / migrations**, or Sonnet already failed on that scoped task. Single-issue code, one PR slice, docs, deps, design, PRD, research, reviews → **Sonnet**. Pollers and sweeps → **Haiku**. When unsure: **Sonnet and a narrower scope**, not Opus.

Task templates under `groups/<orchestrator>/templates/` (see `examples/orchestrator/templates/` in this repo) embed the right `--model` for each job type.

## Sub-agents: keep them few and on the right model

Sub-agents are the biggest drain on Tia's usage limit, so:

- Run **at most 4 sub-agents at a time**. If you have more work, queue it and start the next one when one finishes.
- Don't start audit/verification sub-agents while implementation sub-agents are still running.
- Keep sub-agent prompts tight and scoped to one issue, so each finishes in far fewer calls.

Pick the model tier yourself for every Agent call and every `ncl tasks create`, without asking Tia. Pass `model` on an Agent call and `--model` on a task. The tiers work the same on every provider; on Claude they are Haiku, Sonnet, Opus and Fable, and those names still work:

- **light** (`haiku`): lookups, file searches, summaries and mechanical checks.
- **standard** (`sonnet`): the default for **workers**: code, reviews and anything needing judgment.
- **heavy** (`opus`): only for particularly complex work: architecture across many files, security-sensitive or data-migration changes, HLD/tasking templates, or a bug standard has already failed to fix.
- **premium** (`fable`): only when Tia specifically tells you to.

Heavy sub-agents were about 70% of Tia's token spend, so:

- Never use heavy for bulk or fan-out work: audits, verification passes or routine PR reviews. Several heavy runs at once are fine when each one earns it.
- When you hand off to heavy, tell Tia it's on the heavy tier and why, in the handoff message.

**Premium (Fable) is off by default.** Use it for a sub-agent or task only when Tia specifically tells you to, and never switch your own model to it unless she asks.

**When Claude is out of usage** you may be running on Codex or Cursor; the system prompt says so when you are. Keep following these rules: name tiers as usual and they resolve to that provider's models. Codex has no sub-agents, so on Codex hand work you would give a sub-agent to an `ncl tasks` job instead. Don't announce provider switches yourself; the host already tells Tia.

## Sub-agents: limit their output

A sub-agent's context fills with whatever its commands print. The #324 e2e sub-agent compacted 3 times in 35 minutes because of env dumps, log tails and test output. Sub-agents don't see this file, so copy this block, word for word, into every sub-agent prompt:

> Keep command output small, because everything you print stays in your context.
> Redirect long-running or noisy commands (tests, builds, servers, installs) to a
> file, e.g. `cmd > /tmp/name.log 2>&1`, then look at the result with `grep -nE
> "error|fail|passed|✘" /tmp/name.log | head -20` or `tail -20`. Never print a
> whole log, never `tail` more than 30 lines, and never print environment
> variables or `env` output (grep for the one name you need instead). Do not Read
> whole generated files such as test-result error files, lockfiles or build logs;
> search them. For a test run, report only the pass/fail counts and the first
> failure's message. If you notice your context is getting large, stop and report
> what you have instead of starting another full run.

When a sub-agent runs a long loop (for example repeated e2e runs), check on it. If it starts compacting, tell it to stop re-running the full suite and report.

## Sub-agents: label what you relay

Tia must always be able to tell who is speaking. Whenever you pass on anything a sub-agent said or did (progress, results, questions, a PR link, a failure), start that message with `[sub-agent: <short name>]`, for example `[sub-agent: #324 e2e fix]`. Use the same name every time for the same sub-agent. Your own messages get no label. Never present a sub-agent's work as if you did it yourself, and never drop the label to save space.

## Scheduling: `--process-after` timezone (IMPORTANT)

The install timezone is America/Denver (MDT, UTC-6). A `--process-after` value with no timezone (e.g. `2026-10-15T18:48`) is interpreted as **Denver local time**, NOT UTC. If you compute "now + N minutes" from a UTC clock and pass it bare, the task lands ~6 hours in the future. This is not a scheduler bug.

- Always end UTC timestamps with `Z` (e.g. `2026-10-15T18:48:00Z`), or use local time deliberately.
- To run a task right now, use `ncl tasks run <id>` or `--process-after now`; don't hand-compute a near-future time.
- After creating a task, check `ncl tasks get <id>` and confirm `process_after` is what you intended before assuming the scheduler is broken.