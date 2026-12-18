## HLD Task Template (High-Level Technical Design)

Model: opus. If you are Ruby or Pawsie and your system prompt says you are running on Cursor, run the HLD on opus and do not ask about Fable. Otherwise, for a complex feature (see the shared `hld` skill's complexity list), ask Tia first whether to run the FIRST pass with `--model fable`; revisions always run on opus.

```bash
ncl tasks create \
  --name "hld-[feature-name]" \
  --model opus \
  --prompt "You are a technical architect designing the implementation for an Angular/Ionic app.

OBJECTIVE: Create or update the High-Level Technical Design (HLD) for [FEATURE NAME].

PREREQUISITES:
- PRD finalized: /workspace/agent/cache/prd-[feature-name]/prd-[feature-name].md
- UI/UX design finalized: /workspace/agent/cache/prd-[feature-name]/design-[aspect].html
- Tech stack reference: /workspace/agent/tech-stack-reference.md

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

1. Reference established tech decisions:
   - Read tech-stack-reference.md
   - Maintain consistency with previous HLDs
   - If introducing new tech, note rationale clearly

2. Check if HLD exists:
   - If /workspace/agent/cache/prd-[feature-name]/hld-[feature-name].md exists:
     * Read to understand current version
     * If marked [DRAFT]: incorporate feedback comments
     * If marked [FINALIZED]: stop (already approved)

2b. REQUIRED HLD SKILLS (Tia, 2026-12-17): load the shared `hld` skill and follow it. It reads the
   repo's docs/hld-profile.md (writes one first if missing), then runs hld-reuse-plan, hld-data-security,
   hld-api-contract, hld-test-plan, hld-outside-app and hld-pr-slicing (last); add each one's section to
   the HLD below (after Frontend/Backend Design). An HLD missing any of these sections is not done.

   3. Write HLD in Markdown with these sections:

   # [DRAFT] HLD for [Feature Name]
   
   ## Overview
   [1-2 sentence summary of the design approach]
   
   ## Frontend Design (Angular/Ionic)
   
   ### Architecture
   - Module structure: [describe]
   - Component hierarchy: [describe]
   - State management: [approach used]
   - Service layer: [API service design]
   
   ### Key Components
   - [Component 1]: [responsibility]
   - [Component 2]: [responsibility]
   
   ### Routing
   - [Route path]: [feature/module]
   - Lazy loading: [yes/no, which modules]
   
   ### Data Flow
   [Describe how data flows from UI to services to API]
   
   ### Technical Decisions
   - [Decision 1]: [rationale]
   - [Decision 2]: [rationale]
   
   ## Backend Design
   
   ### Architecture
   - Framework: [Express/FastAPI/Other]
   - API style: [REST/GraphQL]
   - Port: [port number, if applicable]
   
   ### API Endpoints
   - POST /api/[feature-name]/create - [description]
   - GET /api/[feature-name]/:id - [description]
   - PUT /api/[feature-name]/:id - [description]
   (List all endpoints with methods, paths, purposes)
   
   ### Data Models
   [Describe data structures, fields, relationships]
   
   ### Database Design
   - Table/Collection: [name]
     - Fields: [describe]
     - Indexes: [if applicable]
   
   ### Authentication & Authorization
   - [Approach: JWT/OAuth/etc]
   - [User roles/permissions]
   
   ### Technical Decisions
   - [Decision 1]: [rationale]
   - [Decision 2]: [rationale]
   
   ## Data Flow Diagram
   [Describe in text how data flows end-to-end]
   
   Example:
   User → [UI Component] → [Service] → [HTTP call] → Backend → Database
   
   ## Integration Points
   - [Third-party API 1]: [what it does]
   - [External service 2]: [what it does]
   
   ## Technical Constraints & Assumptions
   - [Constraint 1]
   - [Assumption 1]
   
   ## Risks & Mitigation
   - [Risk 1]: [mitigation]
   - [Risk 2]: [mitigation]

4. Developer Handoff Notes:
   - Include code structure examples (not full code, just structure)
   - Link to relevant Angular/Ionic documentation
   - Note any tricky implementation details

5. Save to: /workspace/agent/cache/prd-[feature-name]/hld-[feature-name].md

6. If introducing new tech decisions:
   - Note them clearly in 'Technical Decisions' sections
   - Ruby will update tech-stack-reference.md after finalization

7. Send Ruby: 'HLD created (DRAFT). Frontend: [brief]. Backend: [brief]. New tech decisions: [list or 'none']. Ready?'"
```

---

### HLD Workflow: Draft → Feedback → Finalize → ClickUp

**Prerequisites**: PRD finalized + UI/UX design finalized

**Step 1: Create HLD Draft**
```bash
ncl tasks create --name \"hld-search\" --prompt \"[ABOVE TEMPLATE]\"
```
- Marked `[DRAFT]` in header
- References finalized PRD + design
- Saved to: `/workspace/agent/cache/prd-search/hld-search.md`
- Notes any new tech decisions
- Ruby updates folder index.html

**Step 2: Review & Feedback**
```
You: Read the HLD at /workspace/agent/cache/prd-search/hld-search.md
     Review frontend + backend design
Tell Ruby: \"Update HLD: change state management to Redux\"
Ruby creates update task → updates HLD → sends summary
Repeat until approved
```

**Step 3: Finalize & Publish to ClickUp**
```
You: \"Finalize the search HLD and publish to ClickUp\"
Ruby will:
  1. Change [DRAFT] to [FINALIZED]
  2. If new tech decisions: update tech-stack-reference.md
  3. Update folder index.html
  4. Publish to ClickUp per the HLD row in clickup-publish.md
     (links to both the design task's and the PRD task's ClickUp docs)
  5. Report: \"HLD finalized and published to ClickUp: [link]\"
  6. Update memory/projects.md
```

---

### Tech Stack Consistency

The HLD task references `/workspace/agent/tech-stack-reference.md` to:
1. **Check established decisions** before designing
2. **Maintain consistency** across features
3. **Document new decisions** when introducing new tech
4. **Build up a living tech standard** as you ship features

Example:
- HLD 1 (search): Establishes "Angular + Express + PostgreSQL"
- HLD 2 (notifications): References HLD 1, uses same stack
- HLD 3 (auth): Introduces "JWT for auth" → documented in reference
- All future HLDs: Reference and maintain these decisions

---

### Folder Structure (with HLD)

```
/workspace/agent/cache/prd-search/
├── prd-search.md              (PRD - FINALIZED)
├── design-search-ui.html      (UI design - FINALIZED)
├── design-search-filters.html (filter design - FINALIZED)
├── hld-search.md              (HLD - FINALIZED)
└── index.html                 (links to all above)
```

---

