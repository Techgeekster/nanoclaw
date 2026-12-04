# Plan: provider fallback (Claude → Codex → Cursor Composer)

Status: **draft, awaiting approval**. Nothing here is built yet.

## Goal

When an agent can't use Claude because of a usage limit, it keeps working on Codex (ChatGPT subscription). If Codex is also out of usage, it uses Cursor Composer. Each provider is used again as soon as its usage resets.

## What exists today (checked 2026-12-03)

- Each agent group has exactly one provider (`container_configs.provider`), chosen when its container starts. There is no fallback.
- On a usage failure the agent-runner (`container/agent-runner/src/poll-loop.ts`) logs the error and sends the channel a failure notice. The message is not retried.
- **Claude** reports usage blocks precisely (`classifyRateLimitEvent` in `providers/claude.ts`): `rate_limit` (a window that resets, with `resetsAt` and the window type) vs `quota` (out of credits, no reset).
- **Codex** (0.162.1 in the image, confirmed) sends `account/rateLimits/updated` notifications and answers a `getAccountRateLimits` request. Both give `usedPercent`, `windowDurationMins` and `resetsAt` for each limit. NanoClaw reads none of this today. `classifyError` in `providers/codex.ts` only matches words like "quota" in error text, with no reset time.
- **Cursor** (`composer-2.5` is already its default model) has no usage or reset information that we have found.
- The fork's history backfill (`container/agent-runner/src/history-backfill.ts`) already renders the last 20 messages of a thread for a fresh session. A fallback provider can reuse it.

## Behavior

1. **Trigger only on usage problems:** Claude `rate_limit`, `quota` or API overload (529), and Codex rate-limit or quota errors. Tool errors, bad answers, auth errors and timeouts do **not** trigger a fallback, because they would cause pointless flapping. (Auth errors get a clear notice instead, since they need a human to sign in again.)
2. **Chain:** Claude → Codex → Cursor Composer, configurable per agent group, off by default. **Turned on for Ruby only** (`dm-with-tia`) to start.
3. **Same model-tier rules on every provider.** Ruby's current rules (CLAUDE.md "Pick the model yourself…") are written in terms of tiers. Each tier maps to a model on each provider:

   | Tier | Claude | Codex (ChatGPT) | Cursor |
   |---|---|---|---|
   | light (lookups, searches, summaries, checks) | haiku | `gpt-6-luna`, effort low | `claude-haiku-5-5` → `composer-2.5` fast |
   | standard (default: code, reviews) | sonnet | `gpt-6-luna`, effort medium | `claude-sonnet-5-5` → `composer-2.5` |
   | heavy (complex architecture, security, migrations, a bug standard failed) | opus | `gpt-6-luna`, effort high | `claude-opus-5-5` → `composer-2.5` |
   | premium (only when Tia says so) | fable | `gpt-6-luna`, effort max | `claude-fable-5-2` → `composer-2.5` |

   **Proposed, awaiting Tia's approval.** These come from the live model lists fetched on 2026-12-03 through Ruby's OneCLI agent:
   - Codex (`chatgpt.com/backend-api/codex/models`): only `gpt-6-luna` ("fast and affordable") and `gpt-5.6-luna` (legacy) are listed for this account. `gpt-5.6-terra` and `gpt-reserve` exist but are hidden. With one current model, the tiers differ by reasoning effort.
   - Cursor (`api.cursor.com/v1/models`): 57 models, including Composer 2.5, GPT-6.x Sol/Astra, Gemini 4 Neon/Hydrogen and Claude models billed through Cursor. **Cursor runs in two stages (Tia, 2026-12-03):** first the Anthropic models offered through Cursor, billed to Cursor's usage, not the Claude subscription. When Cursor reports its own usage for those is exhausted, it switches to `composer-2.5` (the arrow in the table). Composer is used only when Claude, Codex *and* Cursor's premium usage are all out. If an Anthropic model is unavailable on Cursor, the GPT equivalent is used (`gpt-6.2-sol` by effort). Cursor's premium exhaustion is detected from its usage-limit error (there is no usage endpoint) and gets its own `blocked_until` backoff, like the other providers.

   The table lives in one config file (`config/model-tiers.json`). Ruby's main session runs at the *heavy* tier, as it does on Opus today.
   - **Tasks and sub-agents on the fallback provider:** the agent picks the tier itself, using the same rules (Tia's answer a). A task created with `--model sonnet` while on Codex resolves to the Codex *standard* model, and the agent can also give a tier name (`--model heavy`). The Fable approval gate applies to the *premium* tier on every provider. The "tell Tia when using Opus" rule applies to *heavy*.
   - **Sub-agent support differs:** Claude has its Agent tool. Cursor has native sub-agents. The NanoClaw Codex provider has none today, so on Codex, work Ruby would hand to a sub-agent runs as an `ncl tasks` job instead. This needs to be checked during the build.
4. **rtk on every provider.** rtk 1.2.1 (already mounted) has hook modes for `codex` and `cursor` as well as `claude`. Each provider's hook config gets the same rewrite as Claude's settings.json, with rtk first on PATH. If the binary is missing, commands run normally.
5. **Blocked-until times:** when a provider is blocked, record `blocked_until` for it: Claude's `resetsAt`, Codex's `resetsAt`, or for Cursor and for errors with no reset time, a backoff (15 min, doubling, max 2 h). While a provider is blocked it is skipped. After that time it is tried again, so the agent goes back to Claude automatically.
6. **Usage alerts at 75% (Claude and Codex):** when a usage window crosses 75%, post one line to Tia's DM: "Claude 5-hour usage at 75%, resets 4:00 PM" / "Codex weekly usage at 75%, resets Mon 9:00 AM". This is sent once per window per provider, and a new window starts fresh. Cursor reports no usage, so it gets no alert.
7. **Switch notices (always):** every switch posts a message to Tia's DM, e.g. "Ruby switched to **Codex** (model `<id>`, tier *heavy*). Claude is out of its 5-hour usage until 4:00 PM." Switching back is announced too: "Ruby is back on **Claude** (`claude-opus-…`)." Each fallback reply also gets a small `(via Codex · <model>)` tag.
8. **Everything blocked:** one message to the channel, "All providers are out of usage until <earliest reset, local time>". The message stays queued and runs at that time. No silent drop.

## Design

**Host-side switch, not mid-turn.** The container reports a usage failure. The host records the block, picks the next available provider, and restarts *that session's* container on it, replaying the failed message. This reuses the existing kill + respawn path (`src/container-restart.ts`, `on_wake`).

Pieces:

| Piece | Where | Change |
|---|---|---|
| Usage-failure signal | agent-runner `poll-loop.ts` | On an error event classified as usage, write a `system` message to `outbound.db` (`action: provider_blocked`, provider, `resetsAt`, the failed message id) instead of only posting the failure notice. The message is left pending, not failed. |
| Codex reset times | agent-runner `providers/codex.ts`, `codex-app-server.ts` | Handle the rate-limits notification, and query it after a usage error. Put `resetsAt` and the classification into the error event, the same way Claude does. |
| Block registry | central DB, new migration | `provider_blocks (provider, blocked_until, reason, updated_at)`. Install-wide, because subscriptions are per account, not per agent. |
| Fallback chain config | `container_configs` | New `fallback_providers` (ordered list, default empty = off). Set with `ncl groups config update --fallback-providers codex,cursor`. |
| Provider pick at spawn | `src/container-runner.ts` | Effective provider = the first of [primary, ...fallbacks] that isn't blocked. The session records which provider it is running on. |
| Delivery action | `src/delivery.ts` + guard | Handle `provider_blocked`: upsert the block, then restart the session on the next provider with an `on_wake` replay of the message. If nothing is left, post the "all out until" notice and set `process_after` to the earliest reset. |
| Switching back | `src/host-sweep.ts` | When a block expires and a session is idle on a fallback, mark it to respawn on the primary at its next message. It is never interrupted mid-turn. |
| Conversation continuity | session state | Keep one continuation per provider per session, so going back to Claude resumes the Claude thread. When a fallback starts fresh, prepend the history backfill. |
| Reply tag + switch notices | `src/delivery.ts`, `src/provider-fallback.ts` | Add the `(via <provider> · <model>)` suffix. Post the switched / back-on-Claude notices to the owner's DM (`user_dms`). |
| Usage alerts | agent-runner Claude + Codex providers → `system` message `usage_update`; host `src/provider-usage.ts` | Claude: `rate_limit_event` `utilization`. Codex: `usedPercent` from the rate-limits notification. The host keeps the last-alerted window in a `provider_usage` table and alerts once at ≥75%. |
| Model tiers | `config/model-tiers.json`, `src/container-config.ts`, task + sub-agent model resolution | Resolve a tier or Claude name to the effective provider's model. The Fable gate checks the *tier*, not the Claude name. |
| rtk | Codex: `config.toml` hook written by `codex.ts`. Cursor: `hooks.json` writer in `cursor-hook.ts` | Add the `rtk hook codex` / `rtk hook cursor` PreToolUse entry, guarded by `test -x`. |
| Ruby's instructions | `groups/dm-with-tia/CLAUDE.md` (and the composed AGENTS.md for Codex) | Reword the model rules in tiers (keeping haiku/sonnet/opus as aliases), add a line saying which provider/model it is on right now (injected at session start), and note that Codex has no sub-agents.|

**Risks**
- **Behavior differences:** Codex and Composer may follow CLAUDE.md, skills and house rules less faithfully. Test on a low-stakes group first.
- **Claude usage source (decided 2026-12-03):** the Claude binary's built-in usage warnings are fixed at 90% (5-hour) and 75/50/25% (weekly), too late for a 5-hour 75% alert. Instead, while a Claude session runs, the agent-runner sends `/usage` to the Claude Code engine every 5 minutes as a separate SDK call, outside Ruby's conversation. Tested headless on the host (Claude Code 2.1.336): zero tokens and zero turns, returning "Current session: N% used · resets …", "Current week (all models)" and "Current week (Fable)". The output is display text, so a parse failure logs a warning and skips the update, never breaking the turn. Alerts only flow while an agent session is running. Calling `api/oauth/usage` directly was rejected: it means handling gateway credentials outside Claude Code.
- **ChatGPT plan is Go (checked 2026-12-03):** a single 30-day usage window (`chatgpt.com/backend-api/wham/usage`: 22% used, resets 2027-01-02), with no 5-hour window. Codex fallback spends a monthly allowance. The Codex usage source is that endpoint (or the app-server rate-limits notification while on Codex).
- **OneCLI grants:** each agent that falls back needs the `Codex`, `Cursor` and `Cursor models` secrets attached. Ruby has all three, as of 2026-12-03.
- **Codex instruction file:** Codex reads a composed AGENTS.md, not CLAUDE.md. Check that Ruby's rules (permission rule, house rules) all reach it.
- **Upstream drift:** this touches upstream-owned files (`container-runner.ts`, `delivery.ts`, `poll-loop.ts`, the Codex payload). Keep the logic in new modules (`src/provider-fallback.ts`, `container/agent-runner/src/provider-fallback.ts`) with small hooks in those files, like the fork's Discord-instances approach. Changes to the Codex payload get overwritten when the skill is refreshed, so the rate-limit reading should either live in a fork module or be offered upstream.

## Build order

0. Confirm the Claude usage signal at 75%, and get the Codex and Cursor model lists. Bring the tier table to Tia for approval.
1. Codex reset times and usage % in events, the usage alerts at 75% for Claude and Codex, plus tests. This is useful on its own, even before fallback.
2. Block registry migration and `fallback_providers` config, plus the `ncl` flag.
3. The `provider_blocked` signal, the delivery handler and the provider pick at spawn, plus tests (unit tests; one e2e check that a simulated Claude rate-limit replays on Codex).
4. Switching back in the sweep, per-provider continuations, history backfill on fallback.
5. Tier table + model resolution for tasks and sub-agents, rtk hooks for Codex and Cursor, Ruby's instruction updates.
6. Switch notices, reply tag, the "all out" notice.
7. Turn it on for Ruby only. Test by forcing a block (`ncl` debug flag) rather than waiting for a real limit.

## Decisions (Tia, 2026-12-03)

- **Codex scope depends on the ChatGPT plan**, read live from `wham/usage` `plan_type` (cached with the usage snapshot):
  - **Go** (Tia's current plan, a single 30-day window): Codex is used **only for chat**, meaning Ruby's own replies, on `gpt-6-luna`. Coding work (scheduled tasks and sub-agents) skips Codex and goes **straight to Cursor** on the tier table's Cursor column.
  - **Plus or Pro**: Codex covers chat, tasks and sub-agents, using the Codex coding models equivalent to haiku / sonnet / opus / fable. Those models are only visible on a Plus/Pro account, so when the plan changes, the tier table's Codex column is rebuilt from the live `codex/models` list and shown to Tia for approval before use. Until then, the Go behavior stays.
  - Any other or unknown plan is treated like Go.

- **Model tier table approved** as proposed: Codex `gpt-6-luna` by effort, Cursor `composer-2.5` throughout.
- **Live usage in the channel topic** of #general, #paw-savvy and #home-assistant, e.g. `Claude 5h 11% · wk 14% · ChatGPT 22%/mo · on Claude`. It updates at most every 5–10 minutes (Discord allows 2 topic edits per 10 min per channel). It needs the Manage Channels permission for the main bot (#general, #paw-savvy) and the `ha` bot (#home-assistant). The 75% alerts and switch notices stay ordinary messages so they notify.

- Fallback applies to chat, scheduled tasks and sub-agents. On a fallback provider the agent picks the model tier itself.
- Start with Ruby only.
- Usage alerts at 75% for Claude and Codex.
- Every switch (and the switch back) is announced, with the provider and model.
- rtk and the model-tier rules apply on every provider.
