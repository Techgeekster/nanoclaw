---
name: supabase-access
description: >-
  How to reach the user's hosted Supabase projects (dev and prod) from inside
  the container. Use this skill whenever a task touches Supabase in any way:
  querying or changing data, calling the REST/Auth/Storage APIs, checking a
  table, debugging an RLS error. Supabase is NOT a connected OneCLI app here;
  it is stored as two CUSTOM secrets, one per environment, and you pick the
  environment by looking the secret up BY NAME. Defaults to DEV. Prod only
  when the user explicitly asked you to manage prod.
metadata:
  author: nanoclaw
  version: "1.0.0"
---

# Supabase access (dev / prod)

Supabase is **not** a connected app in OneCLI. Do not look for a Supabase
connect link, do not tell the user to connect it, do not ask for keys. The
credentials are stored as **custom (generic) secrets**, one per environment.
The gateway injects an `apikey` header on requests to that environment's
project host. You never see the key value.

## Rule 1: dev unless told otherwise

**Default to the dev secret every time.** Use prod only if the user explicitly
asked you in this conversation to work on / manage prod (e.g. "check prod",
"run this against production"). Words like "the database" or "Supabase" with
no environment mean **dev**. If a task would be a prod change and you're not
sure the user meant prod, use dev and say so. Never infer prod from context,
from a bug report, or from an earlier task.

When you do touch prod, say so in your reply ("Running against **prod**").
Prefer read-only calls on prod, and do not write, migrate, or delete on prod
unless the user's request clearly covers that exact change.

## Rule 2: find the environment by secret NAME

Do not guess project URLs and do not copy a host from memory or an old note;
secrets get rotated and projects get recreated. Look up the secrets and pick
by **name**:

```bash
onecli secrets list --max 0 | jq -c '(if type=="array" then . else .data end)[]
  | select(.name | test("supabase"; "i"))
  | {name, hostPattern, header: .injectionConfig.headerName}'
```

This prints only metadata (never the key). Expect two entries whose names
identify the environment, e.g. `Supabase Api Development` and
`Supabase Api Production`:

- name contains **Development** / dev → **dev** (the default)
- name contains **Production** / prod → **prod** (only when explicitly asked)

The secret's `hostPattern` is the project host for that environment
(`<project-ref>.supabase.co`), or for dev a LAN relay alias
(`supabase-dev-admin.home.lan`) that forwards to the dev project. That host is
the base URL you call: `https://<hostPattern>`.

**Why dev uses an alias:** the gateway injects the secret key only on the
alias, never on the real `<project-ref>.supabase.co` host. A browser in your
container (Playwright, screenshots) talks to the real host with the app's own
key, like a real user. Never point a browser or the app at the alias, and
never make admin calls to the real dev host (they get no key there).

Stop and ask the user (don't guess) if: no Supabase secret is listed, the
names don't clearly identify dev vs prod, more than one secret matches the
environment you need, or `onecli` isn't available in this container.

## Calling the API

Request the real host from the secret; the gateway adds the `apikey` header
for that host. Don't set `apikey` yourself.

**Never send an `Authorization` header to the Supabase host**, not even a
placeholder or `Bearer $apikey`. Supabase reads `Authorization` before the
injected `apikey`, so a placeholder there gets 401/403. Admin endpoints
(`/auth/v1/admin/...`) work with the injected `apikey` alone. When a client
library insists on a key, give it a placeholder only as the `apikey`, and make
sure it doesn't also copy it into `Authorization` (supabase-js does by default;
use plain `fetch`/`curl` for admin calls instead).

```bash
# DEV_HOST = hostPattern of the "…Development" secret
curl -s "https://$DEV_HOST/rest/v1/<table>?select=*&limit=5"

# Insert / update (PostgREST)
curl -s -X POST "https://$DEV_HOST/rest/v1/<table>" \
  -H "Content-Type: application/json" -H "Prefer: return=representation" \
  -d '{"col":"value"}'
```

Auth (`/auth/v1/...`), Storage (`/storage/v1/...`) and Edge Functions
(`/functions/v1/...`) are on the same host.

Notes:

- Don't assume what privilege the stored key has. If it's a service-role /
  secret key it **bypasses RLS**, so treat every write as real and always
  filter updates/deletes tightly.
- A secret only matches its own project host. A dev secret will not
  authenticate against the prod host and vice versa. On a 401/403, first check
  that you sent no `Authorization` header (see above); then check that you used
  the host from the *same* secret, and re-run the lookup rather than trying the
  other environment.
- If the request is blocked or returns a gateway policy error, respect it and
  report it. Don't retry against the other environment as a workaround.
- Local disposable stacks (`ncl test-envs`) are separate: use them for
  running backend tests/migrations, not for these hosted projects.

## Never

- Never ask the user to "connect Supabase" in OneCLI or paste keys.
- Never hardcode a project URL or key in a file, commit, or message.
- Never switch to prod to get around an error on dev.
