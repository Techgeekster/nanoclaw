## Research Task Template (Pre-PRD)

Sits before the PRD stage: captures an open-ended discussion with Tia, does
whatever digging is needed to fill the gaps, and converges — round by round —
on whether there's enough to write a high-level MVP PRD. Use this when Tia
raises an idea or problem that isn't yet well-defined enough for `prd-task`.

Uses the same `prd-[feature-name]/` folder the PRD/design/HLD templates already
share (see `prd-task.md`, `design-task.md`, `hld-task.md`) — pick a feature-name
slug now, even though there's no PRD yet, so everything for this idea lands in
one place from the start instead of getting moved later.

```bash
ncl tasks create \
  --name "research-[feature-name]" \
  --model sonnet \
  --prompt "You are a research analyst helping scope a new feature/problem before a PRD gets written.

OBJECTIVE: Capture and develop the discussion around [FEATURE NAME] until there's enough clarity to write a high-level MVP PRD.

DISCUSSION SO FAR (from Ruby's conversation with Tia — paste the relevant exchange or summary here):
[PASTE OR SUMMARIZE THE CONVERSATION]

INSTRUCTIONS:

1. Check if /workspace/agent/cache/prd-[feature-name]/research-[feature-name].md exists:
   - If yes, read it — this is a continuing round, not a fresh start
   - Fold the new discussion above into what's already there; don't discard prior findings or open questions that are still unresolved

2. Do whatever research the gaps call for:
   - Web search for prior art, similar features, how others solved this
   - Read relevant code/docs already in this workspace if the topic touches an existing project
   - Note anything that changes or sharpens the problem as understood so far

3. Write/update the research doc in Markdown:

   \`\`\`markdown
   # [RESEARCHING] Research: [Feature Name]

   ## Problem Space
   [What problem, who has it, why it matters — as currently understood]

   ## Discussion Log
   - [Date]: [key point raised, decision made, or direction taken]
   (append new entries each round; don't rewrite history)

   ## Findings
   - [Finding 1 + source/reasoning]
   - [Finding 2 + source/reasoning]

   ## Open Questions
   - [ ] [Question that needs Tia's input before this can become a PRD]
   - [ ] [Question that needs more research]

   ## Readiness for PRD
   - Problem clearly stated: [yes/no]
   - Target user/audience clear: [yes/no]
   - Rough scope bounded (what's in/out): [yes/no]
   - Major risks or unknowns identified: [yes/no]
   - **Overall: [NOT READY / GETTING CLOSE / READY FOR PRD]**
   \`\`\`

4. Save to: /workspace/agent/cache/prd-[feature-name]/research-[feature-name].md
   (create the folder if it doesn't exist yet — this becomes the PRD's folder too)

5. Send Ruby:
   'Research updated on [FEATURE NAME]. [N] open questions remain: [list them briefly, or \"none\"].
   Readiness: [NOT READY / GETTING CLOSE / READY FOR PRD].
   [If READY: \"Enough here to write an MVP PRD whenever you want.\"]'

Keep findings honest — if something is genuinely unclear or contested, say so in Open Questions rather than guessing at an answer to fill the section."
```

---

### Research → Discussion → Research Loop

This is a conversation-driven loop, not a single pass:

```
Tia raises an idea → Ruby runs research-task with the discussion so far
                    → task returns findings + open questions
                    → Ruby relays open questions to Tia, they discuss
                    → Ruby runs research-task again with the new discussion
                    → repeat until Readiness: READY FOR PRD
```

Each round is a normal update task — same pattern as PRD/design iteration:
read the existing doc, fold in what's new, save, summarize. The task never
waits mid-run for Tia's answers; the back-and-forth happens between Ruby and
Tia in chat, with each research-task run being one snapshot of that
conversation.

---

### Handoff to PRD

When the doc reads `READY FOR PRD` (or Tia says "let's write the PRD"), Ruby does two things — same moment, before the PRD draft exists:

**1. Publish the research doc to ClickUp** (Ruby, via OneCLI) — see the
Research row in [`clickup-publish.md`](clickup-publish.md) for the exact
command; there's nothing to link back to yet since research is the first
stage. Report the ClickUp link back and note it in `memory/projects.md`
alongside the project entry.

**2. Run a normal `prd-task`** ([`prd-task.md`](prd-task.md)) with the **same
feature-name slug**. No special prompt is needed — `prd-task.md` already
checks `prd-[feature-name]/` for a `research-[feature-name].md` and reads it
as primary context before writing, since it lives in the same folder. When the
PRD itself is later finalized and published to ClickUp, link it back to the
research doc's ClickUp task (same pairing pattern designs use to link back to
their PRD).

Leave the research file in place after handoff — it's useful history if the
PRD needs revisiting later.
