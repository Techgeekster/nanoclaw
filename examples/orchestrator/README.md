# Orchestrator examples (Ruby / Pawsie)

These files are **source copies** for group-private paths on the host. They are not loaded automatically; copy or sync them into the live group workspace after merge.

| Repo path | Install on host |
| --- | --- |
| `examples/orchestrator/templates/*.md` | `groups/<folder>/templates/` (Ruby: `dm-with-tia`, Pawsie: `pawsavvy`) |
| `examples/orchestrator/instructions.prepend-snippet.md` | Merge into `groups/<folder>/instructions.prepend.md` under "Sub-agents and tasks" |
| `.claude/skills/delegating-work/` | Ruby/Pawsie: copy or symlink into `data/v2-sessions/<group-id>/.claude-shared/skills/delegating-work/` (or use the group's `.cursor/skills` mirror), then restart the group |

Pawsie's full `instructions.prepend.md` is **not** in git (group-local). After merge, Pawsie should paste the same worker-routing bullets as Ruby (see the snippet file).