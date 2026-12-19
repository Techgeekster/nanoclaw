#!/usr/bin/env bash
# Fork (FORK-README "Egress filter in front of OneCLI", "After a WSL or Docker
# restart"): make sure the egress front is up before the NanoClaw host starts.
#
# Why: after a WSL or Docker Desktop restart, Docker can start the front
# (restart policy unless-stopped) before WSL's filesystem is ready. The bind
# mount comes up empty, the front cannot read /etc/nanoclaw-front/front.json,
# and it crash-loops. Every agent loses internet until it is recreated.
#
# Runs as ExecStartPre of the host's systemd unit. It does nothing when the
# front is healthy, so an ordinary host restart has no egress blip. Otherwise:
# restart the container (the mount is re-read), and if that does not help,
# rerun scripts/fork-onecli-filter-setup.ts, which recreates it.
# Never fails the host start: the host's own availability check refuses
# sessions if the front is still down. Prints no secrets.
set -u
cd "$(dirname "$0")/.." || exit 0
NAME="${NANOCLAW_ONECLI_FILTER_CONTAINER:-nanoclaw-egress-front-$(source setup/lib/install-slug.sh && _nanoclaw_install_slug)}"
log() { echo "[egress-front-ensure] $*"; }

# Wait up to 60 s for Docker itself (Docker Desktop may still be starting).
for _ in $(seq 1 30); do docker info >/dev/null 2>&1 && break; sleep 2; done
docker info >/dev/null 2>&1 || { log "Docker is not answering; leaving the front alone"; exit 0; }

# Healthy = running, and still the same run 5 s later (not crash-looping).
healthy() {
  local a b
  a=$(docker inspect -f '{{.State.Status}} {{.State.StartedAt}}' "$NAME" 2>/dev/null) || return 1
  [[ $a == running* ]] || return 1
  sleep 5
  b=$(docker inspect -f '{{.State.Status}} {{.State.StartedAt}}' "$NAME" 2>/dev/null) || return 1
  [[ $a == "$b" ]]
}

if healthy; then log "front $NAME is up"; exit 0; fi

if docker inspect "$NAME" >/dev/null 2>&1; then
  log "front $NAME is not healthy; restarting it"
  docker restart "$NAME" >/dev/null 2>&1
  if healthy; then log "front $NAME is up after a restart"; exit 0; fi
fi

log "recreating front $NAME with fork-onecli-filter-setup.ts"
NODE_BIN=$(sed -n 's|^ExecStart=\(\S*\)/node .*|\1|p' "$HOME/.config/systemd/user/$(source setup/lib/install-slug.sh && systemd_unit).service" 2>/dev/null)
[ -n "$NODE_BIN" ] && export PATH="$NODE_BIN:$PATH"
pnpm exec tsx scripts/fork-onecli-filter-setup.ts 2>&1 | sed 's/^/[egress-front-ensure] /'
if healthy; then log "front $NAME is up after recreate"; else log "front $NAME is STILL down: see docker logs $NAME"; fi
exit 0
