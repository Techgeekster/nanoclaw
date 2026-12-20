# Broker dry-run checklist (real UDM, no changes)

Pass = every item below is true. Nothing here writes to the UDM.
Do this only after the NanoClaw unit change and install steps 1-8 of the README.

1. `status` says `dry_run: true`, `audit_chain_ok: true`, `real_writes_refused` false, and the UDM is reachable (cert fingerprint matches).
2. Dry-run quarantine of a harmless device (not on the never-touch list): result `dry_run`, with the object name it would have created.
3. Dry-run of a never-touch device (the agent machine, a phone, a laptop): refused.
4. Dry-run of a UniFi switch/AP/gateway MAC: refused.
5. A malformed MAC: refused with `invalid_mac`.
6. `audit` shows the request lines from steps 2-5; the hash chain is intact.
7. Stop NanoClaw, then try to connect to the socket as the login user without the group: denied. (Confirms the socket group works.)
8. `ptrace_scope` is 1 or higher.
9. The UDM shows no new objects, and any pre-existing test objects are unchanged (those are the owner's to delete).

Only after all nine pass, and the owner says yes, set `dry_run` to false (README step 10).
