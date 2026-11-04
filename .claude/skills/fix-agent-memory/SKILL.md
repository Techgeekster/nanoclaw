---
name: fix-agent-memory
description: Fix an agent whose memory files have grown too large for its context window. Symptoms are repeated "Sorry, something went wrong" replies, "Autocompact is thrashing" in the container log, or compaction right after a /clear. Audits memory sizes, backs memory up, splits oversized files into a folder with a short index without losing any text, adds a size rule to the agent's memory definition, and gets the agent onto a fresh context. Triggers on "fix memory", "memory is too big", "agent keeps compacting", "autocompact thrashing".
---

# Fix agent memory

An agent's memory lives in `groups/<folder>/memory/`. `memory/index.md` and `memory/system/definition.md` load into every new context. The other files load when the agent reads them. When an index the agent reads at the start of most tasks (usually `projects.md` or a project file) grows to tens of KB, the agent starts each task half full. One more large read then fills the window, and Claude Code stops with "Autocompact is thrashing". Reading in chunks doesn't help, because every chunk stays in context.

The fix happens on the host because the agent's own context is what's broken. Nothing gets deleted: oversized files are moved, verbatim, into smaller files behind a short index.

Ask before restarting containers or committing anything. Reading logs and files, and writing the backup, are fine without asking.

## 1. Confirm it's memory

Find the agent group and its folder:

```bash
pnpm exec tsx scripts/q.ts data/v2.db "select id, name, folder from agent_groups"
```

Find the session that's failing. Its outbound DB holds the failure notices:

```bash
pnpm exec tsx scripts/q.ts data/v2-sessions/<agent-group-id>/<session-id>/outbound.db \
  "select seq, timestamp from messages_out where content like '%went wrong%' order by seq desc limit 10"
```

Then check that session's container log. Session containers are named `ncl-<install-slug>-<session-id>`:

```bash
docker logs ncl-<slug>-<session-id> 2>&1 | grep -nE "thrashing|Context compacted|Out of credits|rate_limit" | tail -40
```

- **"Autocompact is thrashing", or compactions a few minutes apart:** this skill applies. Continue.
- **"Out of credits" or HTTP 429:** that's a usage limit, not memory. Tell the user when it resets, and stop.

To see what filled the context, read the session's transcript and list each tool call with its result size. Look for `Read` calls on large memory or `conversations/` files.

```bash
docker exec ncl-<slug>-<session-id> sh -c 'ls -t /home/node/.claude/projects/-workspace-agent/*.jsonl | head -1'
```

## 2. Audit

```bash
pnpm exec tsx .claude/skills/fix-agent-memory/scripts/memory-tools.ts audit groups/<folder>
```

This lists every memory file by size:

- **OVER:** past the limit (20KB for a concept file, 10KB for `index.md` or `projects.md`).
- **LOG:** a `type: log` history file, which is expected to be large because the agent searches it instead of reading it.

For each OVER file it prints a `sha256` and a section map (start line, end line, bytes, heading). It also reports the size of the standing instructions and whether the size rule is in `definition.md`.

## 3. Make sure the agent is idle, then back up

Every container in the group should be quiet before you move files the agent might be writing:

```bash
for c in $(docker ps --format '{{.Names}}' | grep ncl-); do
  s=${c#ncl-*-}; ls -d data/v2-sessions/<agent-group-id>/sess-* 2>/dev/null | grep -q "$s" &&
  echo "$c last=$(docker logs --tail 1 -t $c 2>&1 | cut -c1-19)"
done
```

If one logged in the last couple of minutes, wait for it to finish its turn. Then back up the whole memory folder:

```bash
mkdir -p data/backups
tar czf data/backups/memory-backup-<folder>-$(date +%Y-%m-%d-%H%M).tar.gz -C groups/<folder> memory
```

`data/` is git-ignored and outside the agent's workspace. Tell the user the backup path.

## 4. Split each oversized concept file

Read the section map, and only the parts of the file you need to classify sections. Don't read the whole file into your own context either. Sort the sections into a few groups:

- **Rules and reference:** standing rules, accounts, IDs, stack decisions. These go in small files, usually `overview.md` and `rules.md`.
- **Active work:** what's in progress or next.
- **History by feature:** finished PRs, fix rounds, verification logs. One file per feature area.

Headings are often mislabeled or duplicated, so classify by the section's first lines, not just its title.

Write a spec in your scratchpad. `outDir` is a new folder named after the file, and `sourceSha256` is the value from the audit you just ran:

```json
{
  "source": "groups/<folder>/memory/<name>.md",
  "outDir": "groups/<folder>/memory/<name>",
  "sourceSha256": "<from the audit>",
  "requireAllSections": true,
  "outputs": [
    {
      "file": "overview.md",
      "type": "project",
      "title": "<Name> — overview",
      "description": "Repo, stack, scope, IDs",
      "sections": [11, 18, 27]
    },
    {
      "file": "rules.md",
      "type": "rule",
      "title": "<Name> — rules",
      "description": "Standing rules for every <Name> task",
      "sections": [204]
    }
  ]
}
```

`sections` lists section start lines from the map. `ranges` (`[[start, end]]`, inclusive) moves arbitrary line blocks, for a file with long bullets and no `##` sections. Then run:

```bash
pnpm exec tsx .claude/skills/fix-agent-memory/scripts/memory-tools.ts split <spec.json>
```

The split checks the source hasn't changed since the audit, that every section is assigned exactly once, and that every moved line is in its output. Only then does it write, and it never overwrites an existing file. It doesn't touch the source. If it reports an error, fix the spec and run it again.

When the split succeeds:

1. **Write `<name>/index.md` by hand,** under about 100 lines. Include a one-line description, the rules that apply to every task as one line each with a link to `rules.md`, an "Active now" list (each item dated, with "verify before reporting"), and a map table with one row per file. Mark the files over 20KB as **Large** with "search with `rg`, don't read whole".
2. **Find links to the old path,** for example with `rg -n "<name>.md" groups/<folder> --glob '!conversations/**'`. Replace the old file with a short redirect, `type: redirect`, linking to `<name>/index.md`, so stale links still work.

## 5. Shrink an oversized index file

An index such as `projects.md` usually has a few entries that turned into long status logs. Move those lines verbatim into a log file in the project's folder with a `ranges` spec. Give the output `"type": "log"` and a description that says "Large: search with rg, do not read whole". Then rewrite the index by hand: one short entry per project (status, last updated, details link, history link, next step) and one line per recent task. Keep any guidance it had on how to use the file, and add "never paste status history here".

## 6. Carry durable rules forward

Rules get buried in history. Search the moved files for standing rules ("never", "always", "rule", "standing") and copy the ones that apply to every task into the project's `rules.md`, citing where each came from. Copy, don't move: history keeps its context.

Check the agent's preferences against its standing instructions (`groups/<folder>/instructions.prepend.md`). When they conflict, for example on which model to use, ask the user which is right. Update the losing file, and mark any old copy in a log file as superseded with the date.

## 7. Add the size rule

If the audit says the size rule is missing, add this section to `memory/system/definition.md`, just before the paragraph that starts "Write to the smallest useful file":

```markdown
## Size limits

Everything you read stays in your context window, and reading a file in
chunks costs the same as reading it whole. Oversized memory files can fill
the context to the limit and cause repeated compaction failures, so:

- Keep every index file (`index.md`, `projects.md`, any folder `index.md`)
  under about 100 lines and 10KB. One or two lines per entry, each pointing to
  a detail file.
- Keep a concept file under about 200 lines and 20KB. When one grows past
  that, split it into a folder with its own short `index.md`.
- History (PR rounds, fix logs, verification details) goes in a log file,
  marked **large** in its index. Find things in it with
  `rg -n "<issue or PR number>" memory/`, and read only the matching lines.
- Check size with `wc -c` before reading a file you haven't opened recently.
  If it's over 20KB, search it or hand it to a sub-agent rather than reading
  it into your own context.
```

Then add a line for each new folder to the Map in `memory/index.md`.

## 8. Verify

Run the audit again. Index files and rules files should be well under their limits. Large feature-history files may still show as OVER. If they're mostly finished work, mark them `type: log` so the agent searches them instead of reading them. If they're mixed, list them for the user as a follow-up. Check that `memory/index.md`, the new folder index and the redirect stubs all link to files that exist.

## 9. Get the agent onto a fresh context

Memory changes take effect on the next file read, but a context that's already full stays full. In the thread that was failing, the user should send `/clear-review` (or `/clear`) so the agent starts fresh. Containers don't need a restart for memory changes. Restart only when the user asks, or when runner code changed too, with `ncl groups restart --id <agent-group-id>`.

## 10. Report

Tell the user:

- the backup path
- each file's size before and after
- where each part went
- the rules you carried forward
- any conflict you resolved
- anything still over the limit

Memory files live under `groups/`, which is git-ignored, so there's nothing to commit.
