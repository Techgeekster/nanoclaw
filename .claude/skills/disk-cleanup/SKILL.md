---
name: disk-cleanup
description: Free disk space on this NanoClaw install — old NanoClaw update snapshots, finished PawSavvy worker clones, and stale Docker build cache — then trim the Linux disk and say whether a compaction is due. Runs weekly on its own (systemd timer, report DMed by Ruby); use this skill to run it now, preview it, check the last report, or reinstall the timer. Triggers on "disk cleanup", "free up space", "disk is full", "C drive full", "clean up clones/snapshots".
---

# Disk cleanup

Fork-only (see `FORK-README.md`, section 7). Background: on 2026-12-12 the Windows C: drive filled up, Docker Desktop froze, and every agent stopped. Two things had piled up inside the WSL disk: snapshots that `/update-nanoclaw` leaves in `~/Code/.nanoclaw-updates` (20 to 70 GB each) and Ruby's worker clones in `groups/dm-with-tia/clones/` (1 to 2 GB each). Neither is cleaned up automatically, and the WSL disk file on C: never shrinks by itself.

## What it removes, and what it never touches

| Item | Removed when | Kept when |
|---|---|---|
| Update snapshot | finished (`phase: complete`) and not the newest, or the newest is over 14 days old | the update is not finished, or it is the newest and under 14 days old (rollback point) |
| Worker clone (every group's `clones/`) | nothing in it changed for 3 days, no uncommitted changes, no stash made on its own branch, no commits that exist only there | any check fails or can't be read; listed under "Kept" in the report |
| Docker | build cache older than 7 days, dangling images, and tagged images no container (running or stopped) uses that are older than `IMAGE_KEEP_DAYS` (default 7) | the agent images (`nanoclaw-agent-v2-*`), test-env Supabase images, images any container uses, volumes, containers |

Worktrees share one stash list with their repo, so a stash only keeps the clone it was made on (by branch name, or HEAD when detached). Worker clones are usually git worktrees whose `.git` points at the container path `/workspace/agent/...`; the script maps that to `groups/dm-with-tia/` to read them. Their commits live in the shared `repos/` checkout, so only uncommitted work could be lost, and that is checked. Never run a host-side `git worktree prune` in `repos/`: the host can't see the container paths, so it would drop every live worktree.

It never compacts the disk: that needs `wsl --shutdown`, which stops NanoClaw and every Claude session. The report says when one is due.

## Run it now

From the project root, preview first:

```bash
bash .claude/skills/disk-cleanup/scripts/disk-cleanup.sh --dry-run
```

Show the user the preview. Only with their clear yes, run it for real (add `--notify` to have Ruby DM the report):

```bash
bash .claude/skills/disk-cleanup/scripts/disk-cleanup.sh
```

`SNAPSHOT_KEEP_DAYS` and `CLONE_IDLE_DAYS` can be set as env vars to override the defaults for one run (dry runs only, unless the user asks).

## Last report and log

- Last report: `groups/dm-with-tia/disk-cleanup/last-report.md` (Ruby reads it from `/workspace/agent/disk-cleanup/`).
- History: `logs/disk-cleanup.log`.
- Timer status: `systemctl --user list-timers nanoclaw-disk-cleanup.timer`; last run's output: `journalctl --user -u nanoclaw-disk-cleanup.service -n 50`.

## When compaction is due

Tell the user to do this themselves, at a quiet time (it stops all agents and Claude sessions):

1. Quit Docker Desktop.
2. In an Administrator PowerShell: `wsl --shutdown`, then `diskpart /s C:\Users\TiaAI\compact-disks.txt` (the script compacts the Linux disk and Docker's disk).
3. Start Docker Desktop, reopen the terminal.

If `compact-disks.txt` is missing, recreate it: for each of `%LOCALAPPDATA%\wsl\{…}\ext4.vhdx` and `%LOCALAPPDATA%\Docker\wsl\disk\docker_data.vhdx`, the lines `select vdisk file="<path>"`, `attach vdisk readonly`, `compact vdisk`, `detach vdisk`, then `exit`. Use CRLF line endings.

## Install or reinstall the weekly timer

The unit files are in this skill's `systemd/` folder (Sunday 3 AM, `Persistent=true` so a missed run happens at next boot):

```bash
cp .claude/skills/disk-cleanup/systemd/nanoclaw-disk-cleanup.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now nanoclaw-disk-cleanup.timer
```

To stop it: `systemctl --user disable --now nanoclaw-disk-cleanup.timer`.
