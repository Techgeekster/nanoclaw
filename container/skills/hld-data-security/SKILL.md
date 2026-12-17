---
name: hld-data-security
description: Write the "Data and security plan" section of an HLD for any repo. Use while writing an HLD whose feature adds or changes stored data, migrations, roles, or who can see or change what. Designs the schema or storage change, its migration and rollback, the access rule for every read and write path, and a threat check, so security gaps are caught at design time. Read-only.
---

# HLD data and security plan

## Rules

- **Read the repo's HLD profile** (`docs/hld-profile.md`), section "Data and security", for:
  - storage;
  - migrations;
  - the access model;
  - patterns to copy.
- **Confirm the profile still matches the code.** If it doesn't, follow the code and note the difference.
- **Baseline is the integration branch.** Record its SHA, and read every existing migration or storage version the feature touches.
- **Design only.** Never run anything against a real database or store.
- **Access and production data are Tia's decisions.** Anything that changes who can access data, or touches production data, goes to her as a question.

## 1. Schema or storage plan

For each new or changed table, model, or stored structure:
- **Fields:** each field's type, nullability, default, and constraints.
- **Indexes:** what list and search queries need.
- **Ownership:** what ties a record to its owner, and how every query filters on it.
- **Existing data:** a backfill or upgrade path for existing data, and whether it's safe at production size.
- **Rollback:** a down-migration, or why the change is forward-only.
- **Shared types:** the types that change with it.

## 2. Access plan

| Path (endpoint, service, job, link, UI action) | Who may call it | How it's enforced | What a different owner or user gets |

## 3. Threat check

Answer each one with code paths:

1. **Ownership:** can a caller read or change someone else's data by changing an id, parameter or payload?
2. **Identity matching:** does anything grant a role or flag by matching an email or name? If so, it must require a verified identity, such as a confirmed email.
3. **Leaks to the unauthenticated:** do unauthenticated paths reveal whether an account or record exists?
4. **Bounds:** are lists paginated and capped, and are writes bounded?
5. **Personal data and secrets:** what's stored, and what's logged? Is anything needing redaction or encryption?
6. **Production migrations:** do any lock big tables, rewrite or delete data, or break older clients or versions still running?

## 4. HLD section

```markdown
## Data and security plan
Baseline: <branch> @ <sha>
### Schema / storage changes
### Migrations (order, rollback)
### Access paths      (table from step 2)
### Threat check      (answers 1–6)
### Production risks  (needs Tia's OK)
### Questions for Tia
```

## Done when

- Every read and write path has an access row.
- All six threat questions are answered with code paths.
