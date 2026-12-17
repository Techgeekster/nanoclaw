---
name: hld-reuse-plan
description: Write the "Reuse plan" section of an HLD for any repo. Use while writing an HLD (the hld skill runs it first). Inventories the repo's shared UI building blocks and shared code from its HLD profile, maps every element of the feature's design to one of them, and decides what to reuse, what to extend, what new shared pieces to build because they're reusable, and what existing code to promote into the shared library first. Read-only.
---

# HLD reuse plan

The HLD decides what gets built where before any worker starts, so workers compose existing pieces and never build a second copy of one.

## Rules

- **Read the repo's HLD profile first** (`docs/hld-profile.md`, see the `hld` skill). Its "UI building blocks" and "Shared code" sections say where to look and which rules apply.
- **Baseline is the integration branch**, never a feature branch. Record its short SHA.
- **Build the catalog from the code**, not from docs or memory. Docs list only some components; the source folder is the truth.
- **Every row cites a real path.** Never mark something "new" without listing the searches that found no match.
- **Look decisions belong to Tia.** If the design looks slightly different from an existing piece, ask whether to use the existing look or add a variant, with a side-by-side or mockup. Never silently fork the look.

## 1. Inventory what exists

Use the profile's paths:

1. **Shared components.** List each one with its name, inputs and options, variants, and any stories or examples.
2. **One-home rules.** If the profile names an inventory of single-implementation blocks and a lint rule enforcing them, read every entry. A feature that needs one of those blocks uses its home or extends it.
3. **Style tokens and helpers:** colors, spacing, radius, shadows, breakpoints and mixins.
4. **Icons,** and how a new one is added.
5. **Shared code:** types, utils, constants.
6. **Hand-rolled UI.** Search the profile's "where hand-rolled UI hides" dirs for markup or styles that repeat the design's elements on two or more screens. These are promotion candidates.

## 2. List what the design needs

From the PRD and every design file, list each element on each screen:
- fields, buttons and actions;
- lists, tables and cards;
- badges;
- dialogs, menus and other floating UI;
- tabs, steppers and pagination;
- empty, loading and error states;
- messages;
- headers and layout regions.

Then add the non-UI needs: shared types, validation, formatting, and translation keys.

## 3. Decide each element

| Decision | When | The HLD must say |
|---|---|---|
| **Reuse** | An existing piece does it as-is. | Path, and the inputs or variant used. |
| **Extend** | Close, but needs a new input, variant or style hook. | The exact addition. Never a second component. |
| **New shared component** | Generic, and likely used in two or more places, now or plausibly soon. | Name, inputs, variants, the files the repo's component pattern requires, and whether it needs a one-home entry. |
| **Promote to shared** | Already exists in feature code and is generic or repeated. | Current paths and users, the new home, the migration, and that it lands as its own prep PR first. |
| **Feature-local** | Holds business logic, or truly one-off. | Why it isn't shared. |
| **Shared code** | Types, utils or constants used across features or packages. | File, following the repo's naming. |

Apply the profile's rules to every decision. If an element matches a one-home signature, the only valid decisions are Reuse or Extend.

## 4. HLD section

```markdown
## Reuse plan
Baseline: <branch> @ <sha>
### Reuse as-is            | Element | Piece | Path | Inputs/variant |
### Extend existing        | Element | Piece | Change | Why |
### New shared components  | Component | Used by | Inputs/variants | One-home entry? |
### Promote to shared      | Current code | Used on | New home | Migration |
### Feature-local          | Component | Why not shared |
### Shared code            | Name | Home | Used by |
### Prep PRs (land before feature work, in order)
### Questions for Tia (look decisions)
Searches run: <per New/Promote row>
```

## Done when

- Every design element and non-UI need has one decision with a real path.
- Every New or Promote row lists its searches.
- The prep PRs are ordered.
