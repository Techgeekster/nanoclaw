---
name: hld-pr-slicing
description: Write the "PR plan" section of an HLD for any repo. Use as the last step of every HLD, after the other HLD sections. Turns the design into a dependency graph of PRs so independent work runs in parallel and only true dependencies wait, avoiding long chains of stacked PRs. Feeds tasking directly. Read-only.
---

# HLD PR plan

Stacked PRs are slow. Each merge forces the next PR to rebase, rerun CI, and get re-verified. Plan the work so most PRs build only on the integration branch.

## Rules

- **One area per PR:** a prep piece, a backend slice, a page. Size alone is never a reason to split.
- **A real dependency only:** a PR depends on another only when it truly needs code that isn't on the integration branch yet.
- **Fold rather than stack:** if B needs A and both are small or in the same area, make them one PR.
- **Check open PRs** (`gh pr list --base <branch>`) for overlapping files, and order the plan around them.

## 1. Collect the pieces

Gather them from the other sections:
- prep PRs, from the reuse plan;
- the contract PR, from the API contract;
- migrations, from data and security;
- the test harness, if the test plan adds one;
- backend and frontend work;
- end-to-end tests.

## 2. Build the graph

| PR | Contains | Depends on | Parallel with | Touches (dirs) |

Typical shape:
- **Wave 0 (parallel):** contract, shared-component prep, migrations, test harness.
- **Wave 1 (parallel):** backend slices and UI slices, built against the shared types.
- **Wave 2:** wiring and navigation, plus end-to-end tests for the vital workflows.

Flag any chain longer than two PRs, and either fold it or justify it.

## 3. Shared-file owners

List the files that parallel PRs would both edit. Typical ones:
- routes;
- translation files;
- navigation;
- one-home inventories;
- manifests and version files.

Give each one owner, or put the PRs that touch it in sequence.

## 4. HLD section

```markdown
## PR plan
### Waves                (table, grouped by wave)
### Shared-file owners
### Critical path        (the longest chain, and its wall time at ~20 min per PR cycle)
```

## Done when

- Every PR lists its dependencies.
- Nothing is stacked without a reason.
- Every shared file has one owner.
