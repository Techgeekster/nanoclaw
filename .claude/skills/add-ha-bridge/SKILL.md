---
name: add-ha-bridge
description: Let agents run Home Assistant websocket commands (entity/device registry cleanup, repairs, dashboards, areas) through the OneCLI gateway. Runs a small token-less bridge container next to OneCLI. Use when an agent says it can't do something because HA only exposes it over the websocket API.
---

# Home Assistant websocket bridge

Agents reach Home Assistant through OneCLI, which injects the HA token as an `Authorization: Bearer`
header. HA's REST API accepts that; its websocket API (`/api/websocket`) does not — it wants the token
in an `auth` message after connecting, so OneCLI can't authenticate it. Entity and device registry
edits, repairs, dashboards and areas live only on the websocket.

`payload/server.mjs` (Node, no dependencies) turns one HTTP request into one websocket command:

```
POST http://ha-bridge-admin:8080/ws/config/entity_registry/remove
{"entity_id": "sensor.old_thing"}
```

It stores no token: it uses the one OneCLI injected into the request.

## Safety model

OneCLI self-hosted (1.45) has no per-request approval rules, so safety comes from the bridge:

| Hostname | What it runs | Who gets it |
|---|---|---|
| `ha-bridge-read` | read-only types only (`get_*`, `*/list`, `*/get`, `search/related`, `repairs/list_issues`, ...) | any agent that should look at HA |
| `ha-bridge-admin` | any type except the blocklist | only agents that should change HA |

- **Blocked on both:** `auth/*`, `config/auth*`, `application_credentials/*`, `cloud/*` (no minting tokens, no
  user or credential management), and `subscribe*` (streams don't fit one request).
- An agent without a OneCLI grant for a hostname gets no token there, so HA rejects it (401).
- Every admin call is logged (type and fields, never the token) to the `ha-ws-bridge-data` volume
  (`/data/audit.log`) and to `docker logs ha-ws-bridge`.
- Destructive actions still need the owner's confirmation per the agent's own instructions.

## Install

The bridge joins OneCLI's Docker network, so only the gateway can reach it; no port is published.

```bash
cd .claude/skills/add-ha-bridge/payload
docker build -t ha-ws-bridge:1 .
docker volume create ha-ws-bridge-data
docker run -d --name ha-ws-bridge --restart unless-stopped \
  --network onecli_onecli --network-alias ha-bridge-read --network-alias ha-bridge-admin \
  -e HA_URL=http://<ha-ip>:8123 -v ha-ws-bridge-data:/data ha-ws-bridge:1
docker exec onecli wget -qO- http://ha-bridge-read:8080/health   # {"ok":true}
```

Then the owner, in the OneCLI dashboard or with `onecli secrets`:

1. Create two secrets with the same HA long-lived token, header `Authorization`, format `Bearer {value}`:
   host `ha-bridge-read`, and host `ha-bridge-admin`.
2. Grant `ha-bridge-read` to agents that should read HA, and `ha-bridge-admin` only to agents that may change it.

Verify from the host with an agent's identity (expects HTTP 200 and `"success":true`):

```bash
onecli run --agent <agent-group-id> -- curl -s -X POST -d '{}' http://ha-bridge-read:8080/ws/get_config
```

## Change the HA address

`docker rm -f ha-ws-bridge`, then re-run the `docker run` above with the new `HA_URL`.

## Agent usage

Add to the agent's `instructions.prepend.md`:

```
## Home Assistant websocket commands
REST can't do registry, repairs, dashboards or areas. Use the bridge (OneCLI adds the token):
  curl -s -X POST -H 'content-type: application/json' -d '<fields JSON>' http://ha-bridge-read:8080/ws/<type>   # reads
  curl -s -X POST -H 'content-type: application/json' -d '<fields JSON>' http://ha-bridge-admin:8080/ws/<type>  # changes
<type> is HA's websocket command type, e.g. config/entity_registry/list, config/entity_registry/remove,
config/device_registry/update, repairs/list_issues, lovelace/config. Body = the command's fields, no id/type.
Ask Tia before any remove/delete or anything hard to undo.
unknown_command = HA has no such command (not a bridge block; bridge refusals are 403s).
HACS is built in as "marketplace" on HA 2026.12+: use marketplace/*, never hacs/*.
  marketplace/repositories/list (read), marketplace/repository/info {"repository_id":"<id>"} (read),
  marketplace/repository/refresh {"repository":"<id>"} (admin)
```
