---
name: add-rtk
description: Install rtk token-compression proxy into agent containers. Routes Bash tool calls through rtk for 60–90% token savings on dev commands (git, cargo, pytest, docker, kubectl, etc.).
---

# Add rtk

Install [rtk](https://github.com/rtk-ai/rtk) — a CLI proxy delivering 60–90% token savings on common dev commands (git, cargo, pytest, docker, kubectl, etc.) — and wire it transparently into agent containers via the Claude Code `PreToolUse` hook.

## What this sets up

- The `rtk-oss` binary (Apache-2.0: hook + filters only) at `~/.local/share/nanoclaw-tools/rtk/rtk` on the host, in a folder of its own
- That folder in the mount allowlist, read-only, and mounted at `/workspace/extra/rtk` in the target agent group's containers (additional mounts always land under `/workspace/extra/`; an absolute container path such as `/usr/local/bin/rtk` is rejected)
- In the agent group's `settings.json`: `/workspace/extra/rtk` first on `PATH` (the hook rewrites `git status` to `rtk git status`, so `rtk` must resolve by name) and a guarded `PreToolUse` hook on Bash — no CLAUDE.md instructions needed

Nothing here restarts a container. Running containers keep working unchanged; each picks rtk up on its next spawn.

## Integration tests

This skill has **no in-tree integration test** by design. Its only functional reach-ins are runtime operator actions — the host-only `ncl groups config add-mount` (Step 3) and the `settings.json` writes (Step 4) — neither of which leaves a line in the source tree whose deletion a test could catch. There are no package dependencies or Dockerfile edits to guard either. Conformance is idempotent apply + `REMOVE.md`; the mount and hook are verified at runtime (see Verify).

## Step 1 — Install rtk on the host

Download a pinned release, not the `master` install script, and check its checksum. Pick a version at least 3 days old (the same rule `pnpm-workspace.yaml` applies to npm packages). Use the static musl `rtk-oss` build: it runs in any container image.

```bash
VER=v1.2.1
D=$(mktemp -d); cd "$D"
B=https://github.com/rtk-ai/rtk/releases/download/$VER
curl -fsSLO $B/rtk-oss-x86_64-unknown-linux-musl.tar.gz   # aarch64-unknown-linux-musl on ARM
curl -fsSLO $B/checksums.txt
grep rtk-oss-x86_64-unknown-linux-musl.tar.gz checksums.txt | sha256sum -c -
tar -xzf rtk-oss-x86_64-unknown-linux-musl.tar.gz
mkdir -p ~/.local/share/nanoclaw-tools/rtk
install -m 0755 rtk ~/.local/share/nanoclaw-tools/rtk/rtk
~/.local/share/nanoclaw-tools/rtk/rtk --version
```

## Step 2 — Allow the folder and identify the target groups

Add only the rtk folder to `~/.config/nanoclaw/mount-allowlist.json`, read-only. This is a filesystem-access boundary: confirm with the operator first. Idempotent:

```bash
A=~/.config/nanoclaw/mount-allowlist.json
jq '.allowedRoots += [{"path":"~/.local/share/nanoclaw-tools/rtk","allowReadWrite":false,"description":"rtk binary (read-only)"}]
    | .allowedRoots |= unique_by(.path)' "$A" > "$A.tmp" && mv "$A.tmp" "$A"
```

Then list the groups and note each target ID (e.g. `ag-1776342942165-ptgddd`). Repeat Steps 3–4 for each.

```bash
ncl groups list
```

## Step 3 — Mount rtk into the container config

The host-only `add-mount` verb is idempotent. The container path is relative and lands at `/workspace/extra/rtk`:

```bash
ncl groups config add-mount --id <group-id> \
  --host ~/.local/share/nanoclaw-tools/rtk \
  --container rtk \
  --ro
```

This verb is operator-only and runs host-side; it is rejected from inside a container.

## Step 4 — PATH and the PreToolUse hook in settings.json

Each agent group has a `settings.json` at `data/v2-sessions/<group-id>/.claude-shared/settings.json`, mounted at `/home/node/.claude/settings.json` in the container. The host's settings reconcile preserves both keys written here.

The hook is guarded: when the binary is missing (a container spawned before the mount, or a running one that reloads settings) it exits 0 with no output, so Bash commands run unchanged. `PATH` matches the agent image's default with `/workspace/extra/rtk` prepended; check it with `docker exec <container> sh -c 'echo $PATH'` if the image changes. Drops any earlier rtk hook first, so it is safe to re-run:

```bash
SETTINGS="data/v2-sessions/<group-id>/.claude-shared/settings.json"
HOOK='test -x /workspace/extra/rtk/rtk && exec /workspace/extra/rtk/rtk hook claude; exit 0'

jq --arg h "$HOOK" '.env.PATH = "/workspace/extra/rtk:/pnpm:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    | .hooks.PreToolUse = ((.hooks.PreToolUse // [])
        | map(select((.hooks // []) | any(.command | test("rtk hook claude")) | not)))
      + [{"matcher":"Bash","hooks":[{"type":"command","command":$h}]}]' \
  "$SETTINGS" > "$SETTINGS.tmp" && cat "$SETTINGS.tmp" > "$SETTINGS" && rm "$SETTINGS.tmp"
```

## Step 5 — Let it take effect

New containers pick rtk up at spawn. To apply it right away, ask the operator before running `ncl groups restart --id <group-id>`: a restart kills that group's running sessions mid-work.

## Verify

Once a container has spawned with the mount:

```bash
C="$(docker ps --filter "name=sess-" --format '{{.Names}}' | head -1)"   # pick one of the group's sessions
docker exec "$C" rtk --version
echo '{"tool_name":"Bash","tool_input":{"command":"git status"}}' | docker exec -i "$C" rtk hook claude
# expect: "updatedInput":{"command":"rtk git status"}
docker exec "$C" rtk gain
```

## Troubleshooting

### `rtk: command not found` inside the container

The container spawned before the mount, the allowlist doesn't cover the folder (host log: "not under any allowed root"), or `PATH` is missing from `settings.json`:

```bash
ncl groups config get --id <group-id>      # look for the rtk mount
jq '.env.PATH' data/v2-sessions/<group-id>/.claude-shared/settings.json
```

### Hook not firing

```bash
jq '.hooks.PreToolUse' data/v2-sessions/<group-id>/.claude-shared/settings.json
```

If missing, re-run Step 4.
