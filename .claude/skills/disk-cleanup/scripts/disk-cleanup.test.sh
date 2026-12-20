#!/usr/bin/env bash
# Tests for disk-cleanup.sh's "is this clone safe to delete" logic.
#
#   bash .claude/skills/disk-cleanup/scripts/disk-cleanup.test.sh
#
# Builds a throwaway tree of fake worker clones under a temp dir and runs the
# real script with --dry-run, so nothing anywhere is deleted. Covers the cases
# that let 6.6 GB of finished clones survive until 2026-12-20, the two 2026-12-19
# fixes (every group's clones/, stashes counted only on the clone's own branch),
# and the cases that must still keep a clone.
set -uo pipefail

SCRIPT=$(cd "$(dirname "$0")" && pwd)/disk-cleanup.sh
[ -f "$SCRIPT" ] || { echo "disk-cleanup.sh not found next to this test" >&2; exit 2; }

FR=$(mktemp -d)
trap 'rm -rf "$FR"' EXIT
mkdir -p "$FR/.claude/skills/disk-cleanup/scripts" \
         "$FR/groups/dm-with-tia/clones" "$FR/groups/pawsavvy/clones" "$FR/logs"
cp "$SCRIPT" "$FR/.claude/skills/disk-cleanup/scripts/"
git init -q --bare "$FR/origin.git"

SKILLFILE=.claude/skills/ui-login-test/SKILL.md

mk() { # group name -> a clone with the skill file's old and new versions committed and pushed
  local d="$FR/groups/$1/clones/$2"
  git init -q "$d"; cd "$d" || exit 1
  mkdir -p "$(dirname "$SKILLFILE")"
  echo "old version of the skill" > "$SKILLFILE"
  git add -A; git -c user.email=t@e -c user.name=t commit -q -m base
  echo "newer version of the skill" > "$SKILLFILE"
  git add -A; git -c user.email=t@e -c user.name=t commit -q -m newer
  git remote add origin "$FR/origin.git"; git push -q origin HEAD:refs/heads/"$2"
  git branch -q --set-upstream-to=origin/"$2"
}

# 1. Only junk is dirty: a leftover copy of the skill file whose content is
#    already in history, plus screenshots. Kept pawsavvy-181 and -183 alive
#    from 2026-11-03.
mk dm-with-tia junk-only
echo "old version of the skill" > "$SKILLFILE"     # exactly the committed old blob
mkdir -p .pr-screenshots; touch .pr-screenshots/a.png

# 2. Genuine uncommitted work: must be kept.
mk dm-with-tia real-work
echo "real code" > feature.ts

# 3. A real edit to the skill file (content committed nowhere): must be kept.
#    Guards against the first draft of this change, which treated any change to
#    that path as junk and would have deleted a genuine edit with its clone.
mk dm-with-tia skill-edit
echo "a real new rule nobody has committed yet" > "$SKILLFILE"

# 4. A merge commit that adds no content of its own (the pawsavvy-site case).
mk dm-with-tia empty-merge
git -c user.email=t@e -c user.name=t commit -q --allow-empty -m "Merge origin/empty-merge"

# 5. A stash that belongs to a different branch. Worktrees share one stash list,
#    so this must not keep the clone (fix of 2026-12-19).
mk dm-with-tia foreign-stash
git checkout -q -b other-branch
echo "work on the other branch" > other.ts
git add -A; git -c user.email=t@e -c user.name=t stash -q
git checkout -q foreign-stash

# 6. A stash on the clone's own branch: must be kept.
mk dm-with-tia own-stash
echo "unfinished work" > wip.ts
git add -A; git -c user.email=t@e -c user.name=t stash -q

# 7. A clean finished clone in a second group: must be swept too (fix of
#    2026-12-19; Pawsie's 64 clones were never swept).
mk pawsavvy other-group-clone

cd "$FR" || exit 1
# Age everything past CLONE_IDLE_DAYS and CLONE_STALE_DAYS.
find "$FR/groups" -path '*/clones/*' -exec touch -d "-20 days" {} + 2>/dev/null
bash "$FR/.claude/skills/disk-cleanup/scripts/disk-cleanup.sh" --dry-run >/dev/null 2>&1
report=$(cat "$FR/groups/dm-with-tia/disk-cleanup/last-report.md")

fails=0
check() { # label pattern want(yes|no)
  if grep -qF -- "$2" <<<"$report"; then found=yes; else found=no; fi
  if [ "$found" = "$3" ]; then echo "PASS $1"; else
    echo "FAIL $1: expected '$2' present=$3, got $found"; fails=$((fails + 1))
  fi
}

check "junk-only is removed"              "worker clone dm-with-tia/junk-only" yes
check "empty merge commit is removed"     "worker clone dm-with-tia/empty-merge" yes
check "another branch's stash is not work" "worker clone dm-with-tia/foreign-stash" yes
check "a second group's clones are swept" "worker clone pawsavvy/other-group-clone" yes
check "real work is not removed"          "worker clone dm-with-tia/real-work" no
check "real work is kept and reported"    "clone real-work: uncommitted changes" yes
check "a real skill edit is not removed"  "worker clone dm-with-tia/skill-edit" no
check "a real skill edit is kept"         "clone skill-edit: uncommitted changes" yes
check "own-branch stash is not removed"   "worker clone dm-with-tia/own-stash" no
check "own-branch stash is kept"          "clone own-stash: has a stash on its branch" yes
check "kept entry shows its age"          "idle 20d" yes
check "old kept entry is marked STALE"    "STALE clone real-work" yes
check "stale warning is emitted"          "marked STALE)" yes

if [ "$fails" -gt 0 ]; then echo; echo "$fails test(s) failed"; echo "--- report ---"; echo "$report"; exit 1; fi
echo; echo "all tests passed"
