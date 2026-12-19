#!/usr/bin/env bash
# Fork e2e for "Egress filter in front of OneCLI" (FORK-README).
#
# Builds a throwaway copy of the whole path and proves the claims on it:
#   fake agent (internal network) -> front -> throwaway OneCLI 1.45 -> mock origin
#
# Everything it creates is named oclf-*: three Docker networks, a Postgres, a
# OneCLI with no real secret (ports on 127.0.0.1:21254-21255 only), a mock HTTPS
# origin, the front, and one-shot fake agents. It never touches the live
# `onecli`, the live networks, `.env` or the host service. The front's material
# goes under this checkout's data/ (git-ignored).
#
#   bash scripts/fork-onecli-filter/e2e/run.sh up     # build and start
#   bash scripts/fork-onecli-filter/e2e/run.sh test   # run the checks
#   bash scripts/fork-onecli-filter/e2e/run.sh down   # remove what `up` made
#
# Run from a checkout that is NOT the live install (it refuses a checkout with a .env).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
out="${OCLF_OUT:-/tmp/oclf-e2e-out}"
onecli_image="ghcr.io/onecli/onecli:1.45.0"
tools_image="${OCLF_TOOLS_IMAGE:-$(docker images --format '{{.Repository}}:{{.Tag}}' | grep '^nanoclaw-agent-v2-' | head -1)}"

if [ -e "$repo/.env" ]; then
  echo "This checkout has a .env: it may be a live install. Run the e2e from a separate worktree." >&2
  exit 1
fi

export ONECLI_URL="http://127.0.0.1:21254"
export ONECLI_GATEWAY_URL="http://127.0.0.1:21255"
export NANOCLAW_EGRESS_LOCKDOWN=true
export NANOCLAW_EGRESS_NETWORK=oclf-agents
export NANOCLAW_ONECLI_FILTER_CONTAINER=oclf-front
export NANOCLAW_ONECLI_FILTER_UPSTREAM_NETWORK=oclf-up
export NANOCLAW_ONECLI_FILTER_UPSTREAM="http://onecli:10255"
export ONECLI_GATEWAY_CONTAINER=oclf-onecli
# The setup script reads OneCLI's compose files for its TLS settings (L1); the
# throwaway OneCLI is not run from compose, so this stands in for them.
export NANOCLAW_ONECLI_COMPOSE_DIR="$out/onecli-compose"
local_names="relay.home.lan"
skip_verify="allowed.e2e.example.com,unlisted.e2e.example.com,supabase.e2e.example.com,relay.home.lan,other.home.lan"

exists() { docker inspect "$1" >/dev/null 2>&1; }
network() { docker network inspect "$1" >/dev/null 2>&1; }

up() {
  [ -n "$tools_image" ] || { echo "No tools image (node, curl, openssl); set OCLF_TOOLS_IMAGE" >&2; exit 1; }
  mkdir -p "$out"
  network oclf-agents || docker network create --internal oclf-agents >/dev/null
  # A documentation range (TEST-NET-3), so names on it count as public to the front.
  network oclf-up || docker network create --subnet 203.0.113.0/24 oclf-up >/dev/null
  # An ordinary private Docker range, like the network the LAN relay is on.
  network oclf-lan || docker network create oclf-lan >/dev/null

  if ! exists oclf-postgres; then
    docker run -d --name oclf-postgres --network oclf-up --network-alias postgres \
      -e POSTGRES_USER=onecli -e POSTGRES_PASSWORD=throwaway -e POSTGRES_DB=onecli postgres:18-alpine >/dev/null
    sleep 6
  fi
  if ! exists oclf-onecli; then
    docker run -d --name oclf-onecli --network oclf-up --network-alias onecli \
      -p 127.0.0.1:21254:10254 -p 127.0.0.1:21255:10255 \
      -e DATABASE_URL=postgresql://onecli:throwaway@postgres:5432/onecli \
      -e APP_URL=http://127.0.0.1:21254 -e GATEWAY_API_URL=http://127.0.0.1:21255 -e INTERNAL_API_URL=http://localhost:10254 \
      -e GATEWAY_SKIP_VERIFY_HOSTS="$skip_verify" "$onecli_image" >/dev/null
    docker network connect oclf-lan oclf-onecli
  fi
  if ! exists oclf-mock; then
    docker run -d --name oclf-mock --user 0 --network oclf-up \
      --network-alias allowed.e2e.example.com --network-alias unlisted.e2e.example.com --network-alias supabase.e2e.example.com \
      -v "$here/mock-upstream.mjs:/mock-upstream.mjs:ro" --entrypoint node "$tools_image" /mock-upstream.mjs >/dev/null
    docker network connect --alias relay.home.lan --alias other.home.lan oclf-lan oclf-mock
  fi
  for _ in $(seq 1 60); do
    curl -fsS "$ONECLI_URL/v1/health" >/dev/null 2>&1 && break
    sleep 1
  done
  curl -fsS "$ONECLI_URL/v1/health" >/dev/null

  mkdir -p "$NANOCLAW_ONECLI_COMPOSE_DIR"
  printf 'services:\n  onecli:\n    environment:\n      GATEWAY_SKIP_VERIFY_HOSTS: %s\n' "$skip_verify" > "$NANOCLAW_ONECLI_COMPOSE_DIR/docker-compose.override.yml"
  # The real setup script: material, OneCLI's CA, front.json, image, container.
  mkdir -p "$repo/data/session-materials/onecli-filter"
  printf '["%s"]\n' "$local_names" > "$repo/data/session-materials/onecli-filter/local-hosts.json"
  (cd "$repo" && pnpm exec tsx scripts/fork-onecli-filter-setup.ts)
  # Like the live front, which shares OneCLI's network with the LAN relay.
  docker network connect oclf-lan oclf-front 2>/dev/null || true

  rm -f "$out/ready" "$out/stop" "$out/release-a" "$out/released-a" "$out/decisions.jsonl"
  echo '{}' > "$out/answers.json"
  (cd "$repo" && nohup pnpm exec tsx scripts/fork-onecli-filter/e2e/host.ts "$out" > "$out/host.log" 2>&1 &)
  for _ in $(seq 1 90); do [ -e "$out/ready" ] && break; sleep 1; done
  [ -e "$out/ready" ] || { echo "host stand-in did not come up:" >&2; tail -20 "$out/host.log" >&2; exit 1; }
  echo "up: front, OneCLI, mock origin and the host stand-in are running"
}

# agent <a|b> <command...>: a one-shot fake agent, on the internal network only,
# with exactly the environment and mounts the provider contributed, and this
# install's agent labels (the provider refuses sessions if anything else is there).
agent() {
  local name="$1"; shift
  local mounts=()
  while IFS= read -r line; do [ -n "$line" ] && mounts+=(-v "$line"); done < "$out/$name.mounts"
  docker run --rm --name "oclf-agent-$name-$RANDOM" --network oclf-agents --env-file "$out/$name.env" \
    --label "nanoclaw-install=$(cat "$out/slug")" --label nanoclaw-role=agent --shm-size 512m \
    "${mounts[@]}" -v "$here/ws-client.mjs:/ws-client.mjs:ro" \
    -v "$repo/container/agent-runner/src/browser-trust.ts:/trust/browser-trust.ts:ro" \
    --entrypoint sh "$tools_image" -c "$*" 2>&1 || true
}
# What the agent-runner does at start: import the gateway CA (here, the front's) into Chromium's NSS store.
trust='bun -e "import { trustGatewayCaForChromium } from \"/trust/browser-trust.ts\"; console.log(\"trusted=\" + trustGatewayCaForChromium())"'


pass=0; fail=0
check() { # check <description> <haystack> <needle-regex>
  if printf '%s' "$2" | grep -Eq -- "$3"; then pass=$((pass+1)); echo "  PASS  $1"
  else fail=$((fail+1)); echo "  FAIL  $1"; printf '%s\n' "$2" | head -5 | sed 's/^/        | /'; fi
}
refuse() { # refuse <description> <haystack> <needle-regex that must NOT appear>
  if printf '%s' "$2" | grep -Eq -- "$3"; then fail=$((fail+1)); echo "  FAIL  $1"; printf '%s\n' "$2" | head -5 | sed 's/^/        | /'
  else pass=$((pass+1)); echo "  PASS  $1"; fi
}
decisions() { cat "$out/decisions.jsonl" 2>/dev/null || true; }
get='curl -sS -m 20 -o /dev/stdout -w "\nHTTP %{http_code}\n"'

run_tests() {
  local r tokens
  tokens="$(grep -v '^$' "$out/onecli-tokens.txt" | paste -sd'|')"

  echo "(a) an allowed host works, and OneCLI injects the dummy credential"
  r="$(agent a "$get https://allowed.e2e.example.com/echo -H 'Authorization: Bearer placeholder'")"
  check "agent A reaches the allowed host through both hops (200 from the mock origin)" "$r" 'HTTP 200'
  check "OneCLI replaced the placeholder with the stored credential" "$r" '"authorization":"Bearer dummy-e2e-credential"'
  refuse "the origin sees no proxy credential and no front identity" "$r" 'proxy-authorization|iw1\.|aoc_'
  check "the decision came from the agent's own list" "$(decisions)" '"agent":"ag-e2e-a","host":"allowed.e2e.example.com".*"outcome":"approve","why":"allow rule"'

  echo "(b) an unlisted host gives a card, and a denial unless it is answered"
  r="$(agent a "$get https://unlisted.e2e.example.com/echo")"
  check "agent A is refused (403) while the card is unanswered" "$r" 'HTTP 403'
  refuse "nothing reached the origin" "$r" 'mock-upstream'
  check "a card was raised as a network access request" "$(decisions)" '"host":"unlisted.e2e.example.com".*"outcome":"deny","why":"CARD shown \(Network access request\); answered Deny"'
  echo '{"unlisted.e2e.example.com":"approve"}' > "$out/answers.json"
  r="$(agent a "$get https://unlisted.e2e.example.com/echo")"
  check "after Allow once the same request goes through" "$r" 'HTTP 200'
  echo '{}' > "$out/answers.json"
  r="$(agent b "$get https://allowed.e2e.example.com/echo -H 'Authorization: Bearer placeholder'")"
  check "agent B, with the same credential granted but no site list, is refused" "$r" 'HTTP 403'
  refuse "agent B's request never reached the origin" "$r" 'dummy-e2e-credential|mock-upstream'

  echo "(c) the agent cannot reach OneCLI or the internet directly"
  refuse "the OneCLI token is in no agent's environment or mounts" "$(cat "$out"/a.env "$out"/b.env; cut -d: -f1 "$out"/a.mounts "$out"/b.mounts | xargs cat)" "$tokens|host\.docker\.internal"
  r="$(agent a "getent hosts onecli || echo NO-DNS; getent hosts postgres || echo NO-DNS-PG")"
  check "OneCLI's name does not resolve on the agents' network" "$r" 'NO-DNS'
  onecli_ip="$(docker inspect oclf-onecli --format '{{(index .NetworkSettings.Networks "oclf-up").IPAddress}}')"
  r="$(agent a "curl -sS -m 6 --noproxy '*' -o /dev/null -w 'HTTP %{http_code}' http://$onecli_ip:10255/ ; echo \" exit=\$?\"")"
  check "OneCLI's gateway address is unreachable from the agent" "$r" 'exit=(7|28)'
  r="$(agent a "curl -sS -m 6 -x http://$onecli_ip:10255 -o /dev/null https://allowed.e2e.example.com/ ; echo \" exit=\$?\"")"
  check "the agent cannot use OneCLI as its proxy, token or no token" "$r" 'exit=(5|7|28)'
  r="$(agent a "curl -sS -m 6 --noproxy '*' -o /dev/null https://1.1.1.1/ ; echo \" exit=\$?\"")"
  check "no route to an internet address without the proxy" "$r" 'exit=(7|28)'
  r="$(agent a "curl -sS -m 6 --noproxy '*' -o /dev/null https://example.com/ ; echo \" exit=\$?\"")"
  check "no outside DNS or route for an internet name without the proxy" "$r" 'exit=(6|7|28)'
  r="$(agent a "$get http://allowed.e2e.example.com/echo")"
  check "plain HTTP is refused by the front" "$r" 'HTTP 403'

  echo "(d) a tokenless tunnel is impossible"
  r="$(agent a "curl -sS -m 10 -o /dev/null -w 'HTTP %{http_code} connect=%{http_connect}' -x http://nanoclaw-egress-front:8080 https://allowed.e2e.example.com/echo")"
  check "the front refuses a client with no identity (407)" "$r" 'connect=407'
  r="$(agent a "curl -sS -m 10 -o /dev/null -w 'HTTP %{http_code} connect=%{http_connect}' -x http://x:aoc_0000000000000000000000000000000000000000000000000000000000000000@nanoclaw-egress-front:8080 https://allowed.e2e.example.com/echo")"
  check "a OneCLI-style token is not an identity at the front (407)" "$r" 'connect=407'
  r="$(agent a "$get https://allowed.e2e.example.com/echo -H 'Proxy-Authorization: Basic eDp0b2tlbg=='")"
  check "an upstream credential smuggled inside the tunnel is refused (403)" "$r" 'HTTP 403'
  # What OneCLI 1.45 does with no token, from the one network that can reach it:
  r="$(docker run --rm --network oclf-up --entrypoint sh "$tools_image" -c "curl -sS -m 10 -k -x http://onecli:10255 https://allowed.e2e.example.com/echo -H 'Authorization: Bearer placeholder'" 2>&1 || true)"
  check "(context) OneCLI itself serves a tokenless request as a raw tunnel, uninjected" "$r" '"authorization":"Bearer placeholder"'
  r="$(docker logs oclf-onecli 2>&1 | grep 'CONNECT' || true)"
  front_ip="$(docker inspect oclf-front --format '{{(index .NetworkSettings.Networks "oclf-up").IPAddress}}')"
  refuse "every CONNECT the front sent OneCLI carried an agent (none in tunnel mode)" "$(printf '%s' "$r" | grep "peer=$front_ip:" || true)" 'mode="?tunnel|agent="?-'
  check "and they were intercepted as that agent" "$(printf '%s' "$r" | grep "peer=$front_ip:" || true)" 'mode="?mitm'

  echo "(e) a LAN-relay-style name works when listed, and only then"
  r="$(agent a "$get https://relay.home.lan/echo -H 'Authorization: Bearer placeholder'")"
  check "agent A reaches relay.home.lan (private address, on the front's local list and A's site list)" "$r" 'HTTP 200'
  check "with the credential OneCLI holds for it" "$r" '"authorization":"Bearer dummy-e2e-credential"'
  r="$(agent b "$get https://relay.home.lan/echo")"
  check "agent B, whose list does not include it, is refused" "$r" 'HTTP 403'
  # M2: the front no longer looks a name up before it is approved (no DNS
  # channel); an approved name that resolves to a private address is refused.
  r="$(agent a "$get https://other.home.lan/echo")"
  check "a private name that is not on the local list is refused (unanswered card)" "$r" 'response 403|HTTP 403'
  echo '{"other.home.lan":"approve"}' > "$out/answers.json"
  r="$(agent a "$get https://other.home.lan/echo")"
  check "and refused even when approved, once it resolves to a private address" "$r" 'response 403|HTTP 403'
  refuse "nothing reached the origin" "$r" 'mock-upstream'
  check "the name was put to a human before the front looked it up" "$(decisions)" '"host":"other.home.lan".*"outcome":"approve"'
  echo '{}' > "$out/answers.json"

  echo "(f) WebSocket through both hops"
  r="$(agent a "node /ws-client.mjs allowed.e2e.example.com")"
  check "101 and an echoed frame, agent -> front -> OneCLI -> origin" "$r" 'WS OK 101, echo=ping-through-both-hops'

  echo "(h) a real headless Chromium (agent-browser) through the front, as the agent"
  before="$(decisions | wc -l)"
  r="$(agent a "$trust; agent-browser open https://allowed.e2e.example.com/echo >/dev/null 2>&1; agent-browser get text body; agent-browser close >/dev/null 2>&1")"
  check "Chromium trusts the front's CA (imported as the agent-runner does)" "$r" 'trusted=1'
  check "the page loads through both hops (Chromium answered the front's 407 with the agent's identity)" "$r" '"origin":"mock-upstream"'
  # Browser identity: Chromium's requests carry Fetch Metadata, so they go upstream
  # as the agent's credential-free companion, and OneCLI injects nothing.
  refuse "OneCLI injected nothing into the browser's request (browser identity)" "$r" 'dummy-e2e-credential'
  browser_decisions="$(decisions | tail -n +"$((before + 1))")"
  check "the decision named agent A" "$browser_decisions" '"agent":"ag-e2e-a","host":"allowed.e2e.example.com"'
  refuse "no browser background traffic reached the front (update, component, sync, safe-browsing hosts)" "$browser_decisions" '"host":"[^"]*(google|gstatic|gvt1|duckduckgo)'
  r="$(agent b "$trust; agent-browser open https://allowed.e2e.example.com/echo >/dev/null 2>&1; agent-browser get text body; agent-browser close >/dev/null 2>&1")"
  refuse "agent B's browser, with no site list, gets nothing from the origin" "$r" 'mock-upstream'

  echo "(l) browser identity: OneCLI injects nothing into browser requests"
  r="$(agent a "$get https://supabase.e2e.example.com/auth/v1/user -H 'apikey: client-anon-key'")"
  check "curl (no Fetch Metadata) goes as the agent: OneCLI injects the stored key" "$r" '"apikey":"dummy-e2e-secret-key"'
  r="$(agent a "$get https://supabase.e2e.example.com/auth/v1/user -H 'apikey: client-anon-key' -H 'Sec-Fetch-Mode: cors' -H 'Sec-Fetch-Site: cross-site'")"
  check "the same call with a browser's Fetch Metadata goes through (200)" "$r" 'HTTP 200'
  check "and the client's own apikey arrives untouched" "$r" '"apikey":"client-anon-key"'
  refuse "and the stored key is not injected" "$r" 'dummy-e2e-secret-key'
  r="$(agent a "$get https://supabase.e2e.example.com/x -H 'Sec-Fetch-Site: same-origin' -H 'Authorization: Bearer page-token'")"
  check "Sec-Fetch-Site alone also selects the browser identity" "$r" '"authorization":"Bearer page-token"'
  refuse "with nothing injected" "$r" 'dummy-e2e-secret-key'
  page='const r = await fetch("/auth/v1/user", { headers: { apikey: "client-anon-key" } }); return await r.text()'
  r="$(agent a "$trust; agent-browser open https://supabase.e2e.example.com/ >/dev/null 2>&1; agent-browser get text body; echo; agent-browser eval '(async () => { $page })()'; agent-browser close >/dev/null 2>&1")"
  check "a real headless Chromium page loads the origin" "$r" '"origin":"mock-upstream"'
  check "its fetch() reaches the origin with the page's own apikey" "$r" 'apikey[^a-z]+client-anon-key'
  check "and with Chromium's Fetch Metadata" "$r" 'sec-fetch-mode[^a-z]+cors'
  refuse "OneCLI injected nothing into the page or its fetch()" "$r" 'dummy-e2e-secret-key'
  # WebSocket handshakes (review H1): a browser's carries an Origin and maybe no Fetch Metadata.
  upgrade() { docker logs oclf-mock 2>&1 | grep "^UPGRADE {\"path\":\"$1"; }
  r="$(agent a "node /ws-client.mjs supabase.e2e.example.com /ws-cli")"
  check "a CLI WebSocket (no Origin, like Codex's model socket) gets through" "$r" 'WS OK 101'
  check "and goes as the agent: OneCLI injects the stored key into its handshake" "$(upgrade /ws-cli)" 'dummy-e2e-secret-key'
  r="$(agent a "node /ws-client.mjs supabase.e2e.example.com /ws-origin 'Origin: https://supabase.e2e.example.com'")"
  check "a WebSocket with an Origin gets through" "$r" 'WS OK 101'
  refuse "and goes as the browser identity: nothing injected" "$(upgrade /ws-origin)" 'dummy-e2e-secret-key'
  wsjs='await new Promise((ok, no) => { const w = new WebSocket("wss://supabase.e2e.example.com/ws-chromium"); w.onopen = () => { w.close(); ok(); }; w.onerror = () => no(new Error("ws failed")); }); return "ws-open"'
  r="$(agent a "$trust; agent-browser open https://supabase.e2e.example.com/ >/dev/null 2>&1; agent-browser eval '(async () => { $wsjs })()'; agent-browser close >/dev/null 2>&1")"
  check "a real Chromium page opens a WebSocket through both hops" "$r" 'ws-open'
  check "its handshake reached the origin with the page's Origin" "$(upgrade /ws-chromium)" '"origin":"https://supabase.e2e.example.com"'
  refuse "and OneCLI injected nothing into it" "$(upgrade /ws-chromium)" 'dummy-e2e-secret-key'
  echo "        (Chromium's handshake Fetch Metadata: $(upgrade /ws-chromium | grep -oE '"sec-fetch-[a-z]+":"[^"]*"' | paste -sd' ' || true))"
  r="$(agent a "node -e \"fetch('https://supabase.e2e.example.com/node-fetch', { headers: { apikey: 'placeholder' } }).then(r => r.text()).then(t => console.log(t), e => console.log('node-fetch failed ' + e))\"")"
  check "Node's built-in fetch (sends Sec-Fetch-Mode: cors) still goes as the agent: key injected" "$r" '"apikey":"dummy-e2e-secret-key"'
  companions="$(cat "$out/companions.json")"
  check "OneCLI holds a companion per agent ('<agent>-browser')" "$companions" '"identifier":"ag-e2e-a-browser","exists":true'
  check "and says A's companion can use nothing" "$companions" '"identifier":"ag-e2e-a-browser","exists":true,"effective":\{[^}]*"mode":"selective","secrets":\[\],"connections":\[\]'
  r="$(agent d "$get https://supabase.e2e.example.com/auth/v1/user -H 'apikey: client-anon-key'")"
  check "agent D (whose companion holds a credential) still works as itself" "$r" '"apikey":"dummy-e2e-secret-key"'
  r="$(agent d "$get https://supabase.e2e.example.com/auth/v1/user -H 'apikey: client-anon-key' -H 'Sec-Fetch-Dest: empty'")"
  check "but its browser requests are refused (403), never sent as D" "$r" 'HTTP 403'
  refuse "and nothing reached the origin" "$r" 'mock-upstream'
  check "the host logged why D has no browser identity" "$(cat "$out/host.log")" 'no browser identity.*ag-e2e-d|ag-e2e-d.*no browser identity|grants is not empty'
  check "the front logged the refusal" "$(docker logs oclf-front 2>&1)" 'refused a browser request to supabase.e2e.example.com:443'

  echo "(i) loopback bypasses the proxy (local dev servers, Playwright against them)"
  local serve='node -e "require(\"http\").createServer((q, s) => s.end(\"local-dev-ok\")).listen(4173, \"127.0.0.1\")" & sleep 1;'
  r="$(agent a "echo NO_PROXY=\$NO_PROXY no_proxy=\$no_proxy; $serve curl -sS -m 5 http://127.0.0.1:4173/; echo; curl -sS -m 5 http://localhost:4173/; echo")"
  check "NO_PROXY and no_proxy name loopback" "$r" 'NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1'
  check "curl reaches a local server by 127.0.0.1 and localhost" "$(printf '%s' "$r" | grep -c local-dev-ok)" '^2$'
  r="$(agent a "$serve node -e \"fetch('http://127.0.0.1:4173/').then(r => r.text()).then(t => console.log('node-fetch ' + t), e => console.log('node-fetch failed ' + e))\"")"
  check "Node fetch with NODE_USE_ENV_PROXY reaches it" "$r" 'node-fetch local-dev-ok'
  r="$(agent a "$trust; $serve agent-browser open http://127.0.0.1:4173/ >/dev/null 2>&1; agent-browser get text body; agent-browser close >/dev/null 2>&1")"
  check "headless Chromium reaches it" "$r" 'local-dev-ok'

  echo "(g) revocation: the mapping ends with the session"
  touch "$out/release-a"
  for _ in $(seq 1 20); do [ -e "$out/released-a" ] && break; sleep 0.5; done
  r="$(agent a "$get https://allowed.e2e.example.com/echo")"
  check "agent A's old identity is refused once its lease is released" "$r" 'response 403|HTTP 403'
  refuse "and nothing reached the origin" "$r" 'mock-upstream'

  echo "(j) OneCLI on the agents' network stops the filter (H1); nothing is disconnected for you"
  rm -f "$out/ensure-c.result" "$out/unavailable.log"
  docker network connect oclf-agents oclf-onecli
  for _ in $(seq 1 20); do [ -s "$out/unavailable.log" ] && break; sleep 0.5; done
  check "the running session is told the network is unsafe" "$(cat "$out/unavailable.log" 2>/dev/null)" "b: OneCLI's gateway container \"oclf-onecli\" is attached"
  touch "$out/ensure-c"
  for _ in $(seq 1 20); do [ -e "$out/ensure-c.result" ] && break; sleep 0.5; done
  check "a new session is refused" "$(cat "$out/ensure-c.result" 2>/dev/null)" "refused: OneCLI's gateway container"
  check "and OneCLI is still attached (no automatic disconnect)" "$(docker network inspect oclf-agents --format '{{range .Containers}}{{.Name}} {{end}}')" 'oclf-onecli'
  docker network disconnect oclf-agents oclf-onecli
  rm -f "$out/ensure-c.result"
  touch "$out/ensure-c"
  for _ in $(seq 1 20); do [ -e "$out/ensure-c.result" ] && break; sleep 0.5; done
  check "once it is disconnected, sessions are admitted again" "$(cat "$out/ensure-c.result" 2>/dev/null)" '^admitted'

  echo "(k) setup refuses OneCLI TLS settings that skip verification broadly (L1)"
  mkdir -p "$out/bad-compose"
  printf 'services:\n  onecli:\n    environment:\n      GATEWAY_SKIP_VERIFY_HOSTS: relay.home.lan,*.home.lan\n' > "$out/bad-compose/docker-compose.override.yml"
  r="$(cd "$repo" && NANOCLAW_ONECLI_COMPOSE_DIR="$out/bad-compose" pnpm exec tsx scripts/fork-onecli-filter-setup.ts 2>&1 || true)"
  check "a wildcard in GATEWAY_SKIP_VERIFY_HOSTS stops setup" "$r" 'Failed: .*wildcard "\*\.home\.lan"'
  printf 'services:\n  onecli:\n    environment:\n      GATEWAY_DANGER_ACCEPT_INVALID_CERTS: "1"\n' > "$out/bad-compose/docker-compose.override.yml"
  r="$(cd "$repo" && NANOCLAW_ONECLI_COMPOSE_DIR="$out/bad-compose" pnpm exec tsx scripts/fork-onecli-filter-setup.ts 2>&1 || true)"
  check "GATEWAY_DANGER_ACCEPT_INVALID_CERTS stops setup" "$r" 'Failed: .*GATEWAY_DANGER_ACCEPT_INVALID_CERTS'
  check "and the front was left running as it was" "$(docker inspect oclf-front --format '{{.State.Running}}')" '^true$'

  echo
  echo "passed=$pass failed=$fail"
  [ "$fail" -eq 0 ]
}

down() {
  touch "$out/stop" 2>/dev/null || true
  sleep 2
  pkill -f "scripts/fork-onecli-filter/e2e/host.ts $out" 2>/dev/null || true
  for container in oclf-front oclf-mock oclf-onecli oclf-postgres $(docker ps -aq --filter name=oclf-agent-); do
    if exists "$container"; then docker rm -f -v "$container" >/dev/null; fi
  done
  for net in oclf-agents oclf-up oclf-lan; do
    if network "$net"; then docker network rm "$net" >/dev/null; fi
  done
  echo "down: containers and networks removed. The front image, $out and this checkout's data/ are left for you to remove."
}

case "${1:-}" in
  up) up ;;
  test) run_tests ;;
  down) down ;;
  *) echo "usage: $0 up|test|down" >&2; exit 2 ;;
esac
