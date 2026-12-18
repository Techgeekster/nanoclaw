## Design Task Template (UI/UX with Ionic + Angular)

```bash
ncl tasks create \
  --name "design-[feature-name]-[aspect]" \
  --model sonnet \
  --prompt "You are a UX designer building for Angular + Ionic Capacitor (mobile-first web app).

OBJECTIVE: Create an HTML/CSS mockup for [FEATURE NAME] - [ASPECT].

CONTEXT:
- Feature: [WHAT THIS DESIGN IS FOR]
- Aspect: [Which part: main UI, dialog, list, filters, etc.]
- Key requirements: [SPECIFIC REQUIREMENTS - optional]
- PRD link: /workspace/agent/cache/prd-[feature-name]/prd-[feature-name].md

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

1. Reference Ionic Components:
   - Read /workspace/agent/design-components.md
   - Reference Ionic's design patterns (ion-button, ion-card, ion-input, etc.)
   - Reuse existing patterns for consistency

2. Check if design exists:
   - If /workspace/agent/cache/prd-[feature-name]/design-[aspect].html exists:
     * Read to understand current version
     * If marked [DRAFT]: incorporate feedback comments
     * If marked [FINALIZED]: stop (already approved)

3. Create clean HTML/CSS mockup:
   - Mobile-first (Ionic Capacitor perspective)
   - Reference Ionic component patterns in comments
   - Semantic HTML (proper tags)
   - Inline CSS (clean, spacious, modern)
   - Whitespace: generous padding/margins
   - Responsive: 320px (mobile), 768px (tablet), 1024px+ (desktop)
   - Accessibility: pragmatic WCAG (readable contrast, keyboard nav, labels)
   - **Navigable mockup — JavaScript allowed, but very sparingly**: any modal,
     drawer, dialog, dropdown, tab group, or accordion MUST default to
     closed/hidden and be openable AND closable when Tia reviews it in a
     browser. CSS-only is still the default tool; reach for JS only when CSS
     genuinely can't do the job:
     - **Prefer CSS-only first**: hidden `<input type="checkbox" id="x" class="toggle">`
       + `<label for="x">` as the trigger + a sibling `.toggle:checked ~ .panel`
       selector to show the panel; a second `<label for="x">` inside the panel
       toggles it closed. Or `:target` anchors (`<a href="#panel">` opens,
       `<a href="#">` closes `#panel:target { display: ... }`). Use one of
       these for plain show/hide — most modals, tabs, and accordions need
       nothing more.
     - **Drop to a single small vanilla `<script>` block only when the
       interaction can't be expressed in CSS** — e.g. Escape-to-close, a real
       focus trap, pointer/touch drag (gauges, sliders), or a live computed
       readout. No frameworks, no build step, no external `<script src>`.
       One block, placed just before `</body>`, is enough for an entire file —
       don't scatter `onclick=` handlers through the markup.
     - Whichever approach you use, open a Developer Handoff comment (at the
       top of the `<script>` block, or next to the CSS toggle) stating which
       parts are **throwaway review scaffolding** (exists only so the mockup
       is clickable) vs. **real interaction-model signal** for the Angular
       build (e.g. "Escape-to-close and focus trap here are real requirements
       — implement for real in the component, not just in this mock").
     - **Before saving, trace every overlay by eye**: confirm its default state
       is hidden, and that both the open trigger and the close control
       actually flip it back, whether that's a checkbox, a `:target`, or a JS
       toggle. A backdrop that renders open by default with a dead close
       button is a bug — that's exactly what this check exists to catch.
   
4. HTML Header:
   ```html
   <!-- [DRAFT] Design for [Feature]: [Aspect]
        PRD: prd-[feature-name].md
        Ionic Components: ion-button, ion-card, ion-input (list used)
        Responsive: Mobile-first (320px → tablet → desktop)
        Accessibility: Text contrast ≥4.5:1, keyboard nav, form labels
        Angular ready: semantic structure, no framework code
   -->
   ```

5. Developer Handoff Notes (HTML comments):
   ```html
   <!-- DEVELOPER HANDOFF
        - Spacing: [describe spacing/padding system]
        - Colors: [note any colors used]
        - Typography: [font sizes, weights]
        - Interactive states: [hover, active, focus states]
        - Ionic components to use: [which ion-* components map to this]
        - Angular binding hints: [any *ngIf, *ngFor patterns needed]
   -->
   ```

6. Document NEW components:
   - List new Ionic patterns you're using
   - Note specs: spacing, states, accessibility
   - Ruby adds to design-components.md after finalization

7. Save to: /workspace/agent/cache/prd-[feature-name]/design-[aspect].html
   (Ruby creates folder if needed)

8. Send Ruby: 'Design created (DRAFT). Aspect: [aspect]. Ionic components: [list]. New patterns: [list]. Ready?'"
```

---

### Design Folder Structure

Each PRD gets its own folder with PRD + all designs:

```
/workspace/agent/cache/
├── prd-search/
│   ├── prd-search.md              (the PRD)
│   ├── design-search-ui.html      (main UI design)
│   ├── design-search-filters.html (filters design)
│   └── index.html                 (auto-maintained, links everything)
│
├── prd-notifications/
│   ├── prd-notifications.md
│   ├── design-notification-card.html
│   └── index.html
```

**index.html** (maintained by Ruby):
- Links to the PRD
- Lists all design files
- Short descriptions of each design
- One-page navigation for the whole feature

---

### Design Workflow: Draft → Feedback → Finalize

Like PRDs, designs follow a review cycle:

**Step 1: Create Draft Design**
```bash
ncl tasks create --name \"design-search-ui\" --prompt \"[ABOVE TEMPLATE]\"
```
- Marked `[DRAFT]` in HTML header
- Designer references Ionic components
- Saved to: `/workspace/agent/cache/prd-search/design-search-ui.html`
- Ruby updates folder's index.html automatically

**Step 2: Review & Provide Feedback**
```
You: Browse the design folder at /workspace/agent/cache/prd-search/
     Open index.html or click design-search-ui.html directly
Tell Ruby: \"Update the search UI: make buttons larger\"
Ruby creates update task → updates design → sends summary
Repeat until approved
```

**Step 3: Finalize, Document & Publish to ClickUp**
```
You: \"Finalize the search-ui design and publish to ClickUp\"
Ruby will:
  1. Change [DRAFT] to [FINALIZED]
  2. Extract any new Ionic components used
  3. Add to design-components.md with handoff specs
  4. Update the folder's index.html
  5. Publish to ClickUp per the Design row in clickup-publish.md
     (links to the PRD task's ClickUp doc) — AND upload every design-*.html + index.html
     as file attachments, then verify they appear on the task (see clickup-publish.md)
  6. Report: \"Search UI finalized, added components to library, and published to ClickUp.\"
  7. Update memory/projects.md (main work index)
```

---

### Component Library Building

As designs are created, the component library grows:

**Example entry:**
```markdown
### Search Input with Dropdown
- **Use case**: Feature search, filtering
- **Design file**: design-search.html (lines 23-45)
- **Specs**:
  - Background: white
  - Border: 1px solid #ccc
  - Padding: 8px 12px
  - Border-radius: 4px
  - Font: sans-serif, 14px
  - Hover: border-color #007AFF
  - Focus: outline 2px solid #007AFF
- **Accessibility**: 
  - Label associated via aria-labelledby
  - Keyboard: Tab, Arrow keys, Enter to select
  - Color contrast: 4.5:1
- **Mobile**: Full width on phones, 300px min-width on desktop
```

---

### Key Design Principles (Ionic + Angular)

1. **Ionic-first**: Reference Ionic components (ion-button, ion-card, etc.) in design comments
2. **Mobile-first**: Design for 320px (mobile), scale to tablet/desktop
3. **Angular-ready**: Semantic HTML with comments hinting at *ngIf/*ngFor patterns
4. **Reuse before creating**: Check component library for existing Ionic patterns
5. **Consistency**: Match existing designs, build patterns incrementally
6. **Clean & spacious**: Modern design with generous whitespace and readable typography
7. **Pragmatic accessibility**: 
   - Readable text contrast (≥4.5:1)
   - Keyboard navigation (Tab, Enter work)
   - Form labels (associated with inputs)
   - Focus on usability, not pedantry
8. **Developer handoff**: HTML comments explain spacing, colors, typography, Ionic component mappings, Angular patterns
9. **Simple but navigable**: HTML/CSS first — no frameworks, no build step. JavaScript is allowed but should be used very sparingly: only for interactions CSS genuinely can't express (drag, Escape-to-close, focus trap, live readouts), as one small vanilla `<script>` block, never a framework. Every modal/drawer/dialog/tab/accordion must still open AND close when reviewed in a browser (see step 3) — never leave an overlay visible by default with no way to dismiss it, regardless of which mechanism closes it.

---

