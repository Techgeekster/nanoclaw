#!/bin/sh
# fork: rtk on every provider (FORK-README, rtk section).
#
# Installed as /usr/local/bin/rtk. The rtk hook rewrites `git status` into
# `rtk git status`, so `rtk` must resolve by name in whatever shell runs the
# command. Claude gets /workspace/extra/rtk on PATH from settings.json; the
# Cursor and Codex shells only search the image PATH, so without this wrapper
# every rewritten command failed with "rtk: command not found".
#
# The binary itself stays a per-group read-only mount. Savings go to the
# provider's persistent state dir when RTK_DB_PATH isn't already set (Claude
# sets it in settings.json); only the mounted dirs exist in the container.
RTK_BIN=/workspace/extra/rtk/rtk
if [ ! -x "$RTK_BIN" ]; then
  echo "rtk: not mounted in this container ($RTK_BIN)" >&2
  exit 127
fi
if [ -z "$RTK_DB_PATH" ]; then
  for d in "$HOME/.claude" "$HOME/.cursor" "$HOME/.codex"; do
    if [ -d "$d" ] && [ -w "$d" ]; then
      RTK_DB_PATH="$d/rtk/history.db"
      export RTK_DB_PATH
      break
    fi
  done
fi
: "${RTK_SUPPRESS_HOOK_WARNING:=1}"
export RTK_SUPPRESS_HOOK_WARNING
exec "$RTK_BIN" "$@"
