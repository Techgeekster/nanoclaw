---
name: hld
description: Write or update a High-Level Design (HLD) for any repo. Use whenever an HLD is created or revised, after the PRD and design are final and before tasking. Reads the repo's HLD profile, decides the model for the first pass (Opus when Ruby or Pawsie is on the Cursor fallback; otherwise asks Tia about Fable when the feature is complex), then runs the required HLD skills in order (reuse plan, data and security, API contract, test plan, outside the app, PR plan).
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

**On a fallback provider (Ruby and Pawsie).** If your system prompt says you are running on Cursor or any other fallback, do NOT route this HLD to Opus or Fable. A fallback plan has its own separate model budgets, and Cursor's Opus cap has been exhausted mid-HLD before, which failed the run outright. Use the standard tier, or tell Tia the HLD would be better waiting for Claude and let her pick. Never substitute a different premium model for one she told you to wait for. Every other agent uses the routing below.

The orchestrator scores the feature from the PRD and design. The feature is **complex** if two or more of these are true, plus any extra criteria in the profile's "Complexity" section:

- it touches 3 or more screens, pages, or UI cards;
- it adds or changes stored data, migrations, roles, or permissions;
- it adds a new API module or service, or 3 or more endpoints or services;
- it needs new shared UI building blocks, or promotions into them;
- it involves auth, email, payments, an external service, or a data migration on production;
- it spans more than one app or package.

**If the feature is complex, check usage before asking.** Read `/workspace/agent/.usage.json`. The host refreshes it about every 5 minutes; its `claude.observedAt` says when. It holds:
- `claude.session`: the 5-hour window, as `percent` and `resetsText`;
- `claude.week`: the weekly window across all models;
- `claude.fable`: the weekly Fable window;
- `provider`: the provider running right now (`claude`, or a fallback).

Pick a recommendation:
- **Fable is unavailable** (`provider` isn't `claude`, or `claude.fable.percent` is 90 or more): recommend Opus now, or waiting for `claude.fable.resetsText`.
- **The 5-hour session is at 60% or more and resets within about 2 hours:** a Fable HLD could hit the cap halfway. Recommend starting right after the reset, and give the time.
- **Otherwise:** recommend starting now.

Ask Tia once, with the numbers and your recommendation in the same message:

> "The <feature> HLD looks complex (<criteria hit>). Fable would help get it right the first time. Usage: 5-hour <x>% (resets <time>), week <y>%, Fable week <z>% (resets <time>). I recommend <starting now | starting at <reset time + 5 min> so it doesn't hit the 5-hour cap | Opus, because Fable is unavailable until <time>>. If you have a usage reset you'd rather spend, say "now". Use Fable for the first pass?"

1. **If she says yes,** run the **first pass only** on Fable, at the time she picked. If she picked the reset time, schedule the task with `--process-after`.
2. **Every revision runs on Opus.**
3. **If `.usage.json` is missing or more than 30 minutes old,** say so, and ask without the numbers.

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
- Never ask Tia something the profile or the code already answers. If the profile is missing it, add it to the profile instead of asking.
- Tasking starts from the PR plan's waves.

## 4. Fold in Tia's answers (before marking it final)

Appending her answers at the top is not enough: workers build from the sections, not from the question list.

1. For each answer, find every section it changes (reuse plan, data and security, API contract, test plan, outside the app, PR plan, config tables) and rewrite those parts to match. An answer that differs from the recommendation usually changes several sections. For example, a self-hosted font is also a new public asset with a license, and a "only Tia sets the secret" answer changes the config table's "Who sets it" column.
2. Rewrite each question as its decision ("Font: self-hosted Inter (Tia, 12-17)"), and remove the recommendation text that no longer applies.
3. Update the status lines: remove "draft until Tia approves" and "nothing here is published" once it's approved and published, and mark it `[FINALIZED]`.
4. Recheck anything time-bound against the repo: open PRs the plan mentions, the baseline commit, and environment facts.
5. Last, read the HLD top to bottom once for contradictions between sections. Fix them before publishing.

## 5. Hand off for tasking

Once the HLD is `[FINALIZED]` and published, hand it to the repo's orchestrator (named in the profile's release flow). The orchestrator runs `hld-tasking`, which turns the PR plan into issues and starts the build. Tia doesn't review the tasking.
