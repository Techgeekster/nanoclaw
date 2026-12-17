---
name: hld-outside-app
description: Write the "Outside the app" section of an HLD for any repo. Use while writing an HLD whose feature sends email, uses links or redirects, serves public assets, ships through a release channel (app store, HACS, package registry), or depends on per-environment config. Lists every surface a user sees outside the running app, the config each environment needs, and how each is checked where it's deployed, the way an outside client sees it. Read-only.
---

# HLD outside-the-app checklist

Local renders and green CI don't prove these work. An email image that renders locally can break in Gmail. A release can install fine from a dev checkout and fail from the store.

## Rules

- **Read the repo's HLD profile** (`docs/hld-profile.md`), sections "Outside the app" and "Release flow".
- **Follow the repo's existing homes** for email layout, asset serving, redirects and release packaging. The profile names them.
- **Production config is Tia's call.** Any change to it is a question for her.
- **Map each environment to what backs it** (database or project, API, sites, email sender) from the profile. Where two environments share one backing service, such as staging using the dev database, say what that means for every per-project item: scheduled jobs, webhooks, auth hooks, vault secrets and auth emails run once per project, so they serve only one of the environments sharing it. Never ask Tia whether environments share something the profile records; if the profile doesn't say, find out from the repo's config and add it to the profile.

## 1. Surfaces

| Surface (email, link, redirect, public asset, webhook, release package) | Where it's built | What it points at, per environment | Who sees it (which client or app) |

## 2. Config per environment

| Setting | <each environment in the profile> | Who sets it |

Include allowed origins, redirect allowlists, and version or compatibility requirements, such as a minimum platform version.

## 3. Deployed checks

For each surface, the check run after it ships:
- **Assets:** fetch from outside. Expect a 200, the right content type, and no login redirect.
- **Email:** send it to a test inbox and look at it in a real client.
- **Links and redirects:** follow each one from a signed-out browser and check it lands on the right environment.
- **Release packages:** install from the real channel on a clean setup.

## 4. HLD section

```markdown
## Outside the app
### Surfaces
### Config per environment
### Deployed checks
### Questions for Tia
```

## Done when

- Every surface has a deployed check.
- Every setting has a value for every environment, or is marked for Tia.
