/**
 * Fork (Tia, 2026-12-18): copy OneCLI's generic secrets into Iron Control.
 *
 * SAFETY CONTRACT: no secret value is ever printed, logged, written to a file,
 * passed as a command-line argument or put in an environment variable.
 *   - The OneCLI encryption key and the encrypted rows are read with `docker exec`
 *     into this process's memory (stdout captured, never echoed).
 *   - Values are decrypted in memory and sent straight to Iron Control over
 *     loopback in a request body.
 *   - Output is limited to secret names, hosts, header names, Iron ids, counts
 *     and OK / FAIL. Errors print only the error class and, for Iron, the HTTP
 *     status (`controlRequest` errors carry method, resource and status only).
 *   - Uncaught errors and rejections are replaced by a fixed message, so Node
 *     never prints a stack trace or an object that could contain a value.
 *
 * Modes (default is --plan):
 *   --plan    Lists what would be copied. Reads metadata only: no key, no
 *             encrypted values.
 *   --probe   Checks that Iron Control stores inject mode the way this script
 *             expects, using a dummy secret ("probe-not-a-secret") on a host that
 *             cannot resolve ("probe.invalid"). It is never granted and is deleted
 *             afterwards.
 *   --apply --i-reviewed-this-script
 *             Decrypts and copies the selected secrets, then grants them to this
 *             install's Iron principal. Idempotent: each secret is PUT at the
 *             stable id `onecli-<onecli id>`, so a re-run updates instead of
 *             duplicating.
 *
 * Run from the repo root: pnpm exec tsx scripts/fork-onecli-to-iron.ts [--plan|--probe|--apply ...]
 */
import { execFileSync } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';

import { controlRequest, grantSecret } from '../.claude/skills/add-iron-proxy/scripts/control.js';
import { assertCredentialIsolation } from '../.claude/skills/add-iron-proxy/scripts/credential-isolation.js';
import { getInstallSlug } from '../src/install-slug.js';

const ROOT = process.cwd();
const ONECLI_CONTAINER = 'onecli';
const ONECLI_DB_CONTAINER = 'onecli-postgres-1';
const KEY_FILE = '/app/data/secret-encryption-key';

/** OneCLI host -> relay name (step 1). Iron only reaches HTTPS on 443, so LAN hosts go via Caddy. */
const HOST_REMAP: Record<string, string> = {
  '192.168.0.115': 'ha.home.lan',
  'ha-bridge-read': 'ha-bridge-read.home.lan',
  'ha-bridge-admin': 'ha-bridge-admin.home.lan',
};

/**
 * Secrets NOT copied (by OneCLI name). Tia, 2026-12-18: Fly prod stays out of Iron;
 * prod deploys go through CI or Tia. All Fly tokens share api.fly.io and
 * api.machines.dev with the same header, and Iron has one principal for the whole
 * install, so only one token per host can be in Iron: Fly dev. The general
 * "Fly.io API Token" would collide with dev the same way and stays out too.
 */
const HOLD = new Set([
  'Fly.io Deploy Production Token (GraphQL)',
  'Fly.io Deploy Production Token',
  'Fly.io API Token (GraphQL)',
  'Fly.io API Token',
]);

interface Row {
  id: string;
  name: string;
  type: string;
  host: string;
  path: string | null;
  header: string | null;
  format: string | null;
  valueSource: string;
  encrypted: string | null;
}

interface Plan {
  row: Row;
  ironId: string;
  host: string;
  header: string;
  formatter: string;
  paths: string[];
  skip?: string;
}

function safeExit(message: string): never {
  console.error(`ABORTED: ${message}`);
  process.exit(1);
}

process.on('uncaughtException', (e) => safeExit(`unexpected ${e?.constructor?.name ?? 'error'} (details withheld)`));
process.on('unhandledRejection', (e) =>
  safeExit(`unexpected ${(e as Error)?.constructor?.name ?? 'rejection'} (details withheld)`),
);

/** Runs a command and returns stdout. On failure reports only the step name and exit code. */
function capture(step: string, cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 << 20 });
  } catch (e) {
    const status = (e as { status?: number }).status;
    return safeExit(`${step} failed (exit ${status ?? '?'})`);
  }
}

/** Reads secret rows. `withValues=false` never selects encrypted_value. */
function readRows(withValues: boolean): Row[] {
  const cols = [
    'id',
    'name',
    'type',
    'host_pattern',
    "coalesce(path_pattern,'')",
    "coalesce(injection_config->>'headerName','')",
    "coalesce(injection_config->>'valueFormat','')",
    'value_source',
    withValues ? "coalesce(encrypted_value,'')" : "''",
  ];
  const sql = `select json_agg(json_build_array(${cols.join(',')})) from secrets`;
  const out = capture('reading OneCLI secrets', 'docker', [
    'exec', ONECLI_DB_CONTAINER, 'psql', '-U', 'onecli', '-d', 'onecli', '-At', '-c', sql,
  ]);
  const parsed = JSON.parse(out.trim() || '[]') as string[][];
  return parsed.map((r) => ({
    id: r[0],
    name: r[1],
    type: r[2],
    host: r[3],
    path: r[4] || null,
    header: r[5] || null,
    format: r[6] || null,
    valueSource: r[7],
    encrypted: r[8] || null,
  }));
}

function plan(rows: Row[]): Plan[] {
  return rows.map((row) => {
    const p: Plan = {
      row,
      ironId: `onecli-${row.id}`,
      host: HOST_REMAP[row.host] ?? row.host,
      header: row.header ?? '',
      // OneCLI "{value}" templates -> Iron Go templates.
      formatter: (row.format ?? '{value}').split('{value}').join('{{.Value}}'),
      paths: row.path ? [row.path] : [],
    };
    if (row.type !== 'generic') p.skip = `type ${row.type}: reconnect through provider-auth, not copied`;
    else if (row.valueSource !== 'inline') p.skip = `value source ${row.valueSource}`;
    else if (!row.header) p.skip = 'no header name';
    else if (HOLD.has(row.name)) p.skip = 'kept out of Iron: Fly prod / general token (Tia, 2026-12-18)';
    else if (!/^[a-z0-9.-]+$/i.test(p.host) || /^\d+\.\d+\.\d+\.\d+$/.test(p.host))
      p.skip = `host ${p.host} is not a DNS name Iron can reach`;
    return p;
  });
}

function printPlan(plans: Plan[]): void {
  for (const p of plans) {
    const target = `${p.host}${p.paths.length ? ` paths=${p.paths.join(',')}` : ''} header=${p.header} format="${p.formatter}"`;
    console.log(p.skip ? `SKIP  ${p.row.name}  (${p.skip})` : `COPY  ${p.row.name}  -> ${target}  id=${p.ironId}`);
  }
  const n = plans.filter((p) => !p.skip).length;
  console.log(`\n${n} to copy, ${plans.length - n} skipped.`);
}

function body(p: Plan, value: string) {
  return {
    namespace: getInstallSlug(ROOT),
    name: `${p.row.name} (from OneCLI)`,
    source: { source_type: 'control_plane', secret: value, config: {} },
    inject_config: { header: p.header, formatter: p.formatter },
    replace_config: null,
    rules: [{ host: p.host, http_methods: ['*'], ...(p.paths.length ? { paths: p.paths } : {}) }],
    labels: { 'nanoclaw.fork/source': 'onecli' },
  };
}

function ironError(e: unknown): string {
  const status = (e as { status?: number }).status;
  return status ? `Iron HTTP ${status}` : `${(e as Error)?.constructor?.name ?? 'error'} (details withheld)`;
}

async function probe(): Promise<void> {
  const fake: Plan = {
    row: { id: 'probe', name: 'NanoClaw copy probe', type: 'generic', host: 'probe.invalid', path: null, header: 'X-Probe', format: 'Bearer {value}', valueSource: 'inline', encrypted: null },
    ironId: 'nanoclaw-copy-probe',
    host: 'probe.invalid',
    header: 'X-Probe',
    formatter: 'Bearer {{.Value}}',
    paths: ['/v1/probe'],
  };
  let stored: any;
  try {
    stored = await controlRequest(ROOT, `static_secrets/${fake.ironId}`, 'PUT', body(fake, 'probe-not-a-secret'));
  } catch (e) {
    return safeExit(`probe create failed: ${ironError(e)}`);
  }
  try {
    const back = await controlRequest(ROOT, `static_secrets/${encodeURIComponent(stored.id)}`);
    const inj = back?.inject_config ?? {};
    const rule = back?.rules?.[0] ?? {};
    console.log(`inject header stored:    ${inj.header === 'X-Probe' ? 'OK' : 'NO'}`);
    console.log(`inject formatter stored: ${inj.formatter === 'Bearer {{.Value}}' ? 'OK' : 'NO'}`);
    console.log(`replace mode absent:     ${!back?.replace_config?.proxy_value ? 'OK' : 'NO'}`);
    console.log(`rule host/paths stored:  ${rule.host === 'probe.invalid' && rule.paths?.[0] === '/v1/probe' ? 'OK' : 'NO'}`);
    console.log(`stored field names:      ${Object.keys(back ?? {}).sort().join(', ')}`);
  } finally {
    try {
      await controlRequest(ROOT, `static_secrets/${encodeURIComponent(stored.id)}`, 'DELETE');
      console.log('probe secret deleted');
    } catch (e) {
      console.log(`probe delete FAILED (${ironError(e)}); remove "NanoClaw copy probe" in Iron Control`);
    }
  }
}

function decryptor(): (enc: string) => string {
  const keyB64 = capture('reading OneCLI key', 'docker', ['exec', ONECLI_CONTAINER, 'cat', KEY_FILE]).trim();
  const key = Buffer.from(keyB64, 'base64');
  if (key.length !== 32) safeExit(`OneCLI key has the wrong length (${key.length} bytes, expected 32)`);
  // Format from OneCLI v1.45.0 packages/api/src/lib/crypto.ts: base64 iv(12):tag(16):ciphertext, AES-256-GCM, no AAD.
  return (enc: string) => {
    const [iv, tag, ct] = enc.split(':').map((part) => Buffer.from(part ?? '', 'base64'));
    if (iv.length !== 12 || tag.length !== 16 || !ct.length) throw new TypeError('bad encrypted format');
    const d = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  };
}

async function apply(): Promise<void> {
  const plans = plan(readRows(true)).filter((p) => !p.skip);
  const decrypt = decryptor();
  let ok = 0;
  let failed = 0;
  for (const p of plans) {
    let value = '';
    try {
      value = decrypt(p.row.encrypted ?? '');
      if (!value || /[\r\n]/.test(value)) throw new TypeError('empty or multi-line value');
    } catch (e) {
      console.log(`FAIL  ${p.row.name}  decrypt (${(e as Error)?.constructor?.name ?? 'error'})`);
      failed++;
      continue;
    }
    try {
      await assertCredentialIsolation(ROOT, { host: p.host, headers: [p.header], proxyValue: '', ownedForeignIds: [p.ironId] });
      const stored = await controlRequest(ROOT, `static_secrets/${p.ironId}`, 'PUT', body(p, value));
      await grantSecret('static', stored.id, ROOT);
      console.log(`OK    ${p.row.name}  -> ${p.host}  id=${stored.id}`);
      ok++;
    } catch (e) {
      console.log(`FAIL  ${p.row.name}  (${ironError(e)})`);
      failed++;
    } finally {
      value = '';
    }
  }
  console.log(`\n${ok} copied, ${failed} failed.`);
  if (failed) process.exitCode = 1;
}

const args = new Set(process.argv.slice(2));
if (args.has('--apply')) {
  if (!args.has('--i-reviewed-this-script')) safeExit('--apply needs --i-reviewed-this-script');
  await apply();
} else if (args.has('--probe')) {
  await probe();
} else {
  printPlan(plan(readRows(false)));
}
