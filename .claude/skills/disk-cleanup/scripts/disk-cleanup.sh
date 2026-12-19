#!/usr/bin/env bash
# Weekly disk cleanup for this NanoClaw install (fork-only; see FORK-README §7).
#
#   disk-cleanup.sh [--dry-run] [--notify]
#
# Removes only what is safe to lose:
#   - NanoClaw update snapshots (../.nanoclaw-updates): every finished one except
#     the newest, and the newest too once it is older than SNAPSHOT_KEEP_DAYS.
#   - Ruby's worker clones (groups/dm-with-tia/clones): only when untouched for
#     CLONE_IDLE_DAYS, with no uncommitted changes, no stash, and no commits
#     that exist only in that clone. Anything it cannot verify is skipped.
#   - Docker build cache older than a week, and dangling images.
#   - Old unused Docker images: no container (running or stopped) uses them,
#     created more than IMAGE_KEEP_DAYS ago (default 7). Never the agent images
#     (nanoclaw-agent-v2-*) or the test-env Supabase images (re-pulled anyway).
# Then trims the Linux disk so a later compaction can return the space to C:.
# It never compacts (that needs `wsl --shutdown`); it warns when one is due.
#
# --dry-run  report what would be removed, change nothing
# --notify   have Ruby post the report in Tia's DM (one-shot light-model task)

set -uo pipefail

DRY_RUN=0
NOTIFY=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --notify) NOTIFY=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

ROOT=$(cd "$(dirname "$0")/../../../.." && pwd)
GROUP_DIR="$ROOT/groups/dm-with-tia"
CLONES="$GROUP_DIR/clones"
UPDATES="$(dirname "$ROOT")/.nanoclaw-updates"
REPORT_DIR="$GROUP_DIR/disk-cleanup"
REPORT="$REPORT_DIR/last-report.md"
LOG="$ROOT/logs/disk-cleanup.log"
RUBY_GROUP_ID="ag-1788211813242-nmfcqh"
NCL="$HOME/.local/bin/ncl"
WSL_EXE="/mnt/c/Windows/System32/wsl.exe"
DISTRO="${WSL_DISTRO_NAME:-Ubuntu}"

SNAPSHOT_KEEP_DAYS=${SNAPSHOT_KEEP_DAYS:-14}
CLONE_IDLE_DAYS=${CLONE_IDLE_DAYS:-3}
COMPACT_WARN_GB=50   # Linux disk file this much bigger than what's used inside
LOW_FREE_WARN_GB=30  # C: free space warning

freed_mb=0
removed=()
skipped=()
warnings=()

mb_of() { du -sm "$1" 2>/dev/null | cut -f1; }
remove_path() { # path label
  local size; size=$(mb_of "$1"); size=${size:-0}
  if [ "$DRY_RUN" = 0 ]; then rm -rf -- "$1" || { skipped+=("$2: delete failed"); return; }; fi
  freed_mb=$((freed_mb + size))
  removed+=("$2 ($((size / 1024)) GB)")
}
age_days() { echo $(( ($(date +%s) - $(stat -c %Y "$1")) / 86400 )); }

# ---- 1. Update snapshots --------------------------------------------------
if [ -d "$UPDATES" ]; then
  for slugdir in "$UPDATES"/*/; do
    [ -d "$slugdir" ] || continue
    mapfile -t snaps < <(find "$slugdir" -mindepth 1 -maxdepth 1 -type d | sort)
    [ ${#snaps[@]} -gt 0 ] || continue
    newest="${snaps[-1]}"
    for s in "${snaps[@]}"; do
      name=$(basename "$s")
      phase=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("phase",""))' "$s/state.json" 2>/dev/null)
      if [ "$phase" != "complete" ]; then
        skipped+=("update snapshot $name: phase '${phase:-unknown}', update not finished")
        continue
      fi
      if [ "$s" = "$newest" ] && [ "$(age_days "$s")" -lt "$SNAPSHOT_KEEP_DAYS" ]; then
        continue # newest finished update stays as the rollback point for 14 days
      fi
      remove_path "$s" "update snapshot $name"
    done
  done
fi

# ---- 2. Worker clones -----------------------------------------------------
# Worker clones are git worktrees of groups/dm-with-tia/repos/* (their .git file
# points at the container path /workspace/agent/...) or full clones.
clone_git() { # clone-dir group-dir -> prints GIT_DIR to use, empty if unknown
  local d="$1"
  if [ -d "$d/.git" ]; then echo "$d/.git"; return; fi
  if [ -f "$d/.git" ]; then
    local gd; gd=$(sed -n 's/^gitdir: //p' "$d/.git")
    gd="${gd/#\/workspace\/agent/$2}"
    [ -d "$gd" ] && echo "$gd"
  fi
}

IDLE_CUTOFF=$(date -d "-$CLONE_IDLE_DAYS days" -Is)
# Every agent group's clones/ (fork, 2026-12-19: Pawsie's were never swept).
for gdir in "$ROOT"/groups/*/; do
  gdir="${gdir%/}"; CLONES="$gdir/clones"
  [ -d "$CLONES" ] || continue
  for d in "$CLONES"/*/; do
    d="${d%/}"; name=$(basename "$d")
    recent=$(/usr/bin/find "$d" -mindepth 1 \( -name node_modules -o -name .git \) -prune -o -newermt "$IDLE_CUTOFF" -print -quit 2>/dev/null) \
      || { skipped+=("clone $name: could not check recent activity"); continue; }
    [ -n "$recent" ] && continue # in use or recently used

    gd=$(clone_git "$d" "$gdir")
    if [ -z "$gd" ]; then skipped+=("clone $name: not a readable git checkout"); continue; fi
    g() { GIT_DIR="$gd" GIT_WORK_TREE="$d" git -c safe.directory='*' "$@"; }

    if ! dirty=$(g status --porcelain 2>/dev/null); then
      skipped+=("clone $name: git status failed"); continue
    fi
    if [ -n "$dirty" ]; then skipped+=("clone $name: uncommitted changes"); continue; fi
    # Worktrees share one stash list with their repo, so only a stash made on
    # this clone's own branch (or, when detached, on its HEAD) counts.
    head=$(g rev-parse HEAD 2>/dev/null); branch=$(g symbolic-ref -q --short HEAD 2>/dev/null)
    own_stash=0
    while IFS=$'\t' read -r sref subj; do
      [ -n "$sref" ] || continue
      base=$(g rev-parse "$sref^1" 2>/dev/null)
      if [ -n "$branch" ]; then
        case "$subj" in "WIP on $branch:"*|"On $branch:"*) own_stash=1 ;; esac
      elif [ "$base" = "$head" ]; then own_stash=1; fi
      [ "$own_stash" = 1 ] && break
    done < <(g stash list --format='%gd%x09%gs' 2>/dev/null)
    if [ "$own_stash" = 1 ]; then skipped+=("clone $name: has a stash on its branch"); continue; fi

    if [ -f "$d/.git" ]; then
      # Worktree: branch commits live in the shared repo. Only a detached HEAD
      # can hold commits no branch or remote has.
      only_here=$(g rev-list --count HEAD --not --branches --remotes 2>/dev/null || echo err)
    else
      only_here=$(g rev-list --count HEAD --not --remotes 2>/dev/null || echo err)
    fi
    if [ "$only_here" != "0" ]; then
      skipped+=("clone $name: commits not pushed anywhere (${only_here})"); continue
    fi

    remove_path "$d" "worker clone $(basename "$gdir")/$name"
    # Drop the worktree's admin entry too (what `git worktree prune` would do).
    case "$gd" in */.git/worktrees/*) [ "$DRY_RUN" = 0 ] && rm -rf -- "$gd" ;; esac
  done
done

# ---- 3. Docker --------------------------------------------------------------
docker_note=""
if timeout 30 docker info >/dev/null 2>&1; then
  if [ "$DRY_RUN" = 0 ]; then
    b=$(timeout 600 docker builder prune -f --filter until=168h 2>&1 | grep -i 'total' | tail -1)
    i=$(timeout 300 docker image prune -f 2>&1 | grep -i 'total' | tail -1)
    docker_note="build cache: ${b:-nothing}; dangling images: ${i:-nothing}"
  else
    docker_note="would prune build cache older than 7 days and dangling images"
  fi
  # Old unused images (fork, 2026-12-19: Tia asked that old images be pruned).
  IMAGE_KEEP_DAYS=${IMAGE_KEEP_DAYS:-7}
  # The image ID each container (running or stopped) was created from; a tag can go stale.
  in_use=$(docker ps -aq 2>/dev/null | xargs -r docker inspect -f '{{.Image}}' 2>/dev/null | sort -u)
  img_cutoff=$(( $(date +%s) - IMAGE_KEEP_DAYS * 86400 ))
  old_images=()
  while IFS=$'\t' read -r id repo tag; do
    case "$repo" in nanoclaw-agent-v2-*|public.ecr.aws/supabase/*) continue ;; esac
    full=$(docker image inspect -f '{{.Id}} {{.Created}} {{.Size}}' "$id" 2>/dev/null) || continue
    set -- $full
    grep -qx "$1" <<<"$in_use" && continue
    created=$(date -d "$2" +%s 2>/dev/null) || continue
    [ "$created" -gt "$img_cutoff" ] && continue
    mb=$(( $3 / 1048576 ))
    label="image ${repo}:${tag} (${mb} MB)"
    if [ "$DRY_RUN" = 0 ]; then
      docker image rm "$id" >/dev/null 2>&1 || docker image rm "${repo}:${tag}" >/dev/null 2>&1 || { skipped+=("$label: remove failed"); continue; }
    fi
    removed+=("$label"); old_images+=("$label")
  done < <(docker image ls --format '{{.ID}}\t{{.Repository}}\t{{.Tag}}' | sort -u)
else
  warnings+=("Docker did not answer, so its cache was not pruned. Check Docker Desktop.")
fi

# ---- 4. Trim + space check ------------------------------------------------
if [ "$DRY_RUN" = 0 ] && [ -x "$WSL_EXE" ]; then
  (cd /mnt/c && timeout 600 "$WSL_EXE" -d "$DISTRO" -u root fstrim / >/dev/null 2>&1) \
    || warnings+=("fstrim failed; compaction will reclaim less.")
fi

c_free_gb=$(df -BG --output=avail /mnt/c 2>/dev/null | tail -1 | tr -dc 0-9)
used_gb=$(df -BG --output=used / | tail -1 | tr -dc 0-9)
vhdx=$(ls -S /mnt/c/Users/*/AppData/Local/wsl/*/ext4.vhdx 2>/dev/null | head -1)
vhdx_gb=0
[ -n "$vhdx" ] && vhdx_gb=$(( $(stat -c %s "$vhdx") / 1073741824 ))
if [ "$vhdx_gb" -gt 0 ] && [ $((vhdx_gb - used_gb)) -ge "$COMPACT_WARN_GB" ]; then
  warnings+=("Compaction due: the Linux disk file is ${vhdx_gb} GB but only ${used_gb} GB is used. Quit Docker Desktop, then in an Administrator PowerShell run \`wsl --shutdown\` and \`diskpart /s C:\\Users\\TiaAI\\compact-disks.txt\`.")
fi
if [ -n "$c_free_gb" ] && [ "$c_free_gb" -lt "$LOW_FREE_WARN_GB" ]; then
  warnings+=("C: has only ${c_free_gb} GB free.")
fi

# ---- Report -----------------------------------------------------------------
mkdir -p "$REPORT_DIR" "$(dirname "$LOG")"
mode=$([ "$DRY_RUN" = 1 ] && echo " (dry run, nothing deleted)" || echo "")
{
  echo "**Weekly disk cleanup**${mode}: $([ "$DRY_RUN" = 1 ] && echo "would free" || echo "freed") $((freed_mb / 1024)) GB inside Linux. C: has ${c_free_gb:-?} GB free."
  if [ ${#removed[@]} -gt 0 ]; then
    echo; [ "$DRY_RUN" = 1 ] && echo "Would remove:" || echo "Removed:"; printf -- '- %s\n' "${removed[@]}"
  fi
  [ -n "$docker_note" ] && { echo; echo "Docker: $docker_note"; }
  if [ ${#skipped[@]} -gt 0 ]; then
    echo; echo "Kept (could not confirm safe):"; printf -- '- %s\n' "${skipped[@]}"
  fi
  if [ ${#warnings[@]} -gt 0 ]; then
    echo; printf -- '⚠️ %s\n' "${warnings[@]}"
  fi
} > "$REPORT.tmp"
mv "$REPORT.tmp" "$REPORT"
{ echo "=== $(date -Is)"; cat "$REPORT"; } >> "$LOG"
cat "$REPORT"

if [ "$NOTIFY" = 1 ]; then
  "$NCL" tasks create --group "$RUBY_GROUP_ID" --name "disk cleanup report" \
    --process-after "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --model light \
    --prompt "Post the disk cleanup report in /workspace/agent/disk-cleanup/last-report.md to Tia, word for word, with no commentary. Do nothing else." \
    >/dev/null 2>&1 || echo "WARNING: could not create the report task" >&2
fi
