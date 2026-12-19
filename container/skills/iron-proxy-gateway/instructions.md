# Credentials and egress

For any external-account connection, run `ncl groups connect --host <API hostname>`.
Show the exact connect_url and explain whether it opens an operator console or
OAuth consent. A handoff or request approval does not mean the account is connected.
Use the requested CLI or HTTP client, not a new MCP server or local credential login.
Only documented non-secret placeholders may be used in clients; real credentials
stay in the gateway. Verify a credentialed request before reporting success.

Model-traffic defaults derive from the active provider contract. Other app actions
retain approval. A bare 401/403 does not identify which policy or credential check
failed. Report the observed error without guessing; do not bypass TLS or the proxy.

Each agent has its own list of sites (fork). A site off that list either waits
for Tia to answer an approval card (Allow once, Always allow, Deny) or is refused
outright; scheduled tasks never wait for a card. For broad web research, ask Tia
for research mode: for a few hours your session can read public sites without
cards, but sites that hold a credential are blocked until it ends.
