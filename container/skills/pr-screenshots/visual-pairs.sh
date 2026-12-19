#!/usr/bin/env bash
# Before/after screenshot pairs for a UI pull request. "Before" is always origin/<base>, "after" is
# the PR worktree's HEAD; the same shots are taken on both, compared by md5 against what the PR
# claims changed, and (with --upload) posted through upload.sh with a table and a machine-readable
# `visual-pairs` block for the verifier.
#
#   bash /app/skills/pr-screenshots/visual-pairs.sh --repo OWNER/REPO --base dev --branch <head-branch> \
#     --worktree <PR worktree> --spec shots.json (--changed name1,name2 | --no-change) [--upload] [--out DIR]
#   bash /app/skills/pr-screenshots/visual-pairs.sh --self-test
#
# Both builds are served one after the other on the same port (4200: the dev API's CORS allowlist only
# accepts http://localhost:4200), so only one dev server runs at a time.
#
# Exit codes: 0 all pairs match their claims, 1 a shot failed or a pair contradicts its claim,
# 2 usage / setup error. Nothing is uploaded unless every pair passes.
#
# Tunables (env, PawSavvy defaults): VP_PORT (4200), VP_START_CMD ("npx nx serve pawsavvy-app --output-style=stream"),
# VP_SUPABASE_REF (dev project qetndunciphzevjoyjnw), VP_PROD_REF (woausabajqojpwpyqhrq),
# VP_ALLOWED_USERS (space-separated emails allowed in a spec; default any ruby-dev-<name>@pawsavvy.net), VP_UPLOAD_SH (upload script).
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PORT="${VP_PORT:-4200}"
ORIGIN="http://localhost:$PORT"
START_CMD="${VP_START_CMD:-npx nx serve pawsavvy-app --output-style=stream}"  # stream: without it Nx hides the build log when not on a terminal
SUPABASE_REF="${VP_SUPABASE_REF:-qetndunciphzevjoyjnw}"
# Admin calls go to the LAN relay alias, where the gateway injects the secret key; the real
# project host gets no key from the gateway, so the browser keeps the app's own key (2026-12-19).
SUPABASE_ADMIN_HOST="${VP_SUPABASE_ADMIN_HOST:-supabase-dev-admin.home.lan}"
PROD_REF="${VP_PROD_REF:-woausabajqojpwpyqhrq}"
ALLOWED_USERS="${VP_ALLOWED_USERS:-}"  # empty = any ruby-dev-<name>@pawsavvy.net except the e2e accounts
UPLOAD_SH="${VP_UPLOAD_SH:-$HERE/upload.sh}"
READY_RE='Application bundle generation (complete|failed)'

REPO="" BASE="" BRANCH="" WT="" SPEC="" CHANGED="" NOCHANGE=0 UPLOAD=0 OUT="" SELFTEST=0

usage() { sed -n '2,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }
die() { echo "visual-pairs: $*" >&2; exit 2; }
note() { echo "visual-pairs: $*" >&2; }

# ---------------------------------------------------------------- pure parts (covered by --self-test)

# validate_spec FILE: prints one problem per line; empty output = valid.
validate_spec() {
  jq -r --arg users "$ALLOWED_USERS" '
    def vps: ["desktop","tablet","mobile"]; def ths: ["light","dark"];
    def expanded($s): if ($s.themes == null and $s.viewports == null)
      then ["light-desktop","dark-desktop","dark-tablet","dark-mobile"]
      else [($s.themes // ths)[] as $t | ($s.viewports // vps)[] as $v | "\($t)-\($v)"] end;
    if (type != "array" or length == 0) then "spec must be a non-empty JSON array of shots"
    else
      (to_entries[] | .key as $i | .value as $s | "shot \($i) (\($s.name // "?"))" as $w |
        (if ($s.name | type) != "string" or ($s.name | test("^[a-z0-9][a-z0-9-]*$") | not)
           then "\($w): name must match [a-z0-9][a-z0-9-]*" else empty end),
        (if ($s.path | type) != "string" or ($s.path | startswith("/") | not)
           then "\($w): path must be a string starting with /" else empty end),
        (if $s.user != null and (($s.user | type) != "string" or (if $users == "" then ($s.user | test("^ruby-dev-[a-z0-9-]+@pawsavvy\\.net$") | not) or (["ruby-dev-2@pawsavvy.net","ruby-dev-onboarded@pawsavvy.net"] | index($s.user) != null) else ([$s.user] | inside($users | split(" ")) | not) end))
           then "\($w): user must be null or a ruby-dev-<name>@pawsavvy.net test account, never an e2e account (ruby-dev@, ruby-dev-2@, ruby-dev-onboarded@)" else empty end),
        (if $s.themes != null and (($s.themes | type) != "array" or ($s.themes | length) == 0 or ($s.themes - ths | length) > 0)
           then "\($w): themes must be a non-empty subset of \(ths)" else empty end),
        (if $s.viewports != null and (($s.viewports | type) != "array" or ($s.viewports | length) == 0 or ($s.viewports - vps | length) > 0)
           then "\($w): viewports must be a non-empty subset of \(vps)" else empty end),
        (if $s.steps != null and (($s.steps | type) != "array"
             or any($s.steps[]; (type != "array") or length == 0 or any(.[]; type != "string")))
           then "\($w): steps must be an array of agent-browser argument arrays, e.g. [\"click\",\"#save\"]" else empty end),
        (if $s.mask != null and (($s.mask | type) != "array" or any($s.mask[]; type != "string"))
           then "\($w): mask must be an array of CSS selectors" else empty end)),
      ([.[] | select((.name | type) == "string") | . as $s | expanded($s)[] | "\($s.name)-\(.)"]
        | group_by(.) | map(select(length > 1) | .[0])[] | "duplicate shot name after expansion: \(.)")
    end' "$1" 2>&1
}

# expand_spec FILE: one TSV line per image: name, shot index, theme, viewport, width, height.
# Default set (no themes/viewports given) is frontend-engineer's: desktop light+dark, tablet dark, mobile dark.
expand_spec() {
  jq -r '
    def size: {"desktop":[1440,900],"tablet":[768,1024],"mobile":[390,844]};
    to_entries[] | .key as $i | .value as $s |
    (if ($s.themes == null and $s.viewports == null)
       then [["light","desktop"],["dark","desktop"],["dark","tablet"],["dark","mobile"]]
       else [($s.themes // ["light","dark"])[] as $t | ($s.viewports // ["desktop","tablet","mobile"])[] as $v | [$t,$v]] end)[]
    | ["\($s.name)-\(.[0])-\(.[1])", $i, .[0], .[1], size[.[1]][0], size[.[1]][1]] | @tsv' "$1"
}

# claim_for NAME: "true" when NAME is claimed changed (prefix match on a --changed token).
claim_for() {
  local tok
  [ "$NOCHANGE" = 1 ] && { echo false; return; }
  IFS=',' read -ra _toks <<<"$CHANGED"
  for tok in "${_toks[@]}"; do
    [ -n "$tok" ] && [[ "$1" == "$tok"* ]] && { echo true; return; }
  done
  echo false
}

# compare_pairs DIR NAMES_FILE: prints one verdict line per pair, writes DIR/pairs.tsv (name, changed).
# Returns the number of violations and failed shots (0 = all good), capped at 1.
compare_pairs() {
  local dir="$1" names="$2" name claim b a state verdict bad=0 tok
  : >"$dir/pairs.tsv"
  if [ "$NOCHANGE" = 0 ]; then
    IFS=',' read -ra _toks <<<"$CHANGED"
    for tok in "${_toks[@]}"; do
      [ -z "$tok" ] && continue
      grep -q "^$(printf '%s' "$tok" | sed 's/[][\.*^$/]/\\&/g')" "$names" \
        || { echo "NO MATCH  --changed '$tok' matches no shot"; bad=1; }
    done
  fi
  while IFS= read -r name; do
    claim=$(claim_for "$name")
    if [ ! -s "$dir/before-$name.png" ] || [ ! -s "$dir/after-$name.png" ]; then
      echo "FAILED    $name: missing $( [ -s "$dir/before-$name.png" ] || printf 'before ')$( [ -s "$dir/after-$name.png" ] || printf 'after')"
      bad=1; continue
    fi
    b=$(md5sum <"$dir/before-$name.png" | cut -c1-32)
    a=$(md5sum <"$dir/after-$name.png" | cut -c1-32)
    [ "$a" = "$b" ] && state=identical || state=differs
    if { [ "$claim" = true ] && [ "$state" = differs ]; } || { [ "$claim" = false ] && [ "$state" = identical ]; }; then
      verdict=OK
    else
      verdict=VIOLATION; bad=1
    fi
    printf '%-9s %s: %s, claimed %s\n' "$verdict" "$name" "$state" "$( [ "$claim" = true ] && echo changed || echo unchanged)"
    printf '%s\t%s\n' "$name" "$claim" >>"$dir/pairs.tsv"
  done <"$names"
  return "$bad"
}

# build_report DIR UPLOAD_OUTPUT_FILE: prints the markdown table and the visual-pairs block.
# Uses REPO, BRANCH, BASE, BEFORE_SHA, AFTER_SHA.
build_report() {
  local dir="$1" up="$2" slug ref prefix
  slug=$(printf '%s' "$BRANCH" | tr '/' '-' | tr -cd 'A-Za-z0-9._-')
  ref="screenshots/$slug"
  prefix="https://github.com/$REPO/blob/$ref/"
  # upload.sh lines: ![<file without ext>](https://github.com/REPO/blob/<ref>/<file>?raw=true)
  sed -n 's/^!\[\([^]]*\)\](\(.*\))$/\1\t\2/p' "$up" >"$dir/urls.tsv"
  jq -rn --rawfile pairs "$dir/pairs.tsv" --rawfile urls "$dir/urls.tsv" \
    --arg base "$BASE" --arg bsha "$BEFORE_SHA" --arg asha "$AFTER_SHA" --arg ref "$ref" --arg prefix "$prefix" '
    def lines($s): $s | split("\n") | map(select(length > 0) | split("\t"));
    (lines($urls) | map({key: .[0], value: .[1]}) | from_entries) as $u
    | [lines($pairs)[] | {name: .[0], changed: (.[1] == "true"),
         beforePath: "before-\(.[0]).png", afterPath: "after-\(.[0]).png"}
       | .before = $u["before-\(.name)"] | .after = $u["after-\(.name)"]] as $p
    | if any($p[]; .before == null or .after == null) then
        error("upload output is missing: \([$p[] | select(.before == null or .after == null) | .name] | join(", "))")
      elif any($p[]; (.before != $prefix + .beforePath + "?raw=true") or (.after != $prefix + .afterPath + "?raw=true")) then
        error("upload URLs do not match ref \($ref)")
      else . end
    | "| Shot | Before (`\($base)` @ \($bsha[0:7])) | After (branch @ \($asha[0:7])) |",
      "|---|---|---|",
      ($p[] | "| \(.name)\(if .changed then " (changed)" else "" end) | ![before-\(.name)](\(.before)) | ![after-\(.name)](\(.after)) |"),
      "",
      "<!-- visual-pairs",
      ({base: $base, beforeSha: $bsha, afterSha: $asha, ref: $ref,
        pairs: [$p[] | {name, before, after, beforePath, afterPath, changed}]} | tojson),
      "-->"'
}

# ---------------------------------------------------------------- self-test (no browser, no network)

self_test() {
  local t fails=0 out names
  t=$(mktemp -d); trap 'rm -rf "$t"' RETURN
  ok() { echo "ok   $1"; }
  ko() { echo "FAIL $1"; fails=$((fails + 1)); }

  cat >"$t/spec.json" <<'JSON'
[
  {"name": "bookings-error", "path": "/bookings", "user": "ruby-dev-shots@pawsavvy.net",
   "mask": [".clock", "[data-testid=today]"], "steps": [["click", "#retry"], ["wait", "500"]]},
  {"name": "login", "path": "/", "user": null, "themes": ["dark"], "viewports": ["mobile", "tablet"]},
  {"name": "signup", "path": "/signup", "themes": ["light", "dark"]}
]
JSON
  [ -z "$(validate_spec "$t/spec.json")" ] && ok "valid spec accepted" || ko "valid spec rejected: $(validate_spec "$t/spec.json")"

  expand_spec "$t/spec.json" | cut -f1 >"$t/names"
  cat >"$t/expect" <<'EOF'
bookings-error-light-desktop
bookings-error-dark-desktop
bookings-error-dark-tablet
bookings-error-dark-mobile
login-dark-mobile
login-dark-tablet
signup-light-desktop
signup-light-tablet
signup-light-mobile
signup-dark-desktop
signup-dark-tablet
signup-dark-mobile
EOF
  cmp -s "$t/names" "$t/expect" && ok "expansion: 12 images, default set + cartesian product" || ko "expansion: $(diff "$t/expect" "$t/names" | tr '\n' ' ')"
  [ "$(expand_spec "$t/spec.json" | awk -F'\t' '$1=="login-dark-mobile"{print $2,$5,$6}')" = "1 390 844" ] \
    && ok "expansion: shot index and mobile size 390x844" || ko "expansion: index/size wrong"
  [ "$(expand_spec "$t/spec.json" | awk -F'\t' '$1=="signup-light-desktop"{print $5,$6}')" = "1440 900" ] \
    && ok "expansion: desktop size 1440x900" || ko "expansion: desktop size wrong"

  local bad
  for bad in \
    '[{"name":"Bad Name","path":"/x"}]' \
    '[{"name":"a","path":"x"}]' \
    '[{"name":"a","path":"/x","viewports":["watch"]}]' \
    '[{"name":"a","path":"/x","themes":[]}]' \
    '[{"name":"a","path":"/x","user":"ruby-dev@pawsavvy.net"}]' \
    '[{"name":"a","path":"/x","steps":["click #x"]}]' \
    '[{"name":"a","path":"/x","mask":".clock"}]' \
    '[{"name":"a","path":"/x"},{"name":"a","path":"/y"}]' \
    '[]'; do
    printf '%s' "$bad" >"$t/bad.json"
    [ -n "$(validate_spec "$t/bad.json")" ] && ok "rejects $bad" || ko "accepted invalid spec $bad"
  done
  printf '[{"name":"a-dark","path":"/y","themes":["dark"],"viewports":["desktop"]},{"name":"a","path":"/x","themes":["dark"],"viewports":["dark-desktop"]}]' >"$t/bad.json"
  [ -n "$(validate_spec "$t/bad.json")" ] && ok "rejects unknown viewport even when names would collide" || ko "accepted bad viewport"

  # Fake PNGs: bookings-error-* differ in dark only; everything else identical.
  mkdir -p "$t/shots"
  while read -r n; do
    printf 'PNG-%s' "$n" >"$t/shots/before-$n.png"
    case "$n" in bookings-error-dark-*) printf 'PNG-%s-new' "$n" >"$t/shots/after-$n.png" ;; *) cp "$t/shots/before-$n.png" "$t/shots/after-$n.png" ;; esac
  done <"$t/names"

  CHANGED="bookings-error-dark" NOCHANGE=0
  out=$(compare_pairs "$t/shots" "$t/names"); [ $? -eq 0 ] && ok "--changed bookings-error-dark: all pairs OK" || ko "--changed exact: $out"
  [ "$(grep -c '^OK' <<<"$out")" = 12 ] && ok "one verdict line per pair" || ko "verdict count: $(grep -c '^OK' <<<"$out")"
  [ "$(awk -F'\t' '$2=="true"' "$t/shots/pairs.tsv" | wc -l)" = 3 ] && ok "3 pairs recorded as changed" || ko "changed count wrong"

  CHANGED="bookings-error" NOCHANGE=0
  out=$(compare_pairs "$t/shots" "$t/names"); [ $? -ne 0 ] && grep -q '^VIOLATION bookings-error-light-desktop: identical, claimed changed' <<<"$out" \
    && ok "claimed changed but identical is a violation" || ko "missed changed-but-identical"

  CHANGED="" NOCHANGE=1
  out=$(compare_pairs "$t/shots" "$t/names"); [ $? -ne 0 ] && [ "$(grep -c '^VIOLATION' <<<"$out")" = 3 ] \
    && ok "--no-change flags the 3 differing pairs" || ko "--no-change: $out"

  CHANGED="bookings-error-dark,typo-shot" NOCHANGE=0
  out=$(compare_pairs "$t/shots" "$t/names"); [ $? -ne 0 ] && grep -q "^NO MATCH  --changed 'typo-shot'" <<<"$out" \
    && ok "unknown --changed token fails" || ko "unknown token accepted"

  CHANGED="bookings-error-dark" NOCHANGE=0
  rm "$t/shots/after-login-dark-mobile.png"
  out=$(compare_pairs "$t/shots" "$t/names"); [ $? -ne 0 ] && grep -q '^FAILED    login-dark-mobile: missing after' <<<"$out" \
    && ok "missing image fails" || ko "missing image not caught"
  cp "$t/shots/before-login-dark-mobile.png" "$t/shots/after-login-dark-mobile.png"
  compare_pairs "$t/shots" "$t/names" >/dev/null || ko "restore compare failed"

  # Report: fake upload.sh output in its exact format.
  REPO="acme/app" BRANCH="fix/bookings-error" BASE="dev"
  BEFORE_SHA="1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" AFTER_SHA="2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  cat >"$t/fake-upload.sh" <<'SH'
#!/usr/bin/env bash
repo="" head=""
while [ $# -gt 0 ]; do case "$1" in --repo) repo="$2"; shift 2;; --branch) head="$2"; shift 2;; *) break;; esac; done
ref="screenshots/$(printf '%s' "$head" | tr '/' '-' | tr -cd 'A-Za-z0-9._-')"
for f in "$@"; do n=$(basename "$f"); printf '![%s](https://github.com/%s/blob/%s/%s?raw=true)\n' "${n%.*}" "$repo" "$ref" "$n"; done
SH
  local files=()
  while read -r n; do files+=("$t/shots/before-$n.png" "$t/shots/after-$n.png"); done <"$t/names"
  bash "$t/fake-upload.sh" --repo "$REPO" --branch "$BRANCH" "${files[@]}" >"$t/up.txt"
  out=$(build_report "$t/shots" "$t/up.txt") && ok "report built" || ko "report failed: $out"
  local block
  block=$(awk '/<!-- visual-pairs/{f=1; next} f && /-->/{f=0} f' <<<"$out")   # same extraction as pr-verify.sh
  jq -e . <<<"$block" >/dev/null 2>&1 && ok "block is valid JSON (pr-verify extraction)" || ko "block not JSON: $block"
  [ "$(jq -r '[.base,.ref,.beforeSha[0:7],.afterSha[0:7],(.pairs|length)]|join(" ")' <<<"$block")" = "dev screenshots/fix-bookings-error 1111111 2222222 12" ] \
    && ok "block top level: base, ref, shas, 12 pairs" || ko "block top level wrong"
  [ "$(jq -c '.pairs[] | select(.name=="bookings-error-dark-tablet")' <<<"$block")" = \
    '{"name":"bookings-error-dark-tablet","before":"https://github.com/acme/app/blob/screenshots/fix-bookings-error/before-bookings-error-dark-tablet.png?raw=true","after":"https://github.com/acme/app/blob/screenshots/fix-bookings-error/after-bookings-error-dark-tablet.png?raw=true","beforePath":"before-bookings-error-dark-tablet.png","afterPath":"after-bookings-error-dark-tablet.png","changed":true}' ] \
    && ok "pair fields: name, before, after, beforePath, afterPath, changed" || ko "pair fields wrong: $(jq -c '.pairs[2]' <<<"$block")"
  [ "$(jq '[.pairs[]|select(.changed)]|length' <<<"$block")" = 3 ] && ok "3 pairs changed in block" || ko "changed flags wrong in block"
  # Paths must be exactly what upload.sh writes: basename with its sanitizer applied.
  [ "$(jq -r '.pairs[].beforePath' <<<"$block" | while read -r p; do printf '%s' "$p" | tr ' ' '-' | tr -cd 'A-Za-z0-9._-'; echo; done)" = "$(jq -r '.pairs[].beforePath' <<<"$block")" ] \
    && ok "paths survive upload.sh's name sanitizer unchanged" || ko "paths would be renamed by upload.sh"
  grep -q '^| bookings-error-dark-desktop (changed) | !\[before-bookings-error-dark-desktop\](https://github.com/acme/app/blob/screenshots/fix-bookings-error/before-bookings-error-dark-desktop.png?raw=true) | !\[after-' <<<"$out" \
    && ok "table row has before and after images" || ko "table row wrong"
  [ "$(grep -c '^| ' <<<"$out")" = 13 ] && grep -q '^|---|---|---|$' <<<"$out" && ok "table: header, separator + 12 rows" || ko "table row count $(grep -c '^| ' <<<"$out")"
  head -n -2 "$t/up.txt" >"$t/up-short.txt"
  build_report "$t/shots" "$t/up-short.txt" >/dev/null 2>&1 && ko "missing upload line not caught" || ok "missing upload line fails the report"
  sed 's#/blob/screenshots/#/blob/other/#' "$t/up.txt" >"$t/up-wrong.txt"
  build_report "$t/shots" "$t/up-wrong.txt" >/dev/null 2>&1 && ko "wrong ref not caught" || ok "URL on another ref fails the report"

  # Visual-verification gate regex in PawSavvy needs an image embed in the section: the table has them.
  grep -qE '!\[[^]]*\]\(https?://[^) ]+\)' <<<"$out" && ok "table contains image embeds" || ko "no image embeds"

  echo
  [ "$fails" -eq 0 ] && { echo "self-test: all passed"; return 0; } || { echo "self-test: $fails failed"; return 1; }
}

# ---------------------------------------------------------------- args

while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="${2:-}"; shift 2 ;;
    --base) BASE="${2:-}"; shift 2 ;;
    --branch) BRANCH="${2:-}"; shift 2 ;;
    --worktree) WT="${2:-}"; shift 2 ;;
    --spec) SPEC="${2:-}"; shift 2 ;;
    --changed) CHANGED="${2:-}"; shift 2 ;;
    --no-change) NOCHANGE=1; shift ;;
    --upload) UPLOAD=1; shift ;;
    --out) OUT="${2:-}"; shift 2 ;;
    --self-test) SELFTEST=1; shift ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done

if [ "$SELFTEST" = 1 ]; then self_test; exit $?; fi

[ -n "$REPO" ] && [ -n "$BASE" ] && [ -n "$BRANCH" ] && [ -n "$WT" ] && [ -n "$SPEC" ] || usage
if [ "$NOCHANGE" = 1 ] && [ -n "$CHANGED" ]; then die "give --changed or --no-change, not both"; fi
if [ "$NOCHANGE" = 0 ] && [ -z "$CHANGED" ]; then die "say what changed: --changed <shot prefixes> or --no-change"; fi
for tool in jq git curl md5sum timeout agent-browser npm ps; do
  command -v "$tool" >/dev/null || die "missing tool: $tool"
done
[ "$UPLOAD" = 0 ] || command -v gh >/dev/null || die "missing tool: gh (needed for --upload)"
[ -f "$SPEC" ] || die "spec not found: $SPEC"
problems=$(validate_spec "$SPEC"); [ -z "$problems" ] || die "invalid spec:"$'\n'"$problems"
WT=$(cd "$WT" 2>/dev/null && pwd -P) || die "worktree not found"
git -C "$WT" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not a git worktree: $WT"
[ "$(git -C "$WT" rev-parse --show-toplevel)" = "$WT" ] || die "--worktree must be the repo root of the PR worktree"

# ---------------------------------------------------------------- git state

cur_branch=$(git -C "$WT" rev-parse --abbrev-ref HEAD)
[ "$cur_branch" = "$BRANCH" ] || die "worktree is on '$cur_branch', not '$BRANCH'"
[ -z "$(git -C "$WT" status --porcelain --untracked-files=no)" ] \
  || die "worktree has uncommitted changes; commit first so the after shots match HEAD"
git -C "$WT" fetch -q origin "+refs/heads/$BASE:refs/remotes/origin/$BASE" || die "git fetch origin $BASE failed"
BEFORE_SHA=$(git -C "$WT" rev-parse "origin/$BASE") || die "no origin/$BASE"
AFTER_SHA=$(git -C "$WT" rev-parse HEAD)
[ "$BEFORE_SHA" != "$AFTER_SHA" ] || die "branch HEAD equals origin/$BASE; nothing to compare"
git -C "$WT" merge-base --is-ancestor "$BEFORE_SHA" HEAD \
  || die "branch is behind origin/$BASE; rebase onto origin/$BASE first, or pairs will show other PRs' changes"

[ -n "$OUT" ] || OUT=$(mktemp -d /tmp/visual-pairs.XXXXXX)
mkdir -p "$OUT" || die "cannot create $OUT"
OUT=$(cd "$OUT" && pwd -P)
rm -f "$OUT"/before-*.png "$OUT"/after-*.png
expand_spec "$SPEC" >"$OUT/shots.tsv"
cut -f1 "$OUT/shots.tsv" >"$OUT/names.txt"
BLOG="$OUT/browser.log"; : >"$BLOG"
TMPBASE=$(mktemp -d /tmp/visual-pairs-base.XXXXXX)
BEFORE_DIR="$TMPBASE/before"
note "$(wc -l <"$OUT/names.txt") image(s) per side; before = origin/$BASE @ ${BEFORE_SHA:0:7}, after = $BRANCH @ ${AFTER_SHA:0:7}; output in $OUT"

# ---------------------------------------------------------------- dev servers

STARTED_PID=""          # server this script started and must stop
USER_SERVER_STOPPED=0   # the worker's own server on $PORT, stopped to free the port for "before"

listener_pid() {
  local pid=""
  if command -v ss >/dev/null; then
    pid=$(ss -ltnpH "sport = :$PORT" 2>/dev/null | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
  fi
  if [ -z "$pid" ] && command -v lsof >/dev/null; then
    pid=$(lsof -t -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -1)
  fi
  echo "$pid"
}
port_answers() { # 200 from localhost or [::1] (the dev server listens on ::1; always bypass the proxy)
  local c
  for u in "http://localhost:$PORT/" "http://[::1]:$PORT/"; do
    c=$(curl --noproxy '*' -s -o /dev/null --max-time 5 -w '%{http_code}' "$u" 2>/dev/null)
    [ "$c" = 200 ] && return 0
  done
  return 1
}
port_busy() { [ -n "$(listener_pid)" ] || port_answers; }
descendants() { local c; for c in $(ps -o pid= --ppid "$1" 2>/dev/null); do echo "$c"; descendants "$c"; done; }
kill_tree() { # TERM a process and all its descendants, then KILL leftovers
  local pids p; pids="$1 $(descendants "$1" | tr '\n' ' ')"
  for p in $pids; do kill -TERM "$p" 2>/dev/null; done
  for _ in $(seq 1 20); do port_busy || break; sleep 1; done
  for p in $pids; do kill -KILL "$p" 2>/dev/null; done
  for _ in $(seq 1 10); do port_busy || return 0; sleep 1; done
  port_busy && return 1 || return 0
}
# server_root PID: walk up from the listener to the topmost npm/nx/node ancestor still inside $WT.
server_root() {
  local pid="$1" top="$1" pp cwd cmd
  while :; do
    pp=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
    [ -n "$pp" ] && [ "$pp" -gt 1 ] || break
    cwd=$(readlink -f "/proc/$pp/cwd" 2>/dev/null) || break
    cmd=$(ps -o args= -p "$pp" 2>/dev/null)
    case "$cwd/" in "$WT"/*) ;; *) break ;; esac
    grep -qE '(^|/| )(npm|nx|node|ng)( |$)' <<<"$cmd" || break
    top="$pp"; pid="$pp"
  done
  echo "$top"
}
wait_ready() { # $1 = log; readiness per the ui-login-test skill: build result in the log, then HTTP 200
  if ! timeout 300 bash -c "until grep -aqE '$READY_RE' '$1'; do sleep 3; done"; then
    note "no build result after 5 minutes; last lines of $1:"; tail -30 "$1" >&2; return 1
  fi
  if grep -aqE 'Application bundle generation failed' "$1"; then
    note "build failed:"; grep -aE 'ERROR|Cannot find module' "$1" | head -20 >&2; return 1
  fi
  for _ in $(seq 1 20); do port_answers && return 0; sleep 2; done
  note "build complete but $ORIGIN never answered 200"; tail -30 "$1" >&2; return 1
}
start_server() { # $1 = dir, $2 = log; sets STARTED_PID
  port_busy && { note "port $PORT is still in use"; return 1; }
  if [ -f "$1/pnpm-lock.yaml" ] && ! git -C "$1" ls-files --error-unmatch pnpm-lock.yaml >/dev/null 2>&1; then
    note "moving untracked pnpm-lock.yaml out of $1 (it breaks Nx; see ui-login-test)"
    mv "$1/pnpm-lock.yaml" "/tmp/pnpm-lock.yaml.$(date +%s)"
  fi
  (cd "$1" && NX_DAEMON=false NX_TUI=false nohup $START_CMD >"$2" 2>&1 </dev/null) &
  STARTED_PID=$!
  wait_ready "$2"
}
stop_started() {
  [ -n "$STARTED_PID" ] || return 0
  kill_tree "$STARTED_PID" || note "could not free port $PORT (pid $STARTED_PID)"
  STARTED_PID=""
}

# ---------------------------------------------------------------- browser

TIMED_OUT=0
CUR_USER="__unknown__"
ab() { # every browser call is bounded; output goes to the log, never to the terminal
  timeout 120 agent-browser "$@" >>"$BLOG" 2>&1; local rc=$?
  [ $rc -eq 124 ] && TIMED_OUT=1
  return $rc
}
ab_eval() { # prints the eval result with surrounding quotes and whitespace removed
  local r rc
  r=$(timeout 120 agent-browser eval "$1" 2>>"$BLOG"); rc=$?
  [ $rc -eq 124 ] && TIMED_OUT=1
  printf '%s' "$r" | tr -d '"\r' | tr -d '[:space:]'
  return $rc
}
FREEZE_JS='(()=>{const s=document.createElement("style");s.id="vp-freeze";s.textContent="*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scroll-behavior:auto!important}";document.head.appendChild(s);if(document.activeElement&&document.activeElement!==document.body)document.activeElement.blur();return true})()'
SETTLE_JS='(()=>{document.getAnimations().forEach(a=>{try{a.finish()}catch(e){a.cancel()}});window.scrollTo(0,0);return true})()'
TOGGLE_JS='(()=>{const b=document.querySelector("psvd-theme-toggle button");if(!b)return "missing";b.click();return "clicked"})()'
THEME_JS='document.documentElement.dataset.theme||""'
SESSION_JS='Object.keys(localStorage).filter(k=>/^sb-.*-auth-token$/.test(k)).join(",")'

ensure_user() { # $1 = email or ""; signs in with a one-time link (ui-login-test), or signs out
  [ "$1" = "$CUR_USER" ] && return 0
  ab open "$ORIGIN/" || return 1
  ab eval 'localStorage.clear();sessionStorage.clear();true' || return 1
  if [ -z "$1" ]; then CUR_USER=""; return 0; fi
  local link keys
  link=$(curl -s --max-time 30 -X POST "https://$SUPABASE_ADMIN_HOST/auth/v1/admin/generate_link" \
    -H "apikey: placeholder" -H "Content-Type: application/json" \
    -d "$(jq -cn --arg e "$1" --arg r "$ORIGIN/" '{type:"magiclink",email:$e,redirect_to:$r}')" | jq -r '.action_link // empty')
  [ -n "$link" ] || { note "generate_link for $1 was rejected (gateway or project problem; not retrying)"; return 1; }
  timeout 120 agent-browser open "$link" >/dev/null 2>&1 || { [ $? -eq 124 ] && TIMED_OUT=1; return 1; }  # live credential: never logged
  unset link
  ab wait --load networkidle; ab wait 1500
  keys=$(ab_eval "$SESSION_JS")
  case "$keys" in *"$PROD_REF"*) note "signed in to the PROD project ($PROD_REF); stopping"; exit 2 ;; esac
  case "$keys" in *"$SUPABASE_REF"*) CUR_USER="$1"; return 0 ;; esac
  note "sign-in as $1 did not leave a $SUPABASE_REF session"; return 1
}

set_theme() { # the app keeps the theme in memory (ThemeStore, default dark); switch with its own toggle
  local cur
  for _ in 1 2 3; do
    cur=$(ab_eval "$THEME_JS") || return 1
    [ "$cur" = "$1" ] && return 0
    [ "$(ab_eval "$TOGGLE_JS")" = clicked ] || { note "theme toggle (psvd-theme-toggle) not found on the page"; return 1; }
    ab wait 400
  done
  note "theme did not switch to $1"; return 1
}

capture_one() { # $1 phase, $2 name, $3 shot index, $4 theme, $5 width, $6 height
  local phase="$1" name="$2" i="$3" theme="$4" w="$5" h="$6" user path mask step
  local -a args
  user=$(jq -r ".[$i].user // \"\"" "$SPEC"); path=$(jq -r ".[$i].path" "$SPEC")
  ab set viewport 1440 900 || return 1             # the theme toggle sits in the header at desktop width
  ensure_user "$user" || return 1
  ab open "$ORIGIN$path" || return 1
  ab wait --load networkidle; ab wait 1000
  case "$(ab_eval "$SESSION_JS")" in *"$PROD_REF"*) note "PROD session detected; stopping"; exit 2 ;; esac
  set_theme "$theme" || return 1
  ab set viewport "$w" "$h" || return 1
  ab wait 600
  [ "$(ab_eval "$FREEZE_JS")" = true ] || return 1
  while IFS= read -r step; do
    [ -n "$step" ] || continue
    mapfile -t args < <(jq -r '.[]' <<<"$step")
    ab "${args[@]}" || { note "$phase $name: step failed: ${args[*]}"; return 1; }
  done < <(jq -c ".[$i].steps // [] | .[]" "$SPEC")
  mask=$(jq -r ".[$i].mask // [] | map(. + \"{visibility:hidden!important}\") | join(\"\")" "$SPEC")
  if [ -n "$mask" ]; then
    [ "$(ab_eval "$(jq -rn --arg css "$mask" '"(()=>{const s=document.createElement(\"style\");s.id=\"vp-mask\";s.textContent=" + ($css | tojson) + ";document.head.appendChild(s);return true})()"')")" = true ] || return 1
  fi
  ab_eval "$SETTLE_JS" >/dev/null || return 1
  ab wait 400
  [ "$(ab_eval "$THEME_JS")" = "$theme" ] || { note "$phase $name: theme changed during steps"; return 1; }
  rm -f "$OUT/$phase-$name.png"
  ab screenshot "$OUT/$phase-$name.png" || return 1
  [ "$(head -c 4 "$OUT/$phase-$name.png" 2>/dev/null | od -An -tx1 | tr -d ' \n')" = 89504e47 ] || { note "$phase $name: not a PNG"; return 1; }
}

FAILED=()
capture_phase() { # $1 = before | after
  local name i theme vp w h
  CUR_USER="__unknown__"
  while IFS=$'\t' read -r name i theme vp w h; do
    TIMED_OUT=0
    if capture_one "$1" "$name" "$i" "$theme" "$w" "$h"; then echo "  $1 $name"; continue; fi
    [ "$TIMED_OUT" = 1 ] && note "$1 $name: browser timed out; killing chromium and retrying once"
    pkill -f chromium 2>/dev/null; timeout 30 agent-browser close >/dev/null 2>&1
    CUR_USER="__unknown__"; TIMED_OUT=0
    if capture_one "$1" "$name" "$i" "$theme" "$w" "$h"; then echo "  $1 $name (retry)"; continue; fi
    rm -f "$OUT/$1-$name.png"; FAILED+=("$1-$name"); echo "  $1 $name FAILED (see $BLOG)"
  done <"$OUT/shots.tsv"
  timeout 30 agent-browser close >/dev/null 2>&1
}

cleanup() {
  local rc=$?
  timeout 30 agent-browser close >/dev/null 2>&1
  stop_started
  if [ -d "$BEFORE_DIR" ]; then git -C "$WT" worktree remove --force "$BEFORE_DIR" >/dev/null 2>&1 || note "could not remove $BEFORE_DIR"; fi
  rm -rf "$TMPBASE"
  if [ "$USER_SERVER_STOPPED" = 1 ]; then
    note "restarting your dev server in $WT (log: /tmp/pawsavvy-dev-server.log)"
    (cd "$WT" && setsid nohup $START_CMD >/tmp/pawsavvy-dev-server.log 2>&1 </dev/null &)
    wait_ready /tmp/pawsavvy-dev-server.log >/dev/null 2>&1 || note "your dev server did not come back; restart it per ui-login-test"
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP PIPE

# ---------------------------------------------------------------- run

git -C "$WT" worktree add -q --detach "$BEFORE_DIR" "$BEFORE_SHA" || die "git worktree add failed"
if cmp -s <(git -C "$WT" show "$BEFORE_SHA:package-lock.json") "$WT/package-lock.json"; then
  ln -s "$WT/node_modules" "$BEFORE_DIR/node_modules"
  note "package-lock.json identical: before worktree reuses the PR worktree's node_modules"
else
  note "package-lock.json differs: running npm ci for the before worktree (log: $OUT/npm-ci-before.log)"
  (cd "$BEFORE_DIR" && timeout 900 npm ci --prefer-offline >"$OUT/npm-ci-before.log" 2>&1) \
    || { tail -20 "$OUT/npm-ci-before.log" >&2; die "npm ci failed in the before worktree"; }
fi

existing=$(listener_pid)
if [ -n "$existing" ]; then
  ecwd=$(readlink -f "/proc/$existing/cwd" 2>/dev/null)
  case "$ecwd/" in
    "$WT"/*) port_answers || die "a server in $WT holds port $PORT but does not answer 200; stop it and retry"
             note "reusing your dev server on $PORT for the after shots" ;;
    *) die "port $PORT is held by pid $existing (cwd ${ecwd:-unknown}), not by $WT; stop it first (the dev API only accepts http://localhost:$PORT)" ;;
  esac
  PHASES="after before"
elif port_answers; then
  die "something answers on port $PORT but its process can't be identified; stop it first"
else
  (cd "$WT" && npm ls --depth=0 >/dev/null 2>&1) || {
    note "PR worktree dependencies are out of date; running npm ci (log: $OUT/npm-ci-after.log)"
    (cd "$WT" && timeout 900 npm ci --prefer-offline >"$OUT/npm-ci-after.log" 2>&1) || die "npm ci failed in $WT"
  }
  PHASES="before after"
fi

for phase in $PHASES; do
  if [ "$phase" = after ]; then
    if [ -z "$existing" ]; then
      echo "after: starting dev server in $WT"; start_server "$WT" "$OUT/server-after.log" || die "after server not ready"
    fi
  else
    if [ -n "$existing" ]; then
      root=$(server_root "$existing")
      note "stopping your dev server (pid $root) to serve origin/$BASE on $PORT; it is restarted at the end"
      USER_SERVER_STOPPED=1
      kill_tree "$root" || die "could not stop the server on $PORT"
    fi
    echo "before: starting dev server for origin/$BASE"; start_server "$BEFORE_DIR" "$OUT/server-before.log" || die "before server not ready"
  fi
  capture_phase "$phase"
  stop_started
done

echo
compare_pairs "$OUT" "$OUT/names.txt"; bad=$?
n=$(wc -l <"$OUT/names.txt"); nchg=$(awk -F'\t' '$2=="true"' "$OUT/pairs.tsv" | wc -l)
echo "visual-pairs: $n pairs, $nchg claimed changed, ${#FAILED[@]} failed shot(s); PNGs in $OUT"
if [ "$bad" -ne 0 ] || [ ${#FAILED[@]} -gt 0 ]; then
  echo "visual-pairs: NOT uploaded. Fix the shots or the claim (--changed/--no-change) and rerun." >&2
  exit 1
fi

if [ "$UPLOAD" = 1 ]; then
  files=()
  while IFS= read -r name; do files+=("$OUT/before-$name.png" "$OUT/after-$name.png"); done <"$OUT/names.txt"
  bash "$UPLOAD_SH" --repo "$REPO" --branch "$BRANCH" "${files[@]}" >"$OUT/upload.txt" || die "upload failed"
  echo
  echo "----- paste under ## Visual verification, unchanged -----"
  build_report "$OUT" "$OUT/upload.txt" || die "could not build the report from the upload output"
  echo "----- end -----"
fi
exit 0
