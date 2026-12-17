---
name: hld
description: Write or update a High-Level Design (HLD) for any repo. Use whenever an HLD is created or revised, after the PRD and design are final and before tasking. Reads the repo's HLD profile, decides the model for the first pass (asks Tia about Fable when the feature is complex), then runs the required HLD skills in order (reuse plan, data and security, API contract, test plan, outside the app, PR plan).
---

# HLD

An HLD isn't done until every required section is in it. Missing sections are why work gets rebuilt, re-sliced, or caught late in review.

## 0. Read the repo's HLD profile

Every repo keeps an HLD profile at `docs/hld-profile.md` on its integration branch. It says:
- where the repo keeps each thing these skills look for (UI building blocks, shared code, data, API, tests, environments);
- the repo's rules;
- its integration branch.

Read it from the integration branch:

```bash
git fetch origin <branch>
git show origin/<branch>:docs/hld-profile.md
```

Also read the repo's root `AGENTS.md`, or `CLAUDE.md` if there's no `AGENTS.md`.

**If the repo has no profile:** stop and write one first, from the template in `profile-template.md` next to this skill. Fill it in from the code, then show it to Tia along with the HLD. Never guess paths.

## 1. Model routing (before the HLD task starts)

The orchestrator scores the feature from the PRD and design. The feature is **complex** if two or more of these are true, plus any extra criteria in the profile's "Complexity" section:

- it touches 3 or more screens, pages, or UI cards;
- it adds or changes stored data, migrations, roles, or permissions;
- it adds a new API module or service, or 3 or more endpoints or services;
- it needs new shared UI building blocks, or promotions into them;
- it involves auth, email, payments, an external service, or a data migration on production;
- it spans more than one app or package.

**If the feature is complex and Fable is available:**
1. Ask Tia first, in one line: "The <feature> HLD looks complex (<criteria hit>). Fable would help get it right the first time. Can we use Fable for the first pass?"
2. If she says yes, run the **first pass only** on Fable.
3. Every revision runs on Opus.

**Otherwise** use Opus. Never use Fable without Tia's yes for that HLD.

## 2. Required skills, in order

Run each one and add its section to the HLD:

1. `hld-reuse-plan`
2. `hld-data-security`
3. `hld-api-contract`
4. `hld-test-plan`
5. `hld-outside-app`
6. `hld-pr-slicing` (always last, because it builds on the others)

A section may be "N/A" only with a one-line reason, for example "no stored data changes". The profile can also mark an area as not present in the repo.

## 3. Finish

- Gather every skill's questions for Tia into one list at the top of the HLD.
- Mark the HLD `[DRAFT]` until Tia approves it.
- Tasking starts from the PR plan's waves.
