---
name: hld-test-plan
description: Write the "Test plan" section of an HLD for any repo. Use while writing any HLD. Decides at design time which vital user workflows get end-to-end tests, what unit tests cover, what test data each needs, and drafts the manual checks Tia will run before release. If the repo has no test setup yet, plans adding one. Read-only.
---

# HLD test plan

## Rules

- **Read the repo's HLD profile** (`docs/hld-profile.md`), sections "Tests" and "Release flow". Follow the repo's own test rules, layout and accounts.
- **End-to-end tests cover only vital user workflows,** the paths a real user must complete. Edge cases, validation and error branches get unit tests.
- **Manual checks never use the accounts that automated tests share.**
- **No tests or CI yet?** Then the first wave of the PR plan adds the minimum harness: unit test framework, one smoke test, and CI running it. Name the tools in the HLD.

## 1. Vital workflows (end-to-end)

| Workflow (user goal, start → finish) | Test file | Account / fixture | Data it needs and how it's reset |

Extend existing tests and page objects; don't start parallel ones.

## 2. Unit coverage

For each new or changed file type, say what its tests prove, such as:
- handlers and services: access, status codes;
- validators: bounds, bad input;
- migrations or storage upgrades;
- UI states: loading, empty, error, filled.

Every answer in the data and security threat check gets a test.

## 3. Test data

- **Fixtures and seed data:** list the new ones.
- **Cleanup:** every manual-check account or seeded record has a cleanup step.

## 4. Manual checks for Tia (draft)

The rows of the test-plan doc Tia gets at "ready to test":
- only what this feature changes;
- each row with a Why column;
- written against the environment named in the profile's release flow;
- any check that needs an agent says "ask the orchestrator" (whoever runs this repo's workflow, named in the profile), never a specific agent by name.

## 5. HLD section

```markdown
## Test plan
### End-to-end (vital workflows)
### Unit coverage (including threat-check tests)
### Test harness to add (if none exists)
### Test data and cleanup
### Manual checks (draft)   (step | expected | why)
```

## Done when

- Each vital workflow has one end-to-end row.
- Each threat-check answer has a test.
- The manual rows are ready to paste.
