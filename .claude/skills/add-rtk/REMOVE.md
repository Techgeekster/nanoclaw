# Remove rtk

Idempotent — safe to run even if some steps were never applied. Run Steps 1–2 once per agent group that had rtk wired (`ncl groups list`).

## 1. Remove the mount from the container config

The host-only `remove-mount` verb is a no-op if the mount isn't present:

```bash
ncl groups config remove-mount --id <group-id> \
  --host ~/.local/share/nanoclaw-tools/rtk \
  --container rtk
```

## 2. Remove the hook and PATH from settings.json

Deletes the rtk Bash hook entry and the `PATH` override, leaving other `PreToolUse` entries intact:

```bash
SETTINGS="data/v2-sessions/<group-id>/.claude-shared/settings.json"

jq '.hooks.PreToolUse = ((.hooks.PreToolUse // [])
      | map(select((.hooks // []) | any(.command | test("rtk hook claude")) | not)))
    | if (.env.PATH // "" | startswith("/workspace/extra/rtk:")) then del(.env.PATH) else . end' \
  "$SETTINGS" > "$SETTINGS.tmp" && cat "$SETTINGS.tmp" > "$SETTINGS" && rm "$SETTINGS.tmp"
```

## 3. Let it take effect

New containers spawn without rtk. To apply it right away, ask the operator before `ncl groups restart --id <group-id>`: a restart kills that group's running sessions.

## 4. Remove the binary and allowlist entry (optional)

Once no group mounts rtk anymore:

```bash
A=~/.config/nanoclaw/mount-allowlist.json
jq '.allowedRoots |= map(select(.path != "~/.local/share/nanoclaw-tools/rtk"))' "$A" > "$A.tmp" && mv "$A.tmp" "$A"
rm -rf ~/.local/share/nanoclaw-tools/rtk
```
