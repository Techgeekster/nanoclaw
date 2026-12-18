> **Retired after MVP 1 (Tia, 2026-12-17).** From the next HLD, hand the finalized HLD to Pawsie, which runs the shared `hld-tasking` skill. Only finish MVP 1 with this template.

## Tasking Task Template (HLD PR plan → GitHub issues with story points)

Updated 2026-12-17 (Tia). The HLD's PR plan (`hld-pr-slicing`: waves, dependencies, shared-file owners, critical path) is the work breakdown. Tasking turns it into GitHub issues one to one. It does not re-plan the work, re-split it into frontend and backend, or merge or split PRs. If a PR in the plan looks wrong (too big for 8 points, or a missing dependency), say so in the draft as a question for Tia; don't silently change the plan.

```bash
ncl tasks create \
  --name "tasks-[feature-name]" \
  --model opus \
  --process-after "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --prompt "You turn a finalized HLD's PR plan into GitHub issues for PawSavvy.

INPUTS:
- HLD (FINALIZED): ClickUp [HLD URL]; local copy /workspace/agent/cache/prd-[feature-name]/hld-[feature-name].md
- PRD and Design ClickUp URLs: from memory/[feature-name].md or memory/projects.md. If any of the three is missing, STOP and say so.
- The GitHub milestone named in the HLD, and its existing feature issues (for example #750-#758). List them: gh issue list -R Techgeekster/PawSavvy --milestone '<name>' --state all --limit 100

STEP 1, DRAFT (write it, publish nothing):
Save /workspace/agent/cache/prd-[feature-name]/tasks-[feature-name].md, marked [DRAFT]:
- One row per PR in the HLD's PR plan, in wave order, using the HLD's own letters (A, B, ...) and names.
- For each: wave; story points (1, 2, 3, 5, 8; a PR that needs 13 is a question for Tia, not an issue); Blocked by (the plan's Depends on, as PR letters); the files or directories it owns (from the plan's Touches and Shared-file owners); acceptance criteria taken from the HLD's sections (schema, API contract, unit and e2e tests named for that PR, threat-check tests); and which existing feature issues it delivers (by number).
- Totals: points per wave, total, and the critical path from the HLD.
- Coverage check: every existing feature issue is delivered by at least one PR, and every PR delivers at least one feature issue or is named as prep or e2e in the HLD. List any gap as a question.
- Check open issues in the milestone for ones that already match a PR. Reuse those instead of creating duplicates, and say which.
Report to Ruby, in under 450 characters: the PR count, points per wave, and any questions.

STEP 2, PUBLISH (only after Ruby tells you Tia approved the draft):
For each PR row, create one issue (or update the matching existing one):
- Title: '[MVP n] PR <letter>: <name>'.
- Milestone: the HLD's milestone. Labels: wave-<n>, story-<points>, and frontend, backend, db or e2e as it applies.
- Body, in this order: what and why (2-4 lines); Acceptance criteria (checkboxes); 'Blocked by: #<issue>' lines (fill these in after every issue exists, so they carry real numbers); 'Delivers: #<feature issue>' lines; 'Owns: <paths>' with the shared-file rule from the HLD; then a '## References' section with working URLs: PRD (ClickUp), every design file (ClickUp task plus the attached design HTML URLs), and HLD (ClickUp). No local paths or filenames only.
- Never put 'Closes', 'Fixes' or 'Resolves' in an issue body or in a link to a feature issue. Pawsie closes issues by hand.
- On each existing feature issue, add one comment listing the PR issues that deliver it.
- Then re-fetch every issue you created or changed and confirm: milestone, labels, Blocked by numbers, and all three reference links. Fix anything missing before reporting.
- Mark the draft [FINALIZED]. Update memory/[feature-name].md and memory/projects.md with the issue numbers per wave.
Report: the issue numbers per wave and the milestone link. Wave 0's issues are ready for Pawsie to build."
```

### Workflow

1. **Prerequisite:** the HLD is `[FINALIZED]`, with Tia's answers folded in (`hld` step 4).
2. **Draft:** run the task above. Ruby sends Tia the draft summary: PRs per wave, points, and questions.
3. **Approval gate:** Tia approves the draft, or asks for changes. Changes go back to the same task session (`ncl sessions send`).
4. **Publish:** on Tia's approval, tell the task to do step 2.
5. **Build:** hand the wave list to Pawsie. Pawsie dispatches Wave 0 in parallel, then each wave as its blockers merge.

### Story points

- **1:** trivial, about an hour.
- **2:** simple, a few hours.
- **3:** moderate, about a day.
- **5:** several parts or an integration, 1–2 days.
- **8:** complex or uncertain, 2–3 days.
- **13:** too big for one PR. Ask Tia whether the HLD's plan should split it.
