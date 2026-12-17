---
name: reset-test-accounts
description: Reset PawSavvy's dev database to a clean set of accounts for account testing. Deletes every sign-in account except Tia's own and the e2e accounts, together with everything those accounts own (businesses, clients, pets, bookings, sessions). Use when Tia asks to clear test accounts, refresh the database for account testing, or before a staging or dev sign-up test.
---

# Reset test accounts (PawSavvy dev)

Staging shares the dev Supabase database, so this cleans both dev and staging. **Never run it against production.** The production API is `pawsavvy-api`; this skill only ever uses `pawsavvy-api-dev`.

## Keep list

- Tia's account: `tia.dillman@gmail.com`
- Every e2e account. Read them fresh each time, because new ones get added: `git grep -ho "ruby-dev[a-z0-9-]*@pawsavvy.net" origin/dev -- e2e/support | sort -u`. As of 2026-12-17 these are `ruby-dev@`, `ruby-dev-2@`, `ruby-dev-onboarded@` and `ruby-dev-admin@`.

Anything else Tia names as keep is added to the list. Every other account goes: `+alias` manual-test accounts, worker screenshot accounts (`ruby-dev-shots*`), and so on.

## Steps

1. Build `KEEP_EMAILS` (comma-separated, lowercase) from the keep list.
2. **List first** and show Tia the keep and delete lists (`list` mode). Delete only after she has asked for this cleanup; her request to reset counts, so no second confirmation is needed unless the list holds something surprising, such as an address that isn't a test alias.
3. Run the script inside the dev API machine, where `DATABASE_URL` points at the dev database (never print it):

   ```bash
   S=.claude/skills/reset-test-accounts/scripts/purge-accounts.js
   KEEP=tia.dillman@gmail.com,ruby-dev@pawsavvy.net,...   # from step 1
   ~/.fly/bin/fly machine list -a pawsavvy-api-dev        # start one if all are stopped: fly machine start <id> -a pawsavvy-api-dev
   B64=$(base64 -w0 $S)
   ~/.fly/bin/fly ssh console -a pawsavvy-api-dev -C "sh -c 'cd /app; echo $B64 | base64 -d > ./p.js && KEEP_EMAILS=$KEEP node ./p.js list; rm -f ./p.js'"
   # then the same with `delete` instead of `list`
   ```

4. Report to Tia: who was kept, who was deleted, and the row counts the script prints.

## What the script does

`scripts/purge-accounts.js` runs in one transaction, so it either deletes everything or nothing. It starts from `auth.users` and follows every single-column foreign key down, whether or not it cascades, so new tables are covered without editing the script. Where two tables point at each other (`bookings.source_request_id` ↔ `requests`), it sets the link to null instead of looping. If anything fails, it rolls back and prints the error.

It does not touch rows that no account owns, such as `waitlist_signups`. Clear those separately, if Tia asks.
