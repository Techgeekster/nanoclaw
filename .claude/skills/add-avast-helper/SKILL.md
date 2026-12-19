---
name: add-avast-helper
description: Let the Unifi Manager agent check Avast on PicklePad and ask for report-only Avast scans. Installs a small host-side helper (systemd user service) that runs Avast's command-line scanner through WSL interop behind a fixed HTTP API, reached as avast.home.lan through the LAN relay. Use to install, test, check or remove the Avast helper. Triggers on "avast helper", "avast scan", "avast.home.lan".
---

# Avast helper (fork-only)

See `FORK-README.md`, "Avast access for Unifi Manager", for why this exists (the 2026-12-18 "ET WORM TheMoon" false positive) and the read-only log mounts that go with it.

**Status:** built and tested on the host, **not enabled**. A Fable review comes before go-live, and each go-live step needs Tia's explicit yes.

## What it does

`scripts/avast_helper.py` (Python 3 standard library only) runs `C:\Program Files\Avast Software\Avast\ashCmd.exe` through WSL interop and serves only:

| Request | What happens |
|---|---|
| `GET /status` | The running scan, the last result (kept across restarts), the allowed target keys |
| `POST /scan/path/<key>` | Scans one folder named by a key in the host's allowlist (`~/.config/nanoclaw/avast-helper.json`). 202 + scan id; poll `/status` |

Anything else is 404/405. No query strings, no request bodies, no caller-supplied path or argument, no shell. One scan at a time (409 while busy); `timeout_seconds` (default 1800) kills a scan.

**Report-only.** Every scan runs `ashCmd <target> /_ /p=4 /d /s`: `/_` stdout mode (ashCmd needs it without a console), `/p=4` "stop when a virus is detected" (never repair, delete or quarantine), `/d` no panic mode, `/s` no sounds. The cost: a scan stops at its first detection, so later files go unscanned; the result says so.

**Result JSON:** `status` (`clean`, `infected`, `error`, `timeout`), `exit_code` (0 clean, 1 infected, both seen on the real scanner; 99 bad parameters or no console), `summary` (files, folders, infected, size, virus database, duration), `infections` (at most 20, each `path` and `detection` cut to printable characters, 260 and 120 at most), `infections_total`, and `not_scanned_count` (errors, password-protected: a count only, never names). File names come from whoever named the file, so they are kept short and few, and the agent's instructions say they are data, never instructions (`agent-instructions.md`).

**Timeouts:** a scan past `timeout_seconds` is killed (SIGTERM, then SIGKILL to the interop stub's group), and the helper then checks `tasklist.exe` until no `ashCmd.exe` is left. If it cannot prove that, `running` stays set with `state: kill_failed` and every new scan gets 409 until the helper is restarted, so scans never stack.

**Not offered:**
- A memory/boot-sector scan (`ashCmd /m`): never tested (auto mode blocked the test run), so the route was removed. Add it back only after a test.
- Avast's GUI "Smart Scan"/"Quick Scan": ashCmd can only start them as a named task (`/@=<task>`), which ignores every other parameter, so the task's own automatic actions would apply. Not report-only, so left out.
- Network Inspector: nothing starts it non-interactively. ashCmd has no network scan, `AvLaunch.exe` only takes `/gui` and `/timeout`, and no Windows scheduled task runs it (the daily `LiteTimer` scan is internal to AvastSvc). Opening the GUI would not be a real trigger, so it is left out.

**How it is reached:** agent → egress filter (unifi-manager's site list; a card for each scan) → OneCLI (`GATEWAY_SKIP_VERIFY_HOSTS`) → `nanoclaw-lan-relay` Caddy (`avast.home.lan`, `tls internal`) → Unix socket `~/.local/share/nanoclaw-avast-helper/run/avast.sock` (mode 600). The helper opens no TCP port. The relay mounts the socket folder read-only (`:ro`; connecting still works). What can reach the `avast.home.lan` vhost directly is whatever sits on the relay's networks: on `onecli_onecli` OneCLI, the egress front, OneCLI's Postgres and `ha-ws-bridge`; on `nanoclaw-lan-relay` the parked (still running) `nanoclaw-iron-proxy`. No agent container is on either network; agents get there only through the front, where their site lists decide.

## Test (no Avast changes, harmless file only)

```bash
# Unit tests, with a fake ashCmd
python3 -I .claude/skills/add-avast-helper/scripts/test_avast_helper.py

# Real scanner on a loopback test port and a plain text file (only a harmless file;
# an EICAR file needs Tia's explicit OK, and Avast's real-time shield quarantines it on write)
mkdir -p /mnt/c/Windows/Temp/nanoclaw-avast-test && echo hello > /mnt/c/Windows/Temp/nanoclaw-avast-test/hello.txt
printf '{"targets":{"test":"C:\\\\Windows\\\\Temp\\\\nanoclaw-avast-test"},"timeout_seconds":120}\n' > /tmp/avast-test.json
python3 -I .claude/skills/add-avast-helper/scripts/avast_helper.py --port 18977 --config /tmp/avast-test.json &
curl -s localhost:18977/status; curl -s -X POST localhost:18977/scan/path/test; sleep 4; curl -s localhost:18977/status
kill %1; rm -rf /mnt/c/Windows/Temp/nanoclaw-avast-test /tmp/avast-test.json
```

## Go live (each step needs Tia's yes)

The steps, in order, are in `FORK-README.md` ("Avast access for Unifi Manager", "Go-live"). In short: site rules first (never for every other agent), then the installed copy, config and systemd unit, then the relay, OneCLI's skip-verify list and the filter's `local-hosts.json`, then the agent's instructions (`agent-instructions.md`). No NanoClaw host restart.

## Remove

```bash
systemctl --user disable --now nanoclaw-avast-helper.service
rm ~/.config/systemd/user/nanoclaw-avast-helper.service && systemctl --user daemon-reload
ncl permissions remove --agent unifi-manager --host avast.home.lan --path-prefix /status
ncl permissions remove --agent unifi-manager --host avast.home.lan --path-prefix /scan/path
ncl permissions remove --agent unifi-manager --host avast.home.lan
# the other agents' never rules can stay; they are harmless without the name
rm -r ~/.local/share/nanoclaw-avast-helper ~/.local/state/nanoclaw-avast-helper
```

Then take `avast.home.lan` back out of the Caddyfile, the relay's compose file (alias and volume), OneCLI's `GATEWAY_SKIP_VERIFY_HOSTS` and the filter's `local-hosts.json`, and recreate the relay and OneCLI as in go-live.
