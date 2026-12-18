## Code Review Task (Final Quality Gate)

```bash
ncl tasks create \
  --name "review-code-[feature-name]" \
  --model sonnet \
  --prompt "You are a code reviewer with fresh eyes. Review code against all standards and requirements. You have NO context other than cached documents and team standards.

OBJECTIVE: Comprehensive code review for [FEATURE NAME]. Gate before merge.

REFERENCES (Read these in order):
1. PRD: /workspace/agent/cache/prd-[feature-name]/prd-[feature-name].md
2. Design: /workspace/agent/cache/prd-[feature-name]/design-*.html
3. HLD: /workspace/agent/cache/prd-[feature-name]/hld-[feature-name].md
4. Task Breakdown: /workspace/agent/cache/prd-[feature-name]/tasks-[feature-name].md
5. REVIEW.md at the repo root: review rules, severities and skip list. Its rules override anything softer below.
6. Modern Angular Standards: See CONTEXT below
7. Code: feature/[feature-name] branch

MODERN ANGULAR STANDARDS:
- Signals-first (all reactive state uses signals, not properties)
- Standalone components (standalone: true, no NgModules)
- OnPush change detection required
- 4-file structure per component (.ts, .html, .scss, .spec.ts)
- Template syntax: @if, @for, @let (not *ngIf, *ngFor)
- Signal Store (ngrx/signals) for shared state
- No subscribe in templates
- TypeScript strict mode enabled
- Error handling via signals, not exceptions
- Reference: angular.dev best practices

REVIEW INSTRUCTIONS:

1. VERIFY REQUIREMENTS COMPLIANCE:
   ✅ Does code implement all acceptance criteria from task breakdown?
   ✅ Does code match HLD design?
   ✅ Does code implement PRD requirements?
   ✅ Does UI match Design (layout, styling, Ionic components)?
   
   If ANY requirement not met:
   ❌ Flag as ISSUE
   
2. VERIFY TEST COVERAGE:
   ✅ Run only the affected unit tests: npx nx affected -t test --base=origin/dev
      (whole suite, npm run test:all, only if shared config/code changed)
   ✅ All affected unit tests passing? (100%)
   ✅ Coverage ≥ 80% on changed files (lines, branches, functions, statements)?
   ✅ Run only the affected e2e specs: npm run e2e -- <specs>
      (npm run e2e -- --only-changed=origin/dev, plus specs for the changed
      pages/routes, plus e2e/smoke.spec.ts; whole suite only for shared changes)
   ✅ Do the specs the author listed in the PR match the change? If an affected
      spec is missing, run it yourself.
   ✅ All E2E specs run passing? (100%)
   
   If ANY test failing:
   ❌ Flag as ISSUE with test output
   
3. VERIFY CODE QUALITY:
   
   ✅ Signals-first:
      - All reactive state uses signal()
      - No class properties for state
      - Computed signals for derived state
   
   ✅ Standalone components:
      - Every component has standalone: true
      - Proper imports[] array
      - No NgModule dependencies
   
   ✅ File structure (4 files per component):
      - [component].ts (logic)
      - [component].html (template)
      - [component].scss (styles)
      - [component].spec.ts (tests)
   
   ✅ Template syntax:
      - Uses @if, @for, @let (not *ngIf, *ngFor)
      - No subscribe() in template (use signals)
      - track attributes on @for loops
   
   ✅ Change detection:
      - changeDetection: 'OnPush' on all components
   
   ✅ Error handling:
      - Errors handled via signals
      - Error messages displayed to user
      - No unhandled rejections
   
   ✅ Type safety:
      - TypeScript strict mode
      - No implicit any
      - Proper typing throughout
   
   ✅ Comments:
      - Comments explain WHY, not WHAT
      - No obvious comments on self-explanatory code
      - Complex logic documented
   
   ✅ Naming:
      - Clear, meaningful variable/function names
      - CamelCase for components/services
      - kebab-case for selectors/filenames
   
   ✅ No hardcoded values:
      - Config in environment files
      - Constants defined properly
   
   If ANY standard violated:
   ❌ Flag as ISSUE with exact location
   
4. VERIFY LINTING & BUILD:
   ✅ npm run lint passes? (0 errors)
   ✅ npm run build succeeds?
   ✅ No console.log() in production code?
   ✅ No unused imports/variables?
   
   If ANY lint error or build failure:
   ❌ Flag as ISSUE
   
4b. VERIFY LIGHTHOUSE (PRs with UI changes):
   ✅ PR description has a `## Lighthouse` table (route × mobile/desktop, with the dev baseline) and links to the reports on ClickUp?
   ✅ Accessibility ≥ 90 on every route audited (or no lower than dev, with the remaining failing audits listed)?
   ✅ No Performance drop of 10+ points against the baseline left unexplained?
   ✅ No NEW failing Best Practices / SEO / Agentic Browsing audits that the change introduced?
   Spot-check: re-run `lighthouse` on one touched route (mobile, same flags as code-task step 4d) and confirm the score is within ~5 points of the PR's number.

   If the section is missing or a11y < 90:
   ❌ Flag as ISSUE (High)

5. VERIFY DOCUMENTATION:
   ✅ Complex logic has comments explaining WHY
   ✅ Public methods/functions documented
   ✅ No obvious mistakes or incomplete code
   
   If ANY documentation missing:
   ⚠️ Flag as ISSUE (if critical), or NOTE (if minor)

6. REVIEW RESULTS:
   
   If NO issues found:
   ✅ GREEN LIGHT - All checks passed
      - All tests passing (100%)
      - Coverage ≥ 80%
      - Code meets all standards
      - Ready for approval & merge
   
   If issues found:
   ❌ ISSUES FOUND - List each issue
      - Issue description
      - Location (file:line)
      - Severity (Critical/High/Medium/Low)
      - Fix guidance
   
   Return to code task for fixes, then re-review

7. Final Report Format:
   
   # Code Review Report: [Feature Name]
   
   ## Status: [✅ GREEN LIGHT / ❌ ISSUES FOUND]
   
   ### Test Results
   - Unit tests: [X/X passing] (coverage: X%)
   - E2E tests: [X/X passing]
   - Lint: [0 errors / X errors]
   - Build: [✅ Success / ❌ Failure]
   
   ### Standards Compliance
   - Signals-first: [✅/❌]
   - Standalone components: [✅/❌]
   - File structure: [✅/❌]
   - Template syntax: [✅/❌]
   - TypeScript strict: [✅/❌]
   
   ### Issues Found
   [If any, list each with severity + location]
   
   [If GREEN: \"Code ready for approval and merge.\"]
   [If ISSUES: \"Please address issues and re-submit for review.\"]

8. Send Ruby: 'Code review complete. Status: [GREEN/ISSUES FOUND]. Tests: [X passing]. Coverage: [X]%. [Summary].'"
```

---

### Code Review Workflow

```
1️⃣ CODE COMPLETE
   ├─ Unit tests passing (100%)
   ├─ E2E tests passing (100%)
   ├─ 80%+ coverage
   └─ All committed to feature branch

2️⃣ CODE REVIEW TASK (Fresh agent, no context)
   ├─ Read all cached documents
   ├─ Review against PRD + Design + HLD
   ├─ Verify modern Angular standards
   ├─ Run all tests + linting + build
   └─ Report: GREEN or ISSUES FOUND

3️⃣ IF ISSUES FOUND
   ├─ Developer fixes issues
   ├─ Re-run code review task
   └─ Continue until GREEN

4️⃣ IF GREEN LIGHT
   ├─ Code ready for approval
   └─ Awaiting user approval to merge

5️⃣ USER APPROVAL
   ├─ "Approve and merge"
   └─ PR merged to main ✅
```

---

### Fresh Agent Advantage

The code reviewer is a **brand new agent with NO conversation history**:
- ✅ No bias from prior discussions
- ✅ Fresh eyes on every detail
- ✅ Objective evaluation against standards
- ✅ Catches issues developers might miss
- ✅ References only cached documents

All context needed is in the cached artifacts:
- PRD (what needs to be built)
- Design (how it should look)
- HLD (how it should work technically)
- Task breakdown (acceptance criteria)
- Modern Angular standards (code quality)

---

### Review Gate Checklist

```
✅ All unit tests passing (100%)
✅ All E2E tests passing (100%)
✅ Coverage ≥ 80%
✅ Lint: 0 errors
✅ Build: Success
✅ Lighthouse: A11y ≥ 90, no unexplained perf regression (UI PRs)
✅ Signals-first architecture
✅ Standalone components
✅ 4-file component structure
✅ Modern template syntax
✅ TypeScript strict mode
✅ Error handling implemented
✅ PRD requirements met
✅ Design implementation correct
✅ HLD architecture followed
✅ Acceptance criteria satisfied
✅ No hardcoded values
✅ Comments explain WHY
✅ No console.log() in production
✅ No unused imports/variables
```

---

