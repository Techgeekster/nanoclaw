# HLD profile: <repo>

The HLD skills (`hld`, `hld-reuse-plan`, `hld-data-security`, `hld-api-contract`, `hld-test-plan`, `hld-outside-app`, `hld-pr-slicing`, `hld-tasking`) read this file to learn where this repo keeps things. Keep it short. Every path must exist on the integration branch. Write "None" for an area the repo doesn't have.

## Basics
- Integration branch: <dev | main>; PRs target it.
- Stack: <languages, frameworks, runtime>
- Instructions: <AGENTS.md path(s)>
- Owner for decisions: Tia

## UI building blocks (hld-reuse-plan)
- Shared component library: <path>, naming (<prefix>), how to list components and their inputs
- One-home / single-implementation rules: <inventory file + lint rule, or None>
- Style tokens and helpers: <path>
- Icons: <path + how to add>
- Where hand-rolled UI hides: <dirs to search for repeated markup or styles>
- Rules: <for example "DS components are business-logic-agnostic">

## Shared code
- <path>: <what lives there>

## Data and security (hld-data-security)
- Storage: <database / files / platform store>, schema or model location
- Migrations: <path + naming + test harness, or "storage version bump in X">
- Access model: <how callers are authenticated and how ownership is enforced>
- Known patterns to copy: <file paths>

## API surface (hld-api-contract)
- Kind: <REST / websocket / platform services / CLI>
- Location and closest example module: <paths>
- Validation helpers, error format, i18n keys, API docs: <paths>

## Tests (hld-test-plan)
- Unit: <framework, location, how to run>
- End-to-end / integration: <framework, rules, accounts, or None>
- CI: <workflow files, or None>

## Outside the app (hld-outside-app)
- Surfaces: <emails, links, redirects, public assets, release channels>
- Environments: <list, URLs, where config lives>
- What backs each environment: <for each one: database or project, API, sites, email sender; say which are shared, e.g. "staging uses the dev Supabase project">

## Release flow
- <for example "dev → staging → main, Tia approves staging/main">
- Orchestrator: <the agent that runs this repo's workflow, e.g. Pawsie>

## Tasking (hld-tasking)
- Issue title format: <default "[<milestone short name>] PR <letter>: <name>">
- Area labels: <for example frontend, backend, db, e2e>
- Linking: <how issues and PRs reference each other, and any forbidden keywords, e.g. "Issue: #N in PRs; never Closes/Fixes/Resolves">
- Required reference links in every issue: <for example PRD, every design file, HLD, as ClickUp URLs>

## Complexity (extra criteria for model routing)
- <repo-specific signs a feature is complex>
