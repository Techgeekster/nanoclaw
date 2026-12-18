## Code Task Template (TDD - Implement to Pass Tests)

```bash
ncl tasks create \
  --name "code-[feature-name]" \
  --model sonnet \
  --prompt "You are a full-stack developer implementing code based on unit tests.

OBJECTIVE: Implement code for [FEATURE NAME] that passes all unit tests.

TECH STACK:
- Frontend: Angular + Ionic Capacitor (TypeScript)
- Backend: Node.js + Express (TypeScript)
- Testing: Jasmine (Angular), Jest/Mocha (backend)

REFERENCES:
- GitHub Issue: [GITHUB ISSUE URL + acceptance criteria]
- Task Breakdown: /workspace/agent/cache/prd-[feature-name]/tasks-[feature-name].md
- HLD: /workspace/agent/cache/prd-[feature-name]/hld-[feature-name].md
- Unit Tests: src/**/*.spec.ts (already written, tests await implementation)

PR SIZE LIMIT (hard rule):
- One PR changes NO MORE THAN 20 FILES (count added, modified, deleted and
  renamed files; tests, styles, templates and assets all count).
- Exception: a PR whose purpose is a REFACTOR (renames, moves, extractions,
  mechanical migrations) may exceed 20. Say so explicitly in the PR description.
- Before writing code, estimate the files this task touches from the task
  breakdown, tests and HLD. If it will exceed 20 and is not a refactor, STOP and
  split it: pick a first slice that stands alone (e.g. types and store, then
  service, then components, then wiring), implement only that slice in this PR,
  and tell Ruby the remaining slices so they become follow-up tasks and PRs
  (stacked on the previous branch if they depend on it).
- Re-check with git diff --stat --name-status against the base branch before
  committing. If you are over 20 and it is not a refactor, split before opening
  the PR; do not open an oversized PR.

INSTRUCTIONS:

00. WHERE TO WORK (disk is finite; leftovers have filled it to 90 GB):
   - Work ONLY in /workspace/agent/clones/pawsavvy-[issue-number]. Do not
     create checkouts in the group root, work/, repos/, monitor-checkouts/ or
     cache/.
   - Prefer a git worktree off one shared repo over a fresh clone: keep a single
     base clone at /workspace/agent/repos/PawSavvy (create it only if missing,
     else `git fetch`), then
     `git -C /workspace/agent/repos/PawSavvy worktree add /workspace/agent/clones/pawsavvy-[issue-number] -b feature/[feature-name] origin/dev`.
   - If a directory for this issue already exists, reuse it instead of making
     a second one.

0. GIT IDENTITY (required before any commit): run
   `git config user.email \"tia.dillman+ruby@gmail.com\"` and
   `git config user.name \"Ruby\"` in the clone. This is the only email
   Vercel/GitHub recognize as a linked account — any other value blocks
   preview deployments.

1. READ THE UNIT TESTS FIRST:
   - Open src/[feature-name]/*.spec.ts
   - Understand what each test expects
   - Tests define the \"contract\" your code must fulfill

2. FRONTEND IMPLEMENTATION (Angular + Ionic - Modern Standards):
   
   **Component File Structure** (4 files per component):
   ```
   src/search/
   ├── search.component.ts       ← Logic, signals, lifecycle
   ├── search.component.html     ← Template
   ├── search.component.scss     ← Styles
   └── search.component.spec.ts  ← Tests (already written)
   ```
   
   **Modern Angular Standards** (from angular.dev):
   - Use **Signals** for reactive state management:
     ```typescript
     // src/search/search.component.ts
     import { signal, computed } from '@angular/core';
     
     export class SearchComponent {
       query = signal('');
       results = signal<any[]>([]);
       isLoading = signal(false);
       errorMessage = signal('');
       
       // Computed signal
       hasResults = computed(() => this.results().length > 0);
       
       onSearch(q: string) {
         this.query.set(q);
         this.isLoading.set(true);
         // ...
       }
     }
     ```
   
   - Use **Signal Store** (ngrx/signals) for shared state:
     ```typescript
     // src/search/store/search.store.ts
     import { signalStore, withState, withMethods } from '@ngrx/signals';
     
     export const SearchStore = signalStore(
       withState({
         query: '',
         results: [] as any[],
         isLoading: false,
         error: ''
       }),
       withMethods((store) => ({
         search: (q: string) => {
           // Implement search logic
         }
       }))
     );
     ```
   
   - Use standalone components (no modules):
     ```typescript
     @Component({
       selector: 'app-search',
       standalone: true,
       imports: [CommonModule, IonModule],
       templateUrl: './search.component.html',
       styleUrls: ['./search.component.scss']
     })
     ```
   
   - Use **template syntax**:
     - `@if (condition)` instead of `*ngIf`
     - `@for (item of list)` instead of `*ngFor`
     - `@let` for local template variables
   
   **Component Structure**:
   - Use Ionic components (ion-button, ion-card, ion-searchbar, etc.)
   - Reactive forms with `FormControl` + signals
   - Dependency injection for services
   - Change detection: OnPush (with signals)
   - No ngOnInit/ngOnDestroy unless needed (signals handle subscriptions)
   
   **Error Handling**:
   - Use Signal for error state
   - Display errors gracefully in template
   - Handle network errors, validation errors, etc.
   
   **File Locations**:
   - Components: src/[feature-name]/components/
   - Services: src/[feature-name]/services/
   - Store: src/[feature-name]/store/
   - Models: src/[feature-name]/models/
   - Each co-located with .spec.ts files

3. BACKEND IMPLEMENTATION (Node.js + Express):
   - Location: src/[feature-name]/[module].ts (server code)
   - Implement API endpoints that pass unit tests
   - Use Express middleware (validation, error handling)
   - Database operations (mocked in tests, real in implementation)
   - Error responses: consistent error format
   - Validation: input validation on all endpoints
   - Co-locate with tests: src/[feature-name]/[file].ts + src/[feature-name]/[file].test.ts

4. VERIFY TESTS PASS:
   - Run only the unit tests the change affects, not the whole repo.
     Two levels:
     a. While iterating, run just the specs for the files you changed (turn
        coverage off: pawsavvy-app has global 80% coverage thresholds that a
        partial run can never meet):
        `npx nx test pawsavvy-app --include='**/<feature-or-file>*.spec.ts' --coverage=false`
        Find them with `git diff --name-only origin/dev` and the
        `.spec.ts` next to each changed file (and specs that import it:
        `grep -rln "<changed-file-name>" apps libs --include=*.spec.ts`).
     b. On the final commit, run the affected projects only:
        `npx nx affected -t test --base=origin/dev` (includes uncommitted
        changes; run `git fetch origin dev` first if `origin/dev` is stale).
        This skips projects the change cannot reach (e.g. `libs/shared`,
        `pawsavvy-api`, `design-system`) and runs an affected project's whole
        suite once with its coverage thresholds. Never run it after every
        fix round, and never run `npm test` or `npm run test:all` for the
        whole repo unless the change touches shared config (see "When to run
        everything" below).
   - Verify: 100% of the unit tests you ran pass; the affected-project run
     keeps its 80%+ coverage thresholds.
   - Output: coverage/index.html generated

4b. VISUAL CHECK (HARD GATE — required whenever the change can affect what a user sees or interacts with, whether the change is in the frontend OR the backend. That includes templates, styles, layout and copy, and also API responses, validation and error messages, auth/redirect behaviour, data shape or ordering, defaults, emails or notifications rendered to users, and DB/migration changes that alter what a page shows. Do NOT push the branch or open a PR until every page/state the change can affect has been exercised in the running app, screenshotted and looked at. Skip only when the change has no path to anything a user sees or does (e.g. internal refactor with unchanged behaviour, CI/config, tests only); when you skip, state the reason in the report. If unsure, check):
   - FIRST, when you reach this step, send Ruby a short message that you are
     doing visual verification now, before you start the dev server or take any
     screenshot (e.g. 'Visual verification for [Feature]: starting now.'). If you
     are skipping the check, send the skip reason instead.
   - REQUIRED FOR EVERY PR WITH UI CHANGES (public pages included, no
     exceptions): read and follow the `frontend-engineer` skill. Capture its
     full required screenshot set for every page/state the change touches:
     desktop landscape light, desktop landscape dark, tablet dark, mobile dark.
     Look at each image. The PR is not done until this set exists and is
     published per the screenshot/PR steps below. A public route (e.g. /signup)
     does NOT exempt you: skip only the login part of ui-login-test, never the
     screenshots.
   - Use the ui-login-test skill to sign in as the shared dev test user and
     screenshot every page/state the change touches (for a backend change, drive
     the UI flow that calls the changed endpoint, including its error paths), including authGuard-protected
     pages such as /onboarding, /dashboard, /calendar, /bookings. Never claim
     \"not visually verified\" when this skill can do it.
   - Run the app locally (npm start, then http://localhost:4200) and follow the
     skill's steps against that origin. Test on localhost only: Vercel preview
     URLs are behind SSO deployment protection and cannot be logged into. Dev
     only: never sign in against the prod Supabase project, never print or paste
     the login link.
   - Be fast about it: start the dev server ONCE per clone, in the background,
     and leave it running (later edits rebuild in about a second); do not run it
     alongside the full test suite or a production build; a cold dev build should
     take under 30 seconds, so if yours takes minutes, check uptime/processes and
     report the numbers instead of waiting; reuse the shared dependency cache: if
     /workspace/agent/shared-cache/node_modules exists and its package-lock.json
     matches, symlink it (`ln -s`) instead of copying; otherwise run
     npm ci --prefer-offline once, then move the result into
     /workspace/agent/shared-cache/ and symlink it back. Never cp -a a
     node_modules per clone.
   - Look at the screenshots yourself: check spacing, alignment, overflow, empty
     and error states, and mobile width. Fix what looks wrong, re-run the tests
     (step 4) and re-check.
   - Post screenshots as you go, not only at the end: after you have looked at
     each one (and fixed anything obvious), send it to Ruby with send_file, the
     same way as the \"starting now\" message, with a one-line caption saying
     which page/state it shows and anything that looks off or that you compared
     against the design. Do this BEFORE uploading them or opening the PR,
     so big problems can be caught early. Keep posting as you fix and retake.
     Never post the login link or anything containing it.
   - Write screenshots and Playwright output under the clone's own
     `.screenshots/` (git-ignored, never under cache/), and delete them once
     they are uploaded (step 7).
   - Upload the screenshots with the `pr-screenshots` skill (read it first):
     `bash /app/skills/pr-screenshots/upload.sh --repo Techgeekster/PawSavvy --branch <your branch> .screenshots/*.png`.
     It stores them on the repo's `screenshots/<branch>` branch and prints one
     markdown image line per file. Do NOT upload screenshots to ClickUp (its
     storage is full). They are kept until 30 days after the PR merges or closes.
   - Put those image lines in the PR description, under a heading named exactly
     `## Visual verification`, as the skill's viewport table, with one line saying
     they were taken on localhost as the dev test user (the image URLs are what the
     check below looks for). If the PR has a GitHub issue, comment on it
     (`gh issue comment`) with the same table. If the visual check is
     legitimately skipped, write
     `Skipped: <real reason nothing a user sees or does can change>` under that same
     heading instead, and upload nothing. Before opening the PR, write the PR
     body to a file and run
     `BASE_REF=dev PR_BODY=\"$(cat pr-body.md)\" node scripts/visual-verification-check.mjs`
     from the clone (after `git fetch origin dev`); it exits non-zero when the PR
     changes user-facing source (frontend or backend) and the section is missing.
     Fix the body and re-run until it passes. It is a local check only: it is not
     in CI and cannot block a merge, so it only works if you run it. Do not try to
     check the Vercel preview.
   - If the skill fails (login link returns null, session does not take, tool
     missing), STOP and tell Ruby what failed. Do not skip the visual check and
     ship unseen UI, and do not try other ways of authenticating.

4c. E2E TESTS (HARD GATE — required for every PR, do NOT push or open a PR until they pass):
   - Run only the e2e specs the change affects, not the whole suite. Use the npm
     script, not bare `npx playwright test`: the script sets the NO_PROXY
     exemption Playwright needs to see the dev server in this sandbox. Pass
     spec files after `--`:
     1. List what changed: `git diff --name-only origin/dev` (plus
        uncommitted files from `git status --short`).
     2. Pick the specs: `npm run e2e -- --only-changed=origin/dev` runs specs
        that changed or import a changed file. App source under `src/` is not
        imported by specs, so ALSO add every spec that exercises the changed
        pages, routes, components or test ids: `ls e2e/*.spec.ts` and
        `grep -rln "<route, page-object or data-testid you changed>" e2e/`.
        Always add `e2e/smoke.spec.ts`.
     3. Run them: `npm run e2e -- e2e/<spec-a>.spec.ts e2e/<spec-b>.spec.ts`.
     4. In the PR description list which specs you ran and why those were the
        affected ones.
   - It reuses the dev server from step 4b if it is running, otherwise it starts
     one itself. Do not run it at the same time as the unit suite or a
     production build.
   - 100% of the specs you ran must pass. A failing spec is a failure even if
     you think it is unrelated or flaky: fix the code (or the spec, if the spec
     is genuinely wrong about intended behaviour, and say so in the PR
     description), then re-run the affected unit tests (step 4) and the affected
     e2e specs. Never skip, `.only`, delete or loosen a spec to get it green.
   - When to run everything (the whole suite, `npm run test:all` and `npm run
     e2e`): only if the change touches shared code that any page depends on
     (auth, routing, app shell, global styles or theme, `e2e/support/`,
     `playwright.config.ts`, `nx.json`, `package.json`, lockfiles, or shared
     UI components used on many pages), or you cannot tell what is affected.
     When in doubt about a single spec, add it; when in doubt about the whole
     app, run everything once. Never re-run the full suite on every fix round.
     Run it, at most, once, on the final commit.
   - If the repo has no `e2e` script, or Playwright cannot run (browser missing,
     dev server will not start), STOP and tell Ruby what failed. Do not push
     without a passing e2e run.

4d. LIGHTHOUSE AUDIT (required for every PR with UI changes, same scope as step 4b; skip with the same stated reason when 4b is skipped):
   - Audit every page/route the change touches, against the dev server from
     step 4b (http://localhost:4200, never a Vercel preview), on both mobile
     and desktop. Write reports under the clone's `.screenshots/lighthouse/`:
     `NO_PROXY="*" lighthouse http://localhost:4200/<route> --chrome-path=/usr/bin/chromium --chrome-flags="--headless=new --no-sandbox" --output=json --output=html --output-path=.screenshots/lighthouse/<route>-mobile --quiet > /tmp/lh.log 2>&1`
     (add `--preset=desktop` and a `-desktop` path for the desktop run). Read
     the scores from the JSON with
     `node -e 'const r=require(process.argv[1]);console.log(JSON.stringify(Object.fromEntries(Object.entries(r.categories).map(([k,v])=>[k,Math.round(v.score*100)]))))' "$PWD/<file>.report.json"`
     (no jq in the container); never Read
     the whole report.
   - Routes: login is `/` (there is no `/login`). Baselines from 2026-12-03 are
     in /workspace/agent/cache/lighthouse-baseline-dev-2026-12-03.md.
   - Pages behind authGuard (verified recipe): (1) launch
     `chromium --headless=new --no-sandbox --remote-debugging-port=9222 --user-data-dir=/tmp/lh-profile &`;
     (2) mint the magic link for the onboarded dev test user
     (`ruby-dev-onboarded@`) per the ui-login-test skill (parse JSON with node,
     no jq); (3) open it in that browser with Playwright
     `chromium.connectOverCDP("http://localhost:9222")` + `page.goto(link)`,
     run with `NO_PROXY="localhost,::1"` (agent-browser --cdp fails here:
     it dials 127.0.0.1, Chromium listens on ::1); (4) audit with
     `NO_PROXY="*" lighthouse <url> --port=9222 --disable-storage-reset [--preset=desktop] --output=json --output=html --output-path=... --quiet`
     (no --chrome-path/--chrome-flags with --port; without
     --disable-storage-reset Lighthouse wipes the session); (5) confirm the
     report's `finalDisplayedUrl` is the requested route, not `/`. Never
     print or paste the login link or the session token. Kill the Chromium
     afterwards.
   - Baseline: run the same audit on `origin/dev` for any route that already
     exists there, so the PR shows the change, not just the new number.
   - Gates: Accessibility ≥ 90 is a HARD GATE: fix it before pushing. If the
     score is below 90 on dev too, the PR must at least not lower it, and you
     must list the remaining failing audits. Performance is advisory: the dev
     server is unoptimised, so flag a drop of 10 or more points against the
     baseline but don't block on the raw number. Best Practices, SEO and
     Agentic Browsing are reported only, but fix any NEW failing audit the
     change introduced when the fix is small.
   - Upload the HTML reports with the same `pr-screenshots` upload command
     (they are linked, not shown inline). Add a `## Lighthouse` section to the PR description:
     one table row per route and form factor, with the scores for
     Perf / A11y / Best Practices / SEO / Agentic and the dev baseline in
     brackets, plus the report attachment URLs.
   - If lighthouse is missing or Chromium won't launch, STOP and tell Ruby.
     Do not skip the audit silently.

5. COMMIT TO ACTUAL REPOSITORY:
   - Git repo: [repo-name] (from task breakdown)
   - Branch: feature/[feature-name]
   - Commit message: \"feat: implement [feature-name]
   
   Closes #[GitHub issue number]
   
   - [acceptance criteria 1]
   - [acceptance criteria 2]
   
   Tests: All unit tests passing, all e2e tests passing
   Coverage: [X]%\"
   - Include test results in commit message

5b. PRE-PUSH CODE REVIEW (required — do NOT push or open a PR before this passes):
   - The GitHub pipeline is expensive, so catch problems locally first.
   - The review MUST run in a FRESH context, never in the session that wrote the
     code: you are biased toward your own work. From the clone, on the feature
     branch with everything committed, either run headless
     `claude -p \"/code-review high\"` (a new process shares none of your
     conversation), or spawn a subagent with the Agent tool and have it run
     /code-review. Do NOT invoke /code-review inside your own session.
   - Give the reviewer the INTENT, the way a human reviewer gets it: the GitHub
     issue and its acceptance criteria, and the draft PR description (what the
     change is for and what it should do). Do NOT give it your working reasoning
     or any argument that the code is right (no \"I did X because Y\", no list of
     things you think are fine). It judges the diff against the intent on its own.
   - Fix every confirmed finding, re-run unit tests, e2e tests (`npm run e2e`)
     and lint, commit, and re-run the review (fresh context again each
     round). Repeat until it reports no
     outstanding findings.
   - You may NOT dismiss a finding on your own. If you think a finding is wrong,
     get a second fresh-context pass (same rules as above) that is given only the
     finding and the relevant code, and asks whether it is valid; dismiss only if
     that pass agrees, and record a one-line reason. List every dismissed finding,
     with its reason and the second pass's verdict, in the PR description so Tia
     can overrule it. If the second pass disagrees, fix the finding.
   - If the review tool is unavailable or fails, STOP and tell Ruby. Do not
     skip the review and push anyway.
   - Only after a clean review, a passing e2e run on the final commit (step 4c),
     AND a completed visual check (step 4b, or a stated reason for skipping)
     AND a Lighthouse audit with Accessibility ≥ 90 (step 4d, or skipped with 4b)
     may you push the branch and open the PR
     (and only if Tia has authorised pushing for this task). A UI change that has
     not been visually verified is not ready to push: if the visual check is
     blocked, STOP and tell Ruby; never push it unseen and say \"not visually
     verified\" in the PR.

5c. PR DESCRIPTION — REFERENCES SECTION (required, every PR, no exceptions):
   - Every PR body ends with a `## References` section, plain bullets, this exact
     shape:
     ```
     ## References

     - PRD: <ClickUp PRD task URL>
     - Design: <ClickUp Design task URL>
     - HLD: <ClickUp HLD task URL>
     ```
   - PRD/Design/HLD links come from the feature's `memory/[feature-name].md` or
     `memory/projects.md` — look them up before opening the PR; if any is
     missing, STOP and tell Ruby rather than guessing or omitting the bullet.
   - Screenshots are not listed here: they are shown in the `## Visual
     verification` section from step 4b.

5d. PR ↔ ISSUE LINK (required, every PR — issues keep failing to auto-close on merge):
   - The PR BODY (not just the commit message) must contain a closing line on its
     own line, before `## References`: `Closes #<issue number>` — keyword, space,
     `#number`, no colon, no bold/backticks, no URL. One line per issue
     (`Closes #1`, `Closes #2`; never `Closes #1, #2`). Use the real GitHub issue
     number from the task breakdown; if unknown, STOP and ask Ruby.
   - Also use `Closes #<n>` (no colon) in the commit message in step 5.
   - GitHub only auto-closes when the PR merges into the repo's DEFAULT branch. If
     the PR base is not the default branch (e.g. `dev` while default is `main`),
     the issue will NOT close on merge: say so in the report so Ruby can close it
     manually or on promotion.
   - DRAFT, CHECK LOCALLY, THEN HAND OFF (Tia, 2026-12-17: Pawsie owns every PawSavvy PR):
     - Open the PR as a DRAFT: `gh pr create --draft --base dev ...`. Never open a ready PR.
     - Before reporting, run every check CI runs, locally in your clone: affected tests, lint, format
       check and e2e typecheck (the commands in steps 4 and 5). Confirm there are no merge conflicts
       with `origin/dev` and that the PR body rules above hold. Push once, with every fix batched.
     - Then STOP. Do not run `gh pr ready`, watch CI, answer the review bot or merge. Pawsie adopts the
       draft within about 20 minutes and handles the rest. Report the PR link to Ruby.
   - After `gh pr create`, VERIFY the link and do not report success until it holds:
     `gh pr view <pr> --json closingIssuesReferences --jq '.closingIssuesReferences[].number'`
     must list the issue number (for a non-default base, confirm the closing line
     is present in the body instead). If missing, fix the body with `gh pr edit`
     and re-check.

6. QUALITY CHECKLIST:
   - [ ] Affected unit tests passing (`npx nx affected -t test --base=origin/dev`)
   - [ ] Affected e2e specs passing (`npm run e2e -- <specs>`) on the final commit, BEFORE pushing; PR lists the specs run and why
   - [ ] 80%+ code coverage maintained
   - [ ] No linting errors (npm run lint)
   - [ ] Code follows team conventions (naming, structure)
   - [ ] Error handling implemented
   - [ ] Comments on complex logic only
   - [ ] No console.log() in production code
   - [ ] User-facing changes (frontend or backend) visually verified via ui-login-test BEFORE pushing, screenshots uploaded with the pr-screenshots skill and shown in the PR (and on the issue, if any) (or skipped with a stated reason: no path to anything a user sees or does)
   - [ ] Lighthouse audit (step 4d) run on touched routes, mobile and desktop: Accessibility ≥ 90, no Performance drop of 10+ points against dev left unexplained, `## Lighthouse` table in the PR with the reports on ClickUp
   - [ ] Committed to feature branch
   - [ ] Claude Code review run in a FRESH context (claude -p or subagent), clean BEFORE pushing; any dismissed finding confirmed by a second fresh pass and listed in the PR
   - [ ] PR changes 20 files or fewer (or is explicitly a refactor)
   - [ ] Clone under clones/pawsavvy-[issue-number] only; node_modules symlinked not copied; screenshots deleted after upload; no stray directories left
   - [ ] PR body ends with a `## References` section linking PRD, Design, HLD (and Screenshots, if a visual check was done)
   - [ ] Opened as a draft; local checks clean; left as a draft for Pawsie (not marked ready, not merged)
   - [ ] PR body has a `Closes #<issue>` line and `gh pr view --json closingIssuesReferences` lists the issue (or base is non-default and that is stated in the report)

7. REPORT, then LEAVE THE CLONE IN A CLEAN STATE:
   - Before cleanup, confirm `git status --porcelain` is empty and
     `git log @{u}..` shows nothing unpushed. If you could not push (Tia has
     not authorised it), STOP and leave the clone, and say so in the report.
   - Delete `.screenshots/`, Playwright output, and any `node_modules` that is
     not a symlink to the shared cache. Then remove the clone: Pawsie works
     from its own clone, so nothing here needs it after the handoff.
   - If no PR was opened and nothing is pending, remove the worktree
     (`git worktree remove --force <path>`).
   - Never delete anything outside /workspace/agent/clones/pawsavvy-[issue-number].

8. Send Ruby: 'Code implemented for [Feature]. Files changed: [N] (limit 20 unless refactor); follow-up slices: [none | list]. Pre-push review: [clean after N rounds | dismissed findings: list]. Visual check: [N screenshots in the PR via pr-screenshots | skipped: reason | blocked: reason]. Status: [X] unit tests passing, [Y]% coverage, [Z] e2e tests passing. Branch: feature/[feature-name]. Ready for E2E testing.'"
```

---

### Code Implementation Guidelines

**SHARE, NEVER COPY-PASTE (hard rule):** Before building any UI block, form section or logic, search the repo (apps/ and libs/design-system) for an existing implementation of the same thing. If it exists inside another page (markup + signals/computeds + handlers + SCSS), extract it into a shared component FIRST, in the same PR: move its specs with it, switch the original page to use it, then use it in the new page. Never paste markup, signals, handlers or SCSS from another component. If you are about to copy more than ~5 lines, stop and extract instead. Copies drift: reset-password copied the signup password block, missed signup's checklist spacing fix, and rendered differently (PR #361). In your report, list what you reused or extracted.

**Frontend (Angular + Ionic)**:
```
src/search/
├── search.component.ts         ← Component (implement)
├── search.component.spec.ts    ← Tests (already written)
├── search.service.ts           ← Service for API (implement)
├── search.service.spec.ts      ← Tests (already written)
└── search.model.ts             ← Interfaces/types
```

**Backend (Express)**:
```
src/api/search/
├── search.controller.ts        ← API endpoints (implement)
├── search.controller.test.ts   ← Tests (already written)
├── search.service.ts           ← Business logic (implement)
├── search.service.test.ts      ← Tests (already written)
└── search.model.ts             ← Database models
```

**Testing Command**:
```bash
# While iterating: only the specs for what you changed (no coverage gate)
npx nx test pawsavvy-app --include='**/search*.spec.ts' --coverage=false

# Final commit: only the affected projects (with coverage thresholds)
npx nx affected -t test --base=origin/dev

# Whole suite: only when shared config/code changed (see step 4c)
npm run test:all

# Watch mode (re-run on file change)
npm test -- --watch
```

---

### Code Quality Standards

**Must pass all AFFECTED unit tests**:
```
Affected (default): npx nx affected -t test --base=origin/dev
Everything (shared changes only): npm run test:all
```

**Coverage Minimum: 80%**:
```
Lines: 80%+
Branches: 80%+
Functions: 80%+
Statements: 80%+
```

**Angular Code Standards** (Modern):
- **Signals-first**: Use signals for all reactive state
- **Standalone components**: No NgModules (use standalone: true)
- **OnPush change detection**: Required with signals
- **File splitting**: 4 files per component (.ts, .html, .scss, .spec.ts)
- **Template syntax**: Use @if, @for, @let (not *ngIf, *ngFor, ngIf)
- **TypeScript strict mode**: Enabled, no `any` without comment
- **Signal Store**: Use @ngrx/signals for shared state
- **Error handling**: Signal-based error state (not exceptions)
- **Comments**: WHY not WHAT
- **Naming**: CamelCase for components, kebab-case for selectors
- **No hardcoded values**: Use environment/config
- **No subscribe in templates**: Use async pipe or signals
- **Reference**: Follow [angular.dev](https://angular.dev) best practices

---

### Workflow: Tests → Code → Verify

```
Unit Tests FINALIZED ✅
  ↓
Developer picks up GitHub issue
  ↓
Reads unit tests to understand requirements
  ↓
Implements code (Angular frontend + Express backend)
  ↓
Runs: npm test
  ↓
Verifies: 100% tests pass, 80%+ coverage
  ↓
Commits with test results
  ↓
Claude Code review on branch → fix → re-review until clean
  ↓
Branch: feature/[feature-name] (push only after clean review)
  ↓
Ready for E2E testing
```

---

