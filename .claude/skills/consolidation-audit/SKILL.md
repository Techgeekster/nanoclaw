---
name: consolidation-audit
description: Read-only audit of a repo's integration branch for duplication and maintainability after a wave of agent PRs, including a building-block inventory that catches the same pattern implemented more than once even when the code looks different (e.g. five components each wiring their own popup). Produces findings sized for workers, repeats after each round until clean. Use after a wave merges and before a human re-test or milestone sign-off.
---

# Consolidation audit

A fresh, read-only pass over the integration branch (e.g. `dev`). The repo supplies its specifics in `.consolidation-audit.json` (commands, building-block list, paths); this skill is the method. Run it with the strongest model available, in a fresh context, never by the agent that wrote the code.

## When

- After every wave of PRs merges, before telling the human the wave is ready to test.
- Again after each round of fixes merges, until a pass is clean (see "Stop rules").

## Steps

1. **Baseline.** Note the commit audited. Re-check every finding from the previous round's report: fixed, partly fixed or open, with file:line evidence.
2. **Textual duplication.** Run jscpd with the repo's settings (production code, then including specs, then e2e). Compare with the previous round's numbers. Every new clone is a finding.
3. **Building-block inventory (structural duplication).** jscpd only finds copied text; this finds the same job done twice in different words.
   - For each building block in the repo's config (popups/overlays, dialogs, form fields, selects, buttons, tabs, cards, banners, toasts, date pickers, HTTP clients, state stores, error handling, i18n helpers, …), list **every implementation** in the codebase: search by the config's signatures (imports, selectors, CSS patterns) and by reading components that do the same job.
   - A block with more than one implementation is a finding, however different the code looks, unless the config lists the exception with a reason.
   - Also look for blocks the config doesn't list yet: any UI or logic pattern that appears in three or more places. Propose adding it.
   - Check that each block's single home is enforced (a lint rule or a `.pr-verify.json` guard). An unenforced block is a finding.
4. **Dead and loose code.** knip (unused exports, types, enum members, files, dependencies); typecheck; lint warnings.
5. **Maintainability for agents and humans.** Names that say what things are; one purpose per file; types and enums instead of loose strings; doc comments on shared code; tests that test behavior, not copies; instruction files (`CLAUDE.md`, `AGENTS.md`, docs) current with the code.
6. **Report** as a doc or file: verdict line (`CLEAN` or `ACTION: N findings (High a · Med b · Low c)`), the previous-round follow-up table, a findings table (`# | Title | Size | Value | Risk | Visual`), each finding with file:line evidence and the shared home it should move to, the metrics table compared with last round, and a deferred list. Findings are sized so one worker PR fixes one finding (or a few tightly related ones).
7. **Hand off.** Each finding becomes an issue and a worker brief; the verifier merges them with `pr-verify`, then this audit runs again.

## Stop rules

- A pass with no High or Medium findings and no new duplication: clean; stop.
- Two passes in a row whose numbers don't shrink: stop and ask the human.
- Ten passes: stop and check cost with the human.

## `.consolidation-audit.json` (in the target repo)

```json
{
  "branch": "dev",
  "jscpd": { "production": "<command>", "withSpecs": "<command>", "e2e": "<command>" },
  "knip": "npx -y knip --reporter json --no-progress",
  "typecheck": ["<command>"],
  "buildingBlocks": [
    {
      "name": "Popup / overlay",
      "home": "libs/design-system/src/lib/popover/",
      "signatures": ["@angular/cdk/overlay", "cdkConnectedOverlay", "position: fixed"],
      "enforcedBy": "eslint no-restricted-imports",
      "exceptions": []
    }
  ]
}
```
