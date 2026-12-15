#!/usr/bin/env bash
# pr-verify: independently verify a pull request, then optionally post a status,
# squash-merge it, close its issues and close the worker session.
# Prints a short summary; full check output goes to log files.
#
# Usage: pr-verify.sh --repo OWNER/NAME --pr N --clone DIR
#                     [--merge] [--issues "N N"] [--session ID] [--note TEXT]
#                     [--delete-branch]
# Rules and commands come from .pr-verify.json on the base branch (never from
# the PR head, so a PR cannot change what verifies it).
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../../../.." && pwd)  # NanoClaw checkout, for ncl

REPO= PR= CLONE= MERGE=0 ISSUES= SESSION= NOTE= DELBR=0
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO=$2; shift 2 ;;
    --pr) PR=$2; shift 2 ;;
    --clone) CLONE=$2; shift 2 ;;
    --merge) MERGE=1; shift ;;
    --issues) ISSUES=$2; shift 2 ;;
    --session) SESSION=$2; shift 2 ;;
    --note) NOTE=$2; shift 2 ;;
    --delete-branch) DELBR=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$REPO" ] && [ -n "$PR" ] && [ -d "$CLONE/.git" ] || { echo "need --repo, --pr and --clone <existing clone>" >&2; exit 2; }

LOGDIR=$(mktemp -d "${TMPDIR:-/tmp}/pr-verify-$PR-XXXX")
FAIL=() PASS=()
pass() { PASS+=("$1"); }
fail() { FAIL+=("$1"); }

pr_json=$(gh pr view "$PR" --repo "$REPO" --json headRefOid,headRefName,baseRefName,body,isDraft,state,statusCheckRollup) || { echo "cannot read PR #$PR" >&2; exit 2; }
SHA=$(jq -r .headRefOid <<<"$pr_json"); BASE=$(jq -r .baseRefName <<<"$pr_json"); HEAD=$(jq -r .headRefName <<<"$pr_json")
[ "$(jq -r .state <<<"$pr_json")" = OPEN ] || { echo "PR #$PR is not open" >&2; exit 2; }
[ "$(jq -r .isDraft <<<"$pr_json")" = false ] || fail "draft"

cd "$CLONE" || exit 2
git fetch -q origin "$BASE" "+refs/pull/$PR/head:refs/remotes/origin/pr-$PR" || { echo "fetch failed" >&2; exit 2; }
[ "$(git rev-parse "origin/pr-$PR")" = "$SHA" ] || { echo "fetched head does not match $SHA; retry" >&2; exit 2; }
git checkout -q --detach "$SHA" || exit 2

CFG=$(git show "origin/$BASE:.pr-verify.json" 2>/dev/null) || { echo "no .pr-verify.json on origin/$BASE" >&2; exit 2; }
CTX=$(jq -r '.statusContext // "pr-verify"' <<<"$CFG")

# 1. Merges cleanly into the base.
if git merge-tree --write-tree "$SHA" "origin/$BASE" >"$LOGDIR/merge-tree.log" 2>&1; then pass "merges into $BASE"; else fail "conflicts with $BASE (see $LOGDIR/merge-tree.log)"; fi

# 2. Required CI checks green on this head.
while read -r name; do
  [ -z "$name" ] && continue
  st=$(jq -r --arg n "$name" '[.statusCheckRollup[] | select((.name // .context) == $n) | (.conclusion // .state)] | last // "MISSING"' <<<"$pr_json")
  [ "$st" = SUCCESS ] && pass "CI $name" || fail "CI $name: $st"
done < <(jq -r '.requiredChecks[]?' <<<"$CFG")

# 3. No unresolved review threads.
open=$(gh api graphql -f query="{repository(owner:\"${REPO%/*}\",name:\"${REPO#*/}\"){pullRequest(number:$PR){reviewThreads(first:100){nodes{isResolved}}}}}" \
  --jq '[.data.repository.pullRequest.reviewThreads.nodes[] | select(.isResolved | not)] | length' 2>/dev/null || echo "?")
[ "$open" = 0 ] && pass "no open review threads" || fail "open review threads: $open"

# 4. Files the PR must not add.
while read -r glob; do
  [ -z "$glob" ] && continue
  added=$(git diff --diff-filter=A --name-only "origin/$BASE...$SHA" -- ":(glob)$glob")
  [ -z "$added" ] && pass "adds no $glob" || fail "adds forbidden files: $(tr '\n' ' ' <<<"$added")"
done < <(jq -r '.forbidNewFiles[]?' <<<"$CFG")

# 4b. Building blocks with a single home: the PR may not add a matching line outside it.
# Never scanned: the files that define the rules (they must spell the patterns out) and test
# files (fixtures and rule tests quote them), plus any globs in `singleHomeIgnore`.
GLOB2RE='def glob2re: gsub("\\."; "\\.") | gsub("\\*\\*/"; "\u0001") | gsub("\\*\\*"; "\u0002")
    | gsub("\\*"; "[^/]*") | gsub("\u0001"; "(.*/)?") | gsub("\u0002"; ".*");'
IGNORE_RE=$(jq -r "$GLOB2RE"' ([".pr-verify.json", ".consolidation-audit.json", "**/*.spec.*", "**/*.test.*"]
  + (.singleHomeIgnore // [])) | map(glob2re) | join("|")' <<<"$CFG")
while IFS=$'\x1f' read -r name pattern allowed; do
  [ -z "$name" ] && continue
  hits=$(git diff -U0 "origin/$BASE...$SHA" | awk '
    /^\+\+\+ b\// { file = substr($0, 7); next }
    /^\+/ && !/^\+\+\+/ { print file "\t" substr($0, 2) }' | grep -P -- "\t.*($pattern)" | grep -vP -- "^($allowed)\t" | grep -vP -- "^($IGNORE_RE)\t" | cut -f1 | sort -u | tr '\n' ' ')
  [ -z "$hits" ] && pass "single home: $name" || fail "adds another $name outside its home: $hits"
done < <(jq -r '
  # allowedPaths: an array of globs (** any depth, * one segment) or one regex string.
  def glob2re: gsub("\\."; "\\.") | gsub("\\*\\*/"; "\u0001") | gsub("\\*\\*"; "\u0002")
    | gsub("\\*"; "[^/]*") | gsub("\u0001"; "(.*/)?") | gsub("\u0002"; ".*");
  .singleHome[]? | [.name, .pattern,
    (.allowedPaths | if type == "array" then (if length == 0 then "(?!x)x" else map(glob2re) | join("|") end)
                     else (. // "(?!x)x") end)] | join("\u001f")' <<<"$CFG")

# 5. PR body patterns.
body=$(jq -r .body <<<"$pr_json")
while IFS=$'\x1f' read -r pat why; do
  [ -z "$pat" ] && continue
  if grep -qP -- "$pat" <<<"$body"; then fail "PR body: $why"; else pass "PR body: no $why"; fi
done < <(jq -r '.forbidBodyPatterns[]? | [.pattern, .why] | join("\u001f")' <<<"$CFG")

# 5b. Evidence the worker must leave for the verifier (skip with "verifierNotes": false in the config).
section() { awk -v h="$1" 'BEGIN{IGNORECASE=1} $0 ~ "^## +"h"[[:space:]]*$" {f=1; next} f && /^## / {f=0} f' <<<"$body"; }
NOTES=$(section "Verifier notes")
if [ "$(jq -r '.verifierNotes // true' <<<"$CFG")" = true ]; then
  [ -n "$(tr -d '[:space:]' <<<"$NOTES")" ] && pass "verifier notes present" || fail "PR body has no ## Verifier notes section"
  # Every new export must be accounted for (named in the PR body: Verifier notes or Reuse).
  missing=()
  while read -r sym; do
    [ -z "$sym" ] && continue
    grep -qF -- "$sym" <<<"$body" || missing+=("$sym")
  done < <(git diff -U0 "origin/$BASE...$SHA" -- . ':(exclude)**/*.spec.*' ':(exclude)**/*.test.*' ':(exclude)**/*.stories.*' \
    | grep -oP '^\+\s*export\s+(default\s+)?(declare\s+)?(abstract\s+)?(async\s+)?(const|let|function\*?|class|enum|interface|type)\s+\K[A-Za-z_$][\w$]*' | sort -u)
  [ ${#missing[@]} -eq 0 ] && pass "every new export named in the PR body" || fail "new exports not named in Verifier notes/Reuse: ${missing[*]}"
fi

# 5c. Visual evidence: before/after pairs from visual-pairs.sh are re-checked here.
VIS=$(section "Visual verification")
PAIRS=$(awk '/<!-- visual-pairs/{f=1; next} f && /-->/{f=0} f' <<<"$body")
if [ -n "$PAIRS" ]; then
  # A PR may carry several blocks (one per visual-pairs.sh run); merge them, each pair keeping its block's ref.
  if ! PAIRS=$(jq -se 'if all(.[]; .pairs | type == "array") then {pairs: [.[] as $b | $b.pairs[] | . + {ref: $b.ref}], befores: [.[].beforeSha] | unique, afters: [.[].afterSha] | unique} else error("no pairs") end' <<<"$PAIRS" 2>/dev/null); then
    fail "visual-pairs block is not valid JSON"
  else
    shas_ok=true
    while read -r bsha; do git merge-base --is-ancestor "$bsha" "origin/$BASE" 2>/dev/null || shas_ok=false; done < <(jq -r '.befores[]' <<<"$PAIRS")
    while read -r asha; do ! git merge-base --is-ancestor "$asha" "origin/$BASE" 2>/dev/null || shas_ok=false; done < <(jq -r '.afters[]' <<<"$PAIRS")
    if $shas_ok; then
      pass "visual: before taken on $BASE, after on the branch"
    else
      fail "visual: before must come from origin/$BASE ($(jq -r '.befores | join(" ")' <<<"$PAIRS")) and after from the branch ($(jq -r '.afters | join(" ")' <<<"$PAIRS"))"
    fi
    bad=() n=0
    while IFS=$'\x1f' read -r name bpath apath changed ref; do
      n=$((n + 1))
      b=$(gh api "repos/$REPO/contents/$bpath?ref=$ref" -H "Accept: application/vnd.github.raw" 2>/dev/null | md5sum | cut -c1-32)
      a=$(gh api "repos/$REPO/contents/$apath?ref=$ref" -H "Accept: application/vnd.github.raw" 2>/dev/null | md5sum | cut -c1-32)
      empty=$(printf '' | md5sum | cut -c1-32)
      if [ "$a" = "$empty" ] || [ "$b" = "$empty" ]; then bad+=("$name: image missing")
      elif [ "$changed" = true ] && [ "$a" = "$b" ]; then bad+=("$name: claimed changed, identical")
      elif [ "$changed" != true ] && [ "$a" != "$b" ]; then bad+=("$name: claimed unchanged, differs")
      fi
    done < <(jq -r '.pairs[] | [.name, (.beforePath // .path // ("before-" + .name + ".png")), (.afterPath // ("after-" + .name + ".png")), (.changed | tostring), .ref] | join("\u001f")' <<<"$PAIRS")
    [ ${#bad[@]} -eq 0 ] && pass "visual: $n before/after pairs match their claims" || fail "visual pairs: ${bad[*]}"
  fi
elif grep -qiP '^\s*[-*]?\s*skipped:' <<<"$VIS"; then
  pass "visual: skipped ($(grep -iP -m1 '^\s*[-*]?\s*skipped:' <<<"$VIS" | sed -E 's/^[[:space:]*-]*[Ss]kipped:[[:space:]]*//' | cut -c1-120))"
elif grep -qiP '!\[|\.png|user-attachments' <<<"$VIS"; then
  fail "visual: screenshots without a visual-pairs block (use pr-screenshots/visual-pairs.sh)"
fi

# 6. Local checks, run against the PR head.
while IFS=$'\x1f' read -r name cmd; do
  [ -z "$name" ] && continue
  log="$LOGDIR/${name//[^A-Za-z0-9_-]/_}.log"
  BASE_REF="origin/$BASE" bash -c "$cmd" >"$log" 2>&1 && pass "$name" || fail "$name (log: $log)"
done < <(jq -r '(.setup // [] | map({name: "setup", run: .})) + (.checks // []) | .[] | [.name, .run] | join("\u001f")' <<<"$CFG")

# Summary.
echo "PR #$PR $HEAD @ ${SHA:0:7} -> $BASE"
for p in "${PASS[@]}"; do echo "  ok    $p"; done
for f in "${FAIL[@]}"; do echo "  FAIL  $f"; done
for f in "${FAIL[@]}"; do
  case "$f" in *"(log: "*) l=${f##*(log: }; l=${l%)}; echo "--- last 25 lines of $l"; tail -n 25 "$l" ;; esac
done

if [ -n "$NOTES" ]; then echo "--- verifier notes"; sed '/^[[:space:]]*$/d' <<<"$NOTES" | head -n 40; fi
if [ ${#FAIL[@]} -gt 0 ]; then echo "RESULT fail"; exit 1; fi
echo "RESULT pass"
[ "$MERGE" = 1 ] || exit 0

# Merge path: status, comment, squash-merge pinned to the verified head, issues, session.
desc="Verified ${SHA:0:7}: $(IFS=', '; echo "${#PASS[@]} checks passed")"
gh api -X POST "repos/$REPO/statuses/$SHA" -f state=success -f context="$CTX" -f description="$desc" --jq .state >/dev/null || { echo "status post failed"; exit 1; }
{ echo "**$CTX: pass** on \`${SHA:0:7}\`"; echo; for p in "${PASS[@]}"; do echo "- $p"; done; [ -n "$NOTE" ] && { echo; echo "$NOTE"; }; } >"$LOGDIR/comment.md"
gh pr comment "$PR" --repo "$REPO" --body-file "$LOGDIR/comment.md" >/dev/null
args=(--squash --match-head-commit "$SHA"); [ "$DELBR" = 1 ] && args+=(--delete-branch)
gh pr merge "$PR" --repo "$REPO" "${args[@]}" >/dev/null || { echo "merge failed (status and comment were posted)"; exit 1; }
echo "MERGED $(gh pr view "$PR" --repo "$REPO" --json mergeCommit --jq '.mergeCommit.oid[0:7]')"
for i in $ISSUES; do gh issue close "$i" --repo "$REPO" --comment "Fixed by #$PR." >/dev/null && echo "closed #$i"; done
[ -n "$SESSION" ] && { (cd "$ROOT" && ncl sessions close "$SESSION" >/dev/null 2>&1) && echo "closed session $SESSION" || echo "could not close session $SESSION"; }
exit 0
