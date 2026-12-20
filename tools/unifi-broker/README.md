# UniFi broker

A small program that runs on the agent machine (inside WSL) and holds the UDM's API key, so UniFi Manager never sees it. UniFi Manager can ask it for three things only:

- **status**: is it running, is it in dry-run, can it reach the UDM.
- **audit**: show the log of what it was asked and what it did.
- **quarantine**: create one new block rule ("object") on the UDM that turns off internet for one device.

It cannot unblock, edit, switch off or remove anything. Releasing a device is always you, in the UniFi app (step 12).

Words used below:
- **socket**: a special file that two programs on the same machine use to talk. NanoClaw talks to the broker through `/run/unifi-broker/broker.sock`.
- **dry-run**: the broker goes through every check and logs what it *would* do, but changes nothing on the UDM.
- **fingerprint**: a short code that identifies the UDM's certificate. The broker refuses to talk to anything with a different one, so nobody can pretend to be your router.

Names to confirm first (placeholders, change them if you like):
- broker user: `unifi-broker`
- shared group: `nanoclaw-unifi` (it has **no members**. Only the NanoClaw service is given it, through `SupplementaryGroups=` in its unit; it controls who may use the socket)
- NanoClaw runs as the same login user as everything else (`loginuser`), as a systemd *system* unit that adds the shared group to the running service only. A user unit can't add groups, which is why it must be a system unit.

**Who can really ask for a quarantine.** Each request carries a `caller` naming which agent it is for. *Which agent* asked is *attribution, not authentication*: it is NanoClaw's word, because only NanoClaw knows, so the broker records it as given, and anything that can connect to the socket could write any `caller` it likes. What the broker can honestly record is that the request came through the socket, and the socket is the real gate: its mode is 0660, so only a process that holds the socket's group can connect. The broker is a Node program and cannot ask the kernel who is on the other end, so it relies on that group, not on kernel-reported caller identity. In practice:
- The shared group has no members. Nobody, including `loginuser`, is added to it with `usermod`; only the running NanoClaw service holds it, through `SupplementaryGroups=nanoclaw-unifi` in its unit. Other programs run by `loginuser` (Claude Code, workers, project code) can't get the group without the sudo password, and with `kernel.yama.ptrace_scope=1` they can't attach to the running service to borrow it.
- Keep the group empty: if `getent group nanoclaw-unifi` ever lists a member, remove them.

**The limit of this protection.** The socket group stops stray programs and accidents, not someone who controls the `loginuser` login. `loginuser` owns the NanoClaw code and is in the `docker` group, and that group is effectively root: anyone who can start containers can read the API key whatever the file permissions say, and could also edit NanoClaw's code or unit. The owner has accepted this limit.

**Design: NanoClaw stays under the existing login user, and the socket group is granted only through the NanoClaw unit's `SupplementaryGroups=` (no dedicated account).** The kernel enforces the group: only the running NanoClaw service holds it, so a request that arrives at the socket came through NanoClaw, and the audit log can say so. It guards against accidents and stray programs, not against someone who already controls the `loginuser` login (docker group, `onecli`). Agents reach the broker only through `ncl unifi`, which checks who is asking, but that check is NanoClaw's own. What still limits the damage: the never-touch list, the 3-per-24-hours cap, the 60-second gap, and that a quarantine can be released in UniFi.

Every command below runs in your WSL terminal. Commands starting with `sudo` will ask for your Linux password.

## 1. Check systemd and Node

WSL needs systemd switched on to run services.

```
systemctl --version
node --version
```

The first should print a version (if it says systemd is not running, add `[boot]` and `systemd=true` to `/etc/wsl.conf`, then run `wsl --shutdown` from Windows and reopen WSL). The second must be v22 or newer.

Then see where Node lives:

```
command -v node
```

If this prints a path inside your home folder (for example `~/.nvm/...`, which is the case on this machine), the service can't use it: the service is not allowed to see home folders (`ProtectHome`). Step 2 copies that one Node program to `/opt/unifi-broker/node`, which the service file uses. (Alternative: install Node 22 system-wide, for example from NodeSource, and set `ExecStart=` to its path.) After a Node upgrade, repeat the copy in step 2.

## 2. Copy the program into place

From this folder:

```
sudo mkdir -p /opt/unifi-broker
sudo cp -r src package.json /opt/unifi-broker/
sudo install -m 755 "$(command -v node)" /opt/unifi-broker/node
```

`ExecStart` in the service file points at `/opt/unifi-broker/src/main.mjs`. That path is a placeholder: if you put it somewhere else, edit the service file to match.

## 3. Create the user, group and folders

This makes the shared group (with no members), a private group just for the broker, a locked-down user that can't log in, and the config folder. The broker's own group is created explicitly, because not every system makes a same-named group for a new user.

```
sudo groupadd --system nanoclaw-unifi
sudo groupadd --system unifi-broker
sudo useradd --system --no-create-home --shell /usr/sbin/nologin --gid unifi-broker unifi-broker
getent group unifi-broker nanoclaw-unifi
```

The last command should print two lines, one per group; `nanoclaw-unifi` should show no members after the last colon (if `groupadd` said a group already exists, that's fine as long as it shows up here). If `loginuser` was added to `nanoclaw-unifi` following an earlier version of these instructions, remove it: `sudo gpasswd -d loginuser nanoclaw-unifi`. Also check that `sysctl kernel.yama.ptrace_scope` prints `1` or higher.

**A new group only reaches a running service when the service restarts.** NanoClaw must run as a systemd *system* unit with `User=loginuser` (the existing login user) and `SupplementaryGroups=nanoclaw-unifi` in its `[Service]` section (the host owner sets this up at install time; a user unit can't add groups). After the broker is installed (step 8), restart NanoClaw the way the migration runbook says, then check that the running process, not just the account, holds the group:

```
grep Groups /proc/$(systemctl show -p MainPID --value nanoclaw)/status
```

`nanoclaw` here is the service name from the runbook; use the real one if it differs. The number for `nanoclaw-unifi` (see `getent group nanoclaw-unifi`) must appear in that list. `id` is not enough, because it shows configured groups, not the ones the running process holds. If NanoClaw was not restarted, it will fail to connect and report `broker_down`. Ask the owner before restarting it, since it stops every agent briefly.

Then the config folder:

```
sudo install -d -m 700 -o unifi-broker -g unifi-broker /etc/unifi-broker
```

The log folder (`/var/log/unifi-broker`) and socket folder (`/run/unifi-broker`) are created by systemd when the service starts.

## 4. Create the API key file, without the key touching chat or your shell history

First an empty file only the broker user can read:

```
sudo install -m 600 -o unifi-broker -g unifi-broker /dev/null /etc/unifi-broker/api-key
```

Then the next command shows a prompt, `Paste the API key, then press Enter:`. Paste the key there (nothing appears as you paste; that's on purpose) and press Enter. Run `sudo -v` first so a password prompt doesn't get mixed up with it:

```
sudo -v
read -rsp 'Paste the API key, then press Enter: ' KEY; echo; printf '%s\n' "$KEY" | sudo tee /etc/unifi-broker/api-key >/dev/null; unset KEY
```

Why this way: the key goes into a shell variable, so it's never typed on the command line. That keeps it out of your shell history and out of the process list (`ps`), which other users can see. `printf` is built into the shell, so the key isn't passed to a separate program either.

If you copied the key on Windows, **Windows clipboard history may keep a copy**. Press Windows key + V, find the key and delete it (or "Clear all"), and copy something harmless afterwards.

Check the permissions say `-rw-------` and the owner is `unifi-broker`:

```
sudo ls -l /etc/unifi-broker/api-key
```

The broker refuses to start if this file is readable by anyone but its owner. Never paste the key into a chat, including with any agent.

## 5. Get the UDM certificate fingerprint

Do this at home, on your own network:

```
openssl s_client -connect 192.168.0.1:443 </dev/null 2>/dev/null | openssl x509 -noout -fingerprint -sha256
```

It prints `sha256 Fingerprint=AB:CD:...` (32 pairs). Copy everything after the `=`. If the UDM gets a new certificate later (some firmware updates do this), the broker will refuse with `udm_cert_changed` until you repeat this step and update the config.

## 6. Write the config

```
sudo cp config.example.json /etc/unifi-broker/config.json
sudoedit /etc/unifi-broker/config.json
```

Change:
- `socket_group` to `nanoclaw-unifi`
- `udm_cert_sha256` to the fingerprint from step 5
- `udm_base_url` stays an **IP address** such as `https://192.168.0.1`, never a name like `https://unifi.local`: the service file only lets the broker talk to that one address, which also blocks DNS (the name lookup), so a name would never resolve
- leave `"dry_run": true` for now

Then make it readable by the broker only:

```
sudo chown unifi-broker:unifi-broker /etc/unifi-broker/config.json
sudo chmod 600 /etc/unifi-broker/config.json
```

(The service can't change files in `/etc` even though it owns them: the service file makes the whole system read-only for it, apart from its log folder.)

Any unknown or missing setting stops the broker from starting, with a message saying which one.

## 7. Write the never-touch list

Devices on this list are never quarantined, whatever happens. One MAC address per line, a `#` and a name after it:

```
sudoedit /etc/unifi-broker/never-touch.txt
```

```
# Never quarantine these
02:00:00:00:00:aa  # the agent machine
xx:xx:xx:xx:xx:xx  # The owner's phone
xx:xx:xx:xx:xx:xx  # The owner's laptop
xx:xx:xx:xx:xx:xx  # Another household member's devices
```

Replace the `xx` lines with the real addresses (UniFi app, client list, each device's MAC). Remove placeholder lines you don't fill in: a malformed line makes the broker refuse **all** quarantines until it's fixed. So does a file with no addresses in it at all (empty, or only comments), because that's almost certainly a mistake. UniFi gear (the UDM, switches, access points) is protected automatically. Then:

```
sudo chown unifi-broker:unifi-broker /etc/unifi-broker/never-touch.txt
sudo chmod 600 /etc/unifi-broker/never-touch.txt
```

The broker re-reads this file on every request, so edits take effect without a restart.

## 8. Install the service and start it (dry-run)

Edit `systemd/unifi-broker.service`:
- replace both `CHANGE_ME_shared_group` with `nanoclaw-unifi`
- `ExecStart=` already points at `/opt/unifi-broker/node` (the copy from step 2); only change it if you installed Node system-wide instead
- if your UDM is not at `192.168.0.1`, change `IPAddressAllow=` to its address (this line lets the broker reach the UDM and nothing else on the network)

Then:

```
sudo cp systemd/unifi-broker.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now unifi-broker
systemctl status unifi-broker
```

`status` should say `active (running)`. To see its messages:

```
journalctl -u unifi-broker -n 50
```

Then ask UniFi Manager to run `status`. It should come back with `dry_run: true` and `gateway_reachable: true`.

**If it stopped with a setup error.** Problems a restart can't fix (a bad config, key file permissions, the audit log or the socket) make the broker exit with status 2, and the service file tells systemd not to restart it then (`RestartPreventExitStatus=2`), so it doesn't loop. `journalctl -u unifi-broker -n 20` shows the reason. After fixing it, clear systemd's failed state and start it again:

```
sudo systemctl reset-failed unifi-broker
sudo systemctl start unifi-broker
```

Use the same `reset-failed` command if systemd ever says the service was restarted "too quickly" and gave up.

**If it won't start under WSL.** All the lockdown lines in the service file are believed to work under WSL2's systemd, but they couldn't be tested there. If `systemctl status` shows it failing and `journalctl` mentions one of these, they are optional: put a `#` in front of that one line, run `sudo systemctl daemon-reload`, and start it again. In rough order of likelihood:
- `SystemCallFilter=@system-service` (and the `SystemCallErrorNumber` line under it)
- `ProtectProc=invisible`
- `MemoryMax=256M`
- `IPAddressDeny=any` and `IPAddressAllow=...` (if this is the one, `gateway_reachable` will be false rather than the service failing)
- `PrivateDevices=yes`, `ProtectClock=yes`, `ProtectHostname=yes`

Tell UniFi Manager which one you removed, so it's written down. Don't remove `User=`, `Group=`, `NoNewPrivileges`, `ProtectSystem` or `ProtectHome`.

The socket folder must be private: the broker refuses to start if the socket's folder is writable by group or others, is a shared temporary folder (like `/tmp`), or belongs to another user. The default `/run/unifi-broker` (made by systemd) is fine.

## 9. Try a dry-run quarantine

Ask UniFi Manager for a dry-run quarantine of some harmless device. Nothing changes on the UDM; the audit log (step 13) shows `dry_run` with the name of the object it would have created.

## 10. Switch to real writes (only when you're ready)

**Do not do this yet.** Real quarantines stay off until the NanoClaw unit change is done and a dry run against the real UDM has passed.

```
sudoedit /etc/unifi-broker/config.json
```

Set `"dry_run": false`, save, then:

```
sudo systemctl restart unifi-broker
```

Ask UniFi Manager for `status`: it should now say `dry_run: false`. Limits still apply: at most 3 real writes per 24 hours, at least 60 seconds apart, and at most 20 broker-made objects on the UDM (all adjustable in the config). Every real attempt counts, including ones that failed or where the UDM didn't answer: failed or unreachable real attempts still count against the daily limit, because the broker can't always tell whether the UDM acted on them.

These limits are counted from the audit log. **If you move the audit log aside (or delete it) and restart, the count starts again from zero**: the 3-per-day and 60-second limits reset, and any `unknown` transactions (see step 13) are no longer shown by `audit`. Keep the old file, and check the UniFi app for any `unknown` ones before you start fresh.

Real writes are also refused when:
- the audit log's hash chain was already broken when the broker started (`status` shows `audit_chain_ok: false`, `real_writes_refused: true` and a warning). Dry runs still work.
- the audit log was changed, moved, replaced or removed while the broker was running. From then on the broker writes **nothing** more to it until restarted, so dry runs and refusals can't be recorded either: dry runs return an error, and `status` says so. Look at the log, keep a copy, then move it aside and restart the broker to start a fresh one (and read the paragraph above about limits resetting).
- the request waited too long (more than 20 seconds since it arrived) or UniFi Manager's side gave up before the write started (`request_stale`). Nothing was changed; it can ask again.
- more than 5 quarantine requests are already waiting (`busy`).

A dry run is never refused for the rate limit (it doesn't write anything), but it is refused if its own audit line can't be written.

To go back to dry-run, set it to `true` and restart the same way.

## 11. What a quarantine creates

One object named like `Q-aa-bb-cc-dd-ee-ff-20261219T2040` (the device MAC and the local date and time) with "turn off internet, always" for that one device. The UDM turns it into three block rules automatically. The broker checks those exist; if it can't confirm them it says so and asks you to look in the UniFi app.

## 12. Release a device

The broker can't do this, on purpose. In the UniFi Network app, find the object whose name starts with `Q-` and has the device's MAC (search for `Q-`), and delete it. Internet comes back for that device within a few seconds. Deleting old `Q-` objects also frees room under the 20-object cap.

## 13. Read the audit log

Every quarantine request is logged (dry runs, real writes and refusals), and so is every refused request of any kind, one line each. Successful `status` and `audit` reads are **not** logged: they change nothing, and logging them would bury the lines that matter. Refusals are capped at 20 lines a minute; past that, the broker counts them and writes one summary line for that minute ("N more refused requests ... were not logged one by one"), so a misbehaving client can't fill the disk.

```
sudo tail -n 20 /var/log/unifi-broker/audit.jsonl
```

**Never set up logrotate (or any other rotation or cleanup) on this file.** The broker notices the file being moved, replaced or trimmed, stops writing to it and refuses real writes until restarted, and the rate limits are counted from it.

Each line has: `ts` (time), `caller` (who asked: `agent:<folder>` such as `agent:unifi-manager`, `host` for NanoClaw itself, or `invalid`), `mac`, `reason`, `phase`, `result` and `detail`. Results you'll see:
- `dry_run`: would have created an object, didn't.
- `created`: created and checked.
- `unverified`: created, but the check didn't find all three block rules; look in the UniFi app.
- `already_quarantined`: the device was already blocked; nothing new created.
- `refused`: a check said no; `detail` says which one (for example `never_touch`).
- `failed`: nothing was created. Either the UDM clearly said no, or the broker never got as far as sending the request (couldn't connect, wrong certificate, key refused).
- `unknown`: the broker sent (or was sending) the create request but didn't get a clear answer: it crashed, the connection dropped, the UDM timed out, or the UDM reported an internal error. The object may or may not exist: check the UniFi app before trying again.
- `torn_line_ignored`: the line just before this one is incomplete (the broker crashed or the disk filled up mid-line). The broker closes it off and writes this marker so the chain still checks out; `status` then shows `audit_torn_line_ignored: true` and a note. Only one such line per file is accepted; a second one counts as damage.

Garbage that never became a proper request (not JSON, too big, too slow) isn't written to the audit log; it goes to the service's messages (`journalctl -u unifi-broker`), with repeats limited.

Each line also carries a fingerprint (hash) of the line before it (`prev` and `hash`). This detects accidental damage and naive edits, but it is not tamper-proof: someone who can write the log file can rebuild the chain so it looks fine. For that reason the broker also writes the hash of every "about to create" and "result" line to its service messages, which journald keeps where the broker can't rewrite them. That journald copy is a second record, not a complete one: it holds only the hashes (plus the transaction id and result), not the lines themselves, and it is only as safe as journald is (anyone with root can still change both). It lets you check that the "about to create" and "result" lines in the file are the ones the broker wrote. To compare:

```
journalctl -u unifi-broker | grep 'audit intent'
```

If the chain is broken or the file changed, `status` shows `audit_chain_ok: false` and a warning, and real writes are refused until it's sorted out.

## 14. Stop or remove it

```
sudo systemctl disable --now unifi-broker
```

This stops it. Objects it already created stay on the UDM until you delete them in the app.

## For developers

- Node 22, no dependencies. Run the tests with `node --test` in this folder (they need `openssl` to make a throwaway certificate for a fake UDM on localhost). Run them from a clone outside `/tmp`: the tests create their scratch folders inside the project, and the broker refuses a socket folder inside a shared temporary directory, so a clone under `/tmp` fails its own safety check (9 socket and lifecycle tests).
- Code: `src/udm-client.mjs` (the only code that talks to the UDM: allowlisted reads plus one create), `src/server.mjs` (socket and request flow), `src/guards.mjs`, `src/audit.mjs`, `src/config.mjs`, `src/main.mjs`.
- Wire format: one JSON line in, one JSON line out, per connection. See the NanoClaw wire contract.
- A client must not half-close the socket (send FIN, for example `socket.end()` right after writing the request) before it has read the reply. The broker treats a FIN as "the caller went away" and refuses every *real* write with `request_stale`. Status, audit and dry runs still answer normally, so **testing with dry runs alone will not reveal this mistake**: a client that half-closes looks fine until the first real write. NanoClaw never half-closes, and this is how a client that gave up after its timeout is noticed.
- Limits: 16 connections at once; 5 seconds total (from connect) to send the request line; 8 KiB per request; requests older than 4 seconds never reach the intent line; at most 5 quarantines waiting behind the one in progress. After the reply is sent the broker closes the connection within 2 seconds whether or not the client has, and no connection lives longer than 70 seconds, so idle clients can't hold the 16 slots.
- Refused requests are audited at most 20 a minute (the rest are summarised in one line per minute); successful status and audit reads are not audited.
