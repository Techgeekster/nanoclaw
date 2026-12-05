#!/usr/bin/env bash
# Upload screenshots for a PR to the repo's `screenshots/<head-branch>` branch and print
# markdown image lines to paste into the PR body. Uses the GitHub API only (no local clone).
#
#   bash /app/skills/pr-screenshots/upload.sh --repo OWNER/REPO --branch <pr-head-branch> FILE...
#
# Files land at `<file name>` in the branch root (re-uploading the same name replaces it).
# Each screenshots branch is an orphan branch with its own vercel.json that disables deploys.
set -euo pipefail

REPO="" HEAD=""
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --branch) HEAD="$2"; shift 2 ;;
    --) shift; break ;;
    -*) echo "unknown flag $1" >&2; exit 2 ;;
    *) break ;;
  esac
done
[ -n "$REPO" ] && [ -n "$HEAD" ] && [ $# -gt 0 ] || { echo "usage: upload.sh --repo OWNER/REPO --branch HEAD_BRANCH FILE..." >&2; exit 2; }

SLUG=$(printf '%s' "$HEAD" | tr '/' '-' | tr -cd 'A-Za-z0-9._-')
REF="screenshots/$SLUG"
AUTHOR_NAME="${SCREENSHOTS_AUTHOR_NAME:-Ruby}"
AUTHOR_EMAIL="${SCREENSHOTS_AUTHOR_EMAIL:-tia.dillman+ruby@gmail.com}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

parent=$(gh api "repos/$REPO/git/ref/heads/$REF" --jq .object.sha 2>/dev/null) || parent=""
case "$parent" in [0-9a-f]*) ;; *) parent="" ;; esac
base_tree=""
[ -n "$parent" ] && base_tree=$(gh api "repos/$REPO/git/commits/$parent" --jq .tree.sha)

blob() { # $1 = local file → prints blob sha
  python3 - "$1" > "$TMP/blob.json" <<'PY'
import base64, json, sys
print(json.dumps({"content": base64.b64encode(open(sys.argv[1], "rb").read()).decode(), "encoding": "base64"}))
PY
  gh api -X POST "repos/$REPO/git/blobs" --input "$TMP/blob.json" --jq .sha
}

entries="[]"
add_entry() { entries=$(python3 -c 'import json,sys; e=json.loads(sys.argv[1]); e.append({"path":sys.argv[2],"mode":"100644","type":"blob","sha":sys.argv[3]}); print(json.dumps(e))' "$entries" "$1" "$2"); }

if [ -z "$parent" ]; then
  printf '{\n  "git": { "deploymentEnabled": false }\n}\n' > "$TMP/vercel.json"
  printf 'Screenshots for the PR from branch `%s`.\nDeleted automatically 30 days after that PR is merged or closed (pr-screenshots skill).\n' "$HEAD" > "$TMP/README.md"
  add_entry vercel.json "$(blob "$TMP/vercel.json")"
  add_entry README.md "$(blob "$TMP/README.md")"
fi

names=()
for f in "$@"; do
  [ -f "$f" ] || { echo "not a file: $f" >&2; exit 2; }
  size=$(stat -c %s "$f")
  [ "$size" -le 5242880 ] || { echo "too large (>5 MB): $f" >&2; exit 2; }
  name=$(basename "$f" | tr ' ' '-' | tr -cd 'A-Za-z0-9._-')
  add_entry "$name" "$(blob "$f")"
  names+=("$name")
done

python3 - "$entries" "$base_tree" > "$TMP/tree.json" <<'PY'
import json, sys
d = {"tree": json.loads(sys.argv[1])}
if sys.argv[2]: d["base_tree"] = sys.argv[2]
print(json.dumps(d))
PY
tree=$(gh api -X POST "repos/$REPO/git/trees" --input "$TMP/tree.json" --jq .sha)

python3 - "$tree" "$parent" "$HEAD" "${#names[@]}" "$AUTHOR_NAME" "$AUTHOR_EMAIL" > "$TMP/commit.json" <<'PY'
import json, sys
tree, parent, head, n, name, email = sys.argv[1:]
d = {"message": f"screenshots: {n} file(s) for {head}", "tree": tree,
     "parents": [parent] if parent else [], "author": {"name": name, "email": email}}
print(json.dumps(d))
PY
commit=$(gh api -X POST "repos/$REPO/git/commits" --input "$TMP/commit.json" --jq .sha)

if [ -n "$parent" ]; then
  gh api -X PATCH "repos/$REPO/git/refs/heads/$REF" -f sha="$commit" >/dev/null
else
  gh api -X POST "repos/$REPO/git/refs" -f ref="refs/heads/$REF" -f sha="$commit" >/dev/null
fi

for n in "${names[@]}"; do
  alt="${n%.*}"
  printf '![%s](https://github.com/%s/blob/%s/%s?raw=true)\n' "$alt" "$REPO" "$REF" "$n"
done
