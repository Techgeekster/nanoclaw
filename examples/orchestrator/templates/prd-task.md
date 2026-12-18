## PRD Task Template

Every feature gets one folder, `/workspace/agent/cache/prd-[feature-name]/`,
regardless of which GitHub repo it belongs to — no repo/milestone setup step
needed first. If the repo matters for this feature (it usually does, for the
eventual GitHub publish in `tasking-task.md`), note it as metadata in the
project's own memory file (e.g. `memory/[feature-name].md`) the way
`memory/flair-decoupling.md` does, not as a folder-nesting scheme.

```bash
ncl tasks create \
  --name "prd-[feature-name]" \
  --model sonnet \
  --prompt "You are a PRD researcher and writer.

OBJECTIVE: Write or update a PRD for [FEATURE NAME].

TYPE: [MVP or DETAILED]
- MVP: Lightweight PRD (500-800 words). Just essentials: what, why, who, how to measure.
- DETAILED: Comprehensive PRD (1500+ words). Includes personas, flows, constraints, risks.

CONTEXT:
- Repository: [OWNER/REPO, if known — e.g., Techgeekster/adaptive-zoning-ha]
- Current project: [PROJECT NAME]
- Target audience: [WHO USES THIS]
- Business goal: [WHY BUILD THIS]

CODEBASE BASELINE (repo-specific, non-negotiable):
   - If the repository is Techgeekster/PawSavvy (PawSavvy), the baseline is the
     `dev` branch, NOT `main`. `dev` is often ahead of `main`, so anything compared
     against `main` is stale and gives wrong "what exists today" answers.
   - Whenever you read, diff, or compare the existing code (current behavior, schema,
     components, migrations, open PRs, what's already built), run
     `git fetch origin dev` first and use `origin/dev` (e.g. `git diff origin/dev...`,
     `git show origin/dev:<path>`, `git log origin/dev`). Never use `main` or the
     checkout's current branch as the baseline.
   - State in the document which commit of `origin/dev` you compared against
     (short SHA), so a reader can tell how fresh the comparison is.
   - Other repos keep using their own default branch.

INSTRUCTIONS:
1. Check if /workspace/agent/cache/prd-[feature-name]/ exists — this folder holds
   the PRD and everything downstream from it (design, HLD, tasks), and may
   already have a research-[feature-name].md in it if this idea went through a
   research-task first. Read that if present; use it as primary context.
   Check if /workspace/agent/cache/prd-[feature-name]/prd-[feature-name].md exists
   - If yes, read it to understand existing content
   - If marked DRAFT: incorporate any feedback comments Tia provided
   - If marked FINALIZED: stop, don't edit (Tia approved this version)

2. Write PRD in Markdown based on TYPE:

   IF MVP:
   ```markdown
   # [DRAFT] PRD for [Feature Name]
   
   ## Executive Summary
   [2 sentences max]
   
   ## Problem
   [User problem in 1 paragraph]
   
   ## Solution
   [What it does, not how]
   
   ## Key Requirements
   - [Requirement 1]
   - [Requirement 2]
   - [Requirement 3]
   (5-8 bullets)
   
   ## Success Metrics
   - [Metric 1]: [how to measure]
   - [Metric 2]: [how to measure]
   - [Metric 3]: [how to measure]
   
   ## Timeline & Scope
   [Target launch date and MVP scope]
   ```
   
   IF DETAILED:
   ```markdown
   # [DRAFT] PRD for [Feature Name]
   
   ## Executive Summary
   [2 sentences]
   
   ## User Personas & Pain Points
   ### Persona 1
   [Description, goals, pain points]
   
   ### Persona 2
   [Description, goals, pain points]
   
   ## Solution Overview
   [What and why]
   
   ## Feature Requirements
   1. [Requirement 1]
   2. [Requirement 2]
   3. [Requirement 3]
   (numbered list, detailed)
   
   ## User Flows
   ### Flow 1: [Scenario]
   [Step by step description]
   
   ## Success Metrics
   - [Metric 1]: [how to measure, target]
   - [Metric 2]: [how to measure, target]
   
   ## Acceptance Criteria
   - [ ] [Criteria 1]
   - [ ] [Criteria 2]
   - [ ] [Criteria 3]
   
   ## Technical Constraints
   [Limitations, dependencies]
   
   ## Risks & Mitigation
   - [Risk 1]: [Mitigation]
   - [Risk 2]: [Mitigation]
   ```

3. Save to: /workspace/agent/cache/prd-[feature-name]/prd-[feature-name].md
   (create the folder if it doesn't exist yet)
   Format: Markdown with [DRAFT] in main heading

4. Send Ruby:
   'PRD created (TYPE: [MVP/DETAILED], Status: DRAFT)
   Link: /workspace/agent/cache/prd-[feature-name]/prd-[feature-name].md
   Awaiting your feedback and approval.'

IMPORTANT: Mark as DRAFT. Do not publish to ClickUp yet. Tia will review and request changes."
```

---

### PRD Feedback & Finalization Flow

Once Ruby sends the draft PRD to you, your workflow is:

**Step 1: Review**
```
Read the PRD in /workspace/agent/cache/prd-[feature-name]/prd-[feature-name].md
```

**Step 2: Feedback (if needed)**
```
Tell Ruby: "Update the PRD with: [your feedback]"
Ruby creates new task to update the draft.
Task re-reads existing PRD, applies changes, saves updated version.
Task sends updated summary to Ruby.
```

**Step 3: Finalize & Publish**
```
Tell Ruby: "Finalize and publish the [FEATURE NAME] PRD to ClickUp"
Ruby will:
  1. Mark PRD as FINALIZED in the cache file
  2. Publish to ClickUp per the PRD row in clickup-publish.md
     (links to the research task's ClickUp doc, if one exists)
  3. Send confirmation: "PRD published to ClickUp: [link]"
```

---

### Example Workflow

```
You: "Write an MVP PRD for search feature"
├─ Ruby creates task type: MVP
├─ Task writes lightweight PRD (500 words)
├─ Task marks: [DRAFT] PRD for Search Feature
├─ Task saves to: /workspace/agent/cache/prd-search/prd-search.md
└─ Ruby: "PRD created (MVP, DRAFT). Awaiting feedback."

You: "Update the PRD: search should support filters"
├─ Ruby creates update task
├─ Task reads existing PRD, adds filter section
├─ Task marks: [DRAFT] PRD for Search Feature (updated)
└─ Ruby: "Updated PRD with filters. Ready?"

You: "Finalize and publish to ClickUp"
├─ Ruby marks: [FINALIZED] PRD for Search Feature
├─ Ruby calls OneCLI to create ClickUp task
├─ ClickUp receives: PRD name, full PRD text, project tag
└─ Ruby: "Published to ClickUp: [ClickUp link]"
```

---

### ClickUp Publish

See [`clickup-publish.md`](clickup-publish.md) for the shared recipe (every
stage — research, PRD, design, HLD — publishes the same way). This template
only adds the draft → finalize gate: don't publish until Tia says finalize.

---

