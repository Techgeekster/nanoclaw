Changes to `~/.local/share/nanoclaw-lan-relay/docker-compose.yml` for go-live:

1. Under `services.caddy.volumes`, add:

       - /home/tiaai/.local/share/nanoclaw-avast-helper/run:/run/avast-helper:ro

   (the folder, not the socket file, so a helper restart that recreates the socket is still seen; read-only, and connecting to the socket still works: tested 2026-12-19)

2. Add `avast.home.lan` to the alias list `&names` (used by both the `relay` and `onecli` networks).
