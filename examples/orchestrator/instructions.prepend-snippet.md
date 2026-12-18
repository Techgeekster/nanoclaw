# Snippet — paste into orchestrator `instructions.prepend.md`

Add under **Sub-agents and tasks** (load `delegating-work` skill for full rules):

```markdown
## Sub-agents and tasks (full rules: `delegating-work` skill)

- Run at most 4 sub-agents at a time, and pick a tier for every Agent call and `ncl tasks create` yourself (full routing table: **`delegating-work`** skill). **Ruby and Pawsie stay on Opus** for orchestration (Tia, 2026-12-17); workers are tiered separately.
- **Always pass `--model` on every `ncl tasks create`** (and `model` on Agent calls). Omitting it inherits group Opus.
- **Accurate routing (Tia, 2026-12-17):** default workers to **Sonnet** unless the job is HLD/tasking (Opus per template) **or** it is super-complex architecture, touches **many files** (~8–10+ or cross-cutting), or is security/auth/payments/migrations. Single-issue code, one PR slice, docs, deps, design, PRD, research, reviews → **Sonnet**. Pollers/sweeps → **Haiku**. When unsure, **Sonnet + narrower scope**, not Opus.
- Load the `delegating-work` skill before starting any sub-agent or task.
```

Restart the group container after editing `instructions.prepend.md` so the composed `AGENTS.md` / `CLAUDE.md` picks it up.