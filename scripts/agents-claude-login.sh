#!/usr/bin/env bash
# Agents' claude.ai login, for Claude connectors (Artifacts, Docs) in agent containers.
#
#   bash scripts/agents-claude-login.sh            sign in (browser), push the token to OneCLI, check it
#   bash scripts/agents-claude-login.sh --refresh  no sign-in: refresh the token if needed and push it
#                                                  (the hourly timer runs this; it is silent on failure)
#
# The login lives in its own config dir (~/.claude-agents), never Tia's own ~/.claude: a refresh rotates
# the refresh token, so sharing one login would log the other side out. The token goes from that file
# straight into OneCLI and is never printed. The agents' model access keeps its own long-lived token, so
# a lapsed login here only switches off connectors.
set -euo pipefail
CONFIG=${AGENTS_CLAUDE_CONFIG:-$HOME/.claude-agents}
IDS=$HOME/.config/nanoclaw   # one OneCLI secret id file per connector address (below)
# name|id file|host|path ("" = every path). Claude Code reaches claude.ai connectors through all four.
TARGETS="Claude connector proxy (agents login)|agents-claude-proxy.id|mcp-proxy.anthropic.com|
Claude connectors list (agents login)|agents-claude-connectors-list.id|api.anthropic.com|/v1/mcp_servers*
Claude account API (agents login)|agents-claude-account.id|api.anthropic.com|/api/*
Claude connectors (agents login)|agents-claude-connectors.id|api.anthropic.com|/v1/pages/*"
LOG=$HOME/Code/nanoclaw-v2/logs/agents-claude-login.log
mkdir -p "$IDS" "$(dirname "$LOG")"
log() { echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }

token() { python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['claudeAiOauth']['accessToken'])" "$CONFIG/.credentials.json"; }
scopes_ok() { python3 -c "import json,sys;s=json.load(open(sys.argv[1]))['claudeAiOauth'].get('scopes',[]);sys.exit(0 if 'user:mcp_servers' in s else 1)" "$CONFIG/.credentials.json"; }

push() { # update each OneCLI secret, creating any that is missing (new ones still need an agent grant)
  local t name file host path id; t=$(token)
  while IFS='|' read -r name file host path; do
    if [ -s "$IDS/$file" ]; then
      onecli secrets update --id "$(cat "$IDS/$file")" --value "$t" >/dev/null
    else
      id=$(onecli secrets create --name "$name" --type generic --value "$t" --host-pattern "$host" ${path:+--path-pattern "$path"} \
        --header-name Authorization --value-format 'Bearer {value}' | python3 -c "import json,sys;print(json.load(sys.stdin)['id'])")
      echo "$id" > "$IDS/$file"
      echo "Created OneCLI secret '$name'. Grant it to Ruby and Pawsie: onecli agents grants attach-secret --id <agent> --secret-id $id"
    fi
  done <<< "$TARGETS"
}

check() { # 200 = the token reaches the connector API
  curl -s -o /dev/null -w '%{http_code}' "https://api.anthropic.com/v1/mcp_servers?limit=1" \
    -H "Authorization: Bearer $(token)" -H "anthropic-beta: mcp-servers-2025-12-04" -H "anthropic-version: 2023-06-01"
}

if [ "${1:-}" = "--refresh" ]; then
  # Starting the CLI refreshes an expiring token; the cheapest call that does that.
  if CLAUDE_CONFIG_DIR=$CONFIG timeout 120 claude -p "ok" --model haiku >/dev/null 2>&1 && [ "$(check)" = 200 ]; then
    push && log "refresh ok" || log "refresh: push to OneCLI failed"
  else
    log "refresh failed: the login has lapsed; run bash scripts/agents-claude-login.sh"
  fi
  exit 0
fi

CLAUDE_CONFIG_DIR=$CONFIG claude auth login
scopes_ok || { echo "This login has no connector access (scope user:mcp_servers). Sign in with your claude.ai account, not an API key."; exit 1; }
[ "$(check)" = 200 ] || { echo "The new login can't reach the connector API. Nothing was changed in OneCLI."; exit 1; }
push
log "login ok"
echo "Agents' Claude connectors: working."
