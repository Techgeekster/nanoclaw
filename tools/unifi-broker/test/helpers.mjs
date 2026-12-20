// Shared test helpers (no tests declared here).

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { hasOpenssl, makeCert, startFakeUdm } from './fake-udm.mjs';
import { validateConfig } from '../src/config.mjs';
import { startBroker } from '../src/server.mjs';
import { ERROR_CODES } from '../src/errors.mjs';

export const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OPENSSL = hasOpenssl();
export const SKIP_TLS = OPENSSL ? false : 'openssl not found; tests that need the fake HTTPS UDM are skipped';

export const AGENT = Object.freeze({ kind: 'agent', agent_group_id: 'ag-test', folder: 'unifi-manager', session_id: 's-test' });
export const HOST = Object.freeze({ kind: 'host' });

export function groupNameForGid(gid = process.getgid()) {
  for (const line of fs.readFileSync('/etc/group', 'utf8').split('\n')) {
    const p = line.split(':');
    if (Number(p[2]) === gid) return p[0];
  }
  return null;
}

export function tmpDir() {
  const base = path.join(PROJECT_DIR, '.tmp');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 't-'));
}

let certCache = null;
export function cert() {
  if (!certCache) {
    const d = tmpDir();
    certCache = makeCert(d);
    fs.rmSync(d, { recursive: true, force: true });
  }
  return certCache;
}

export function randomMac() {
  const b = crypto.randomBytes(6);
  b[0] = (b[0] & 0xfc) | 0x02; // unicast, locally administered
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join(':');
}

// Builds dir, key file, never-touch file, fake UDM, config. Returns context.
// A never-touch file must list at least one MAC (an empty one fails closed).
export const DEFAULT_NEVER_TOUCH = '02:00:00:00:00:aa  # agent-machine\n';

export async function setupEnv({ configOverrides = {}, neverTouch = DEFAULT_NEVER_TOUCH, clients = [], devices = [] } = {}) {
  const dir = tmpDir();
  const c = cert();
  const apiKey = 'TESTKEY-' + crypto.randomBytes(16).toString('hex');
  const keyFile = path.join(dir, 'api-key');
  fs.writeFileSync(keyFile, apiKey + '\n', { mode: 0o600 });
  const ntFile = path.join(dir, 'never-touch.txt');
  fs.writeFileSync(ntFile, neverTouch);
  const udm = await startFakeUdm({ key: c.key, cert: c.cert, apiKey });
  udm.state.clients.push(...clients);
  udm.state.devices.push(...devices);
  const rawConfig = {
    socket_path: path.join(dir, 'b.sock'),
    socket_mode: '0660',
    socket_group: groupNameForGid(),
    allowed_caller_folder: 'unifi-manager',
    dry_run: true,
    udm_base_url: udm.url,
    udm_cert_sha256: c.fingerprint,
    api_key_file: keyFile,
    never_touch_file: ntFile,
    audit_log: path.join(dir, 'audit.jsonl'),
    max_objects: 20,
    max_real_writes_per_day: 3,
    min_seconds_between_writes: 0,
    ...configOverrides,
  };
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(rawConfig, null, 2));
  const ctx = { dir, apiKey, keyFile, ntFile, udm, rawConfig, configPath, config: validateConfig(rawConfig), fingerprint: c.fingerprint, broker: null };
  ctx.cleanup = async () => {
    if (ctx.broker) await ctx.broker.close();
    await udm.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return ctx;
}

export async function startInProcess(ctx, opts = {}) {
  ctx.broker = await startBroker({ config: ctx.config, apiKey: ctx.apiKey, verifyDelayMs: 20, udmTimeoutMs: 2000, ...opts });
  return ctx.broker;
}

export function sendRaw(socketPath, data, { timeoutMs = 10000, end = false } = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect(socketPath);
    let out = '';
    const timer = setTimeout(() => { s.destroy(); reject(new Error('client timeout')); }, timeoutMs);
    s.on('connect', () => {
      s.write(data);
      if (end) s.end();
    });
    s.on('data', (d) => (out += d));
    s.on('error', (e) => {
      if (e.code === 'EPIPE' || e.code === 'ECONNRESET') return;
      clearTimeout(timer);
      reject(e);
    });
    s.on('close', () => { clearTimeout(timer); resolve(out); });
  });
}

// Send one request; assert the reply is well-formed per the wire contract and leak-free.
export async function call(ctx, action, args = {}, caller = AGENT, extra = {}) {
  const raw = await sendRaw(ctx.config.socket_path, JSON.stringify({ v: 1, action, args, caller, ...extra }) + '\n');
  return checkReply(ctx, raw);
}

export function checkReply(ctx, raw) {
  assert.ok(raw.endsWith('\n'), 'reply ends with newline');
  assert.equal(raw.indexOf('\n'), raw.length - 1, 'exactly one line');
  const res = JSON.parse(raw);
  if (ctx && ctx.apiKey) assert.ok(!raw.includes(ctx.apiKey), 'API key must never appear in a reply');
  if (res.ok) {
    assert.equal(typeof res.data, 'object');
    assert.ok(res.data && !Array.isArray(res.data));
    assert.ok(!('reachable' in res.data), 'no reachable field');
  } else {
    assert.equal(res.ok, false);
    assert.ok(res.error && typeof res.error === 'object' && !Array.isArray(res.error));
    assert.ok(ERROR_CODES.includes(res.error.code), `known code ${res.error.code}`);
    assertCleanMessage(res.error.message);
  }
  return res;
}

export function assertCleanMessage(msg) {
  assert.equal(typeof msg, 'string');
  assert.ok(!msg.includes('\n'), 'one line');
  assert.ok(msg.length < 300, 'short');
  assert.ok(/^[A-Z].*\.$/.test(msg), `one sentence: ${msg}`);
  assert.ok(!/\bat .*:\d+:\d+/.test(msg), 'no stack trace');
  assert.ok(!/expected key|debug|\{/.test(msg), 'no raw UDM body');
}

export function readAudit(ctx) {
  const text = fs.existsSync(ctx.config.audit_log) ? fs.readFileSync(ctx.config.audit_log, 'utf8') : '';
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

export const posts = (ctx) => ctx.udm.requests.filter((r) => r.method === 'POST');

// Temporarily replace a FileHandle method for every handle.
export async function withPatchedFileHandle(name, makeImpl, fn) {
  const d = tmpDir();
  const probe = await fs.promises.open(path.join(d, 'probe'), 'w');
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  fs.rmSync(d, { recursive: true, force: true });
  const orig = proto[name];
  proto[name] = makeImpl(orig);
  try {
    return await fn();
  } finally {
    proto[name] = orig;
  }
}

// Poll until cond() is truthy (awaited), instead of sleeping a fixed time.
export async function waitFor(cond, { timeoutMs = 5000, intervalMs = 10, what = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
