---
name: hld-api-contract
description: Write the "API contract" section of an HLD for any repo. Use while writing an HLD whose feature adds or changes an API surface (REST endpoints, websocket commands, platform services, CLI commands). Fixes the shared request and response types, validation, errors, translation keys and docs before work splits, so the pieces can be built in parallel against one contract. Read-only.
---

# HLD API contract

The contract is the feature's first prep PR. Once its shared types merge, the caller and implementer sides can be built at the same time.

## Rules

- **Read the repo's HLD profile** (`docs/hld-profile.md`), section "API surface". It gives the kind of API, the closest example module to copy, and the validation, error, translation and API-doc homes.
- **Reuse before inventing.** Check the existing validators, error helpers and shared types before adding new ones.
- **Baseline is the integration branch.** Record its SHA.

## 1. Surface

| Operation (method + path / command / service) | Who may call it | Input (type) | Output (type) | Errors (code + message key) | Paging / limits |

For each operation, state:
- the handler, service and module names, modeled on the profile's example module;
- the validation for each input, naming the existing helper or the new one needed, with its test;
- the API docs it needs, if the repo documents its API.

## 2. Shared types

- Types and enums both sides use go in the repo's shared-types home. Write their fields out in full.
- Any fixed set of values gets an enum or union type, never a bare string.

## 3. Errors and translations

- Every error and user-facing string gets a key in each language the repo supports.
- Reuse existing keys where the meaning matches. List the new ones.

## 4. Caller side

- **Calls:** the client or service method for each operation, using the repo's shared request and error helpers.
- **State:** where the state lives.
- **Screen states:** the loading, empty and error states for each screen.

## 5. HLD section

```markdown
## API contract
Baseline: <branch> @ <sha>
### Operations         (table from step 1)
### Shared types       (file + definitions)
### Validation         (reused / new)
### Errors and translations
### Caller services and state
### Contract prep PR   (types + enums + keys; lands first)
```

## Done when

- Every operation has its access rule, types, errors and docs.
- The shared types are written out in full.
