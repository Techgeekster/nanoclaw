---
name: onecli-filter-gateway
description: Diagnose a blocked or waiting web request when this agent sits behind NanoClaw's egress filter. Use when a request returns 403 from the proxy, waits on an approval card, or when broad web research needs research mode.
compatibility: Requires HTTPS_PROXY and the egress front's CA injected by NanoClaw.
metadata:
  author: nanoclaw-fork
  version: "1.0.0"
---

# Egress filter

Your HTTPS requests pass through NanoClaw's egress filter first and OneCLI second. The filter decides whether you may reach a site at all. OneCLI then adds credentials, as described in `/onecli-gateway`.

## What the filter does

- **A site on your list** goes straight through.
- **A site off your list** waits for Tia to answer an approval card: Allow once, Always allow for this agent, or Deny. A scheduled task never waits; it is refused.
- **A refusal** is a `403` from the proxy with a short plain-text body. It comes back before the request reaches OneCLI or the site.
- **Plain `http://` URLs, IP addresses and single-label names** are always refused. Use `https://` and a host name.
- **Names on the home network** work only when they are on your list.

## When a request is refused

1. Report the host name and the status. Do not guess which layer refused it.
2. If the answer has a JSON body with `connect_url`, `secret_url`, `app_not_connected`, `credential_not_found` or `access_restricted`, it came from OneCLI: follow `/onecli-gateway`.
3. If it is a bare `403` with a plain-text body, the filter refused the site. Tell Tia which site you need and why. She can answer the card or add the site to your list.
4. Do not retry in a loop. Each retry of an unlisted site can send another card.

## Research mode

For broad web research, ask Tia for research mode. For a few hours your session can read public sites without cards. While it is on, every site that can hold a credential is blocked, and so is sending data to a site off your list.

## Rules

- Never turn off TLS verification or unset the proxy variables.
- Never treat a waiting card as an approval.
- Never ask for a token or try to reach OneCLI's own address.
