#!/usr/bin/env bash
# Delete `screenshots/*` branches whose PR was merged or closed more than RETENTION_DAYS ago
# (default 30), or that have no PR and no commit for RETENTION_DAYS. Open PRs keep theirs.
#
#   bash /app/skills/pr-screenshots/cleanup.sh --repo OWNER/REPO [--days 30] [--dry-run]
set -euo pipefail
REPO="" DAYS=30 DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --days) DAYS="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
done
[ -n "$REPO" ] || { echo "usage: cleanup.sh --repo OWNER/REPO [--days N] [--dry-run]" >&2; exit 2; }
cutoff=$(date -u -d "-$DAYS days" +%s)

# Map head-branch slug → newest PR state and closed time, so a slug matches the upload's naming.
prs=$(gh pr list --repo "$REPO" --state all --limit 1000 --json headRefName,state,closedAt,number \
  --jq '.[]|"\(.headRefName)\t\(.state)\t\(.closedAt // "")\t\(.number)"')

kept=0 deleted=0
for ref in $(gh api "repos/$REPO/git/matching-refs/heads/screenshots/" --paginate --jq '.[].ref' | sed 's#^refs/heads/##'); do
  slug=${ref#screenshots/}
  match=$(printf '%s\n' "$prs" | while IFS=$'\t' read -r head state closed num; do
    s=$(printf '%s' "$head" | tr '/' '-' | tr -cd 'A-Za-z0-9._-')
    if [ "$s" = "$slug" ]; then printf '%s\t%s\t%s\n' "$state" "$closed" "$num"; fi
  done | sort -t$'\t' -k3,3n | tail -1 || true)
  reason=""
  if [ -n "$match" ]; then
    IFS=$'\t' read -r state closed num <<<"$match"
    if [ "$state" != "OPEN" ] && [ -n "$closed" ] && [ "$(date -u -d "$closed" +%s)" -lt "$cutoff" ]; then
      reason="PR #$num $state on ${closed%%T*}"
    fi
  else
    last=$(gh api "repos/$REPO/commits/heads/$ref" --jq .commit.committer.date)
    if [ "$(date -u -d "$last" +%s)" -lt "$cutoff" ]; then reason="no PR; last upload ${last%%T*}"; fi
  fi
  if [ -n "$reason" ]; then
    if [ $DRY = 1 ]; then echo "would delete $ref ($reason)"; else
      gh api -X DELETE "repos/$REPO/git/refs/heads/$ref" && echo "deleted $ref ($reason)"; fi
    deleted=$((deleted+1))
  else kept=$((kept+1)); fi
done
echo "screenshots branches: $deleted expired, $kept kept (retention $DAYS days)"
