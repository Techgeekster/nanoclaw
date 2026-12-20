// Tests for the second adversarial review's fixes (items 1-9). Most use an
// in-memory fake UDM object, so they run without openssl.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  createHandler, startBroker, listen, MAX_CONNECTIONS, STALE_MS, REPLY_LINGER_MS, MAX_CONNECTION_MS,
  MAX_REFUSALS_PER_WINDOW, REFUSAL_WINDOW_MS,
} from '../src/server.mjs';
import { validateConfig } from '../src/config.mjs';
import { AuditLog, AuditIntegrityError, hashEntry, GENESIS, MAX_OTHER, NOT_SENT_DETAIL, TORN_RESULT } from '../src/audit.mjs';
import { SITES_PATH, OBJECTS_PATH, POLICIES_PATH, UdmError } from '../src/udm-client.mjs';
import { tmpDir, randomMac, groupNameForGid, checkReply, waitFor, withPatchedFileHandle, PROJECT_DIR, AGENT, HOST } from './helpers.mjs';

const UDM_MAC = '74:ac:b9:00:00:01';

async function quietStderr(fn) {
  const orig = process.stderr.write;
  let out = '';
  process.stderr.write = function (chunk) {
    out += String(chunk);
    return true;
  };
  try {
    await fn();
  } finally {
    process.stderr.write = orig;
  }
  return out;
}

const withPatched = withPatchedFileHandle;

function fakeUdm({ devices = [{ macAddress: UDM_MAC, name: 'UDM SE' }], clients = [], onCreate = null, onGet = null } = {}) {
  const creates = [];
  const configs = [];
  return {
    creates,
    configs,
    get: async (p) => {
      if (onGet) await onGet(p);
      if (p === SITES_PATH) return { data: [{ id: 'site-1', internalReference: 'default' }] };
      if (p.includes('/devices')) return { totalCount: devices.length, data: devices };
      if (p.includes('/clients')) return { totalCount: clients.length, data: clients };
      if (p === OBJECTS_PATH) return configs;
      if (p === POLICIES_PATH) return [];
      throw new Error('unexpected path');
    },
    createQuarantineObject: async (mac, name) => {
      if (onCreate) await onCreate(mac, name);
      creates.push({ mac, name });
      return { id: 'id' + creates.length, status: 201 };
    },
  };
}

async function handlerEnv(t, { dryRun = false, udm = fakeUdm(), config = {}, handlerOpts = {} } = {}) {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const keyFile = path.join(d, 'api-key');
  fs.writeFileSync(keyFile, 'KEY-' + crypto.randomBytes(8).toString('hex'), { mode: 0o600 });
  const ntFile = path.join(d, 'nt.txt');
  fs.writeFileSync(ntFile, '02:00:00:00:00:aa  # agent-machine\n');
  const auditPath = path.join(d, 'audit.jsonl');
  const cfg = validateConfig({
    socket_path: path.join(d, 's.sock'), socket_group: groupNameForGid() ?? 'x', allowed_caller_folder: 'unifi-manager',
    udm_base_url: 'https://127.0.0.1:1', udm_cert_sha256: Array(32).fill('AB').join(':'), api_key_file: keyFile,
    never_touch_file: ntFile, audit_log: auditPath, dry_run: dryRun, max_real_writes_per_day: 100, min_seconds_between_writes: 0,
    ...config,
  });
  const audit = await AuditLog.open(auditPath);
  const h = createHandler({ config: cfg, udm, audit, verifyDelayMs: 0, verifyAttempts: 1, ...handlerOpts });
  const lines = () => fs.readFileSync(auditPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { d, config: cfg, audit, h, udm, auditPath, lines };
}

const qreq = (mac, dry_run = false, caller = AGENT) => ({ v: 1, action: 'quarantine', args: { mac, reason: 'test', dry_run }, caller });
const auditReq = () => JSON.stringify({ v: 1, action: 'audit', args: { limit: 1 }, caller: HOST }) + '\n';

// A client that writes one request, reads the reply, and then just sits there
// with its side open (allowHalfOpen, so it does not answer the server's FIN).
function idlePeer(sockPath, line) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ path: sockPath, allowHalfOpen: true });
    let out = '';
    s.on('error', () => {});
    s.on('connect', () => s.write(line));
    s.on('data', (d) => {
      out += d;
      if (out.includes('\n')) resolve({ s, reply: out });
    });
    s.on('close', () => { if (!out.includes('\n')) reject(new Error('closed without a reply')); });
  });
}

// ---------- item 1: idle peers cannot hold connection slots ----------

test('item 1: 16 peers that read their reply and stay open do not block a 17th', async (t) => {
  const e = await handlerEnv(t);
  const { server, close } = await listen({ handler: e.h, config: e.config, lingerMs: 1000 });
  const peers = [];
  t.after(async () => {
    for (const p of peers) p.s.destroy();
    await close();
  });
  assert.equal(server.maxConnections, MAX_CONNECTIONS);
  for (let i = 0; i < MAX_CONNECTIONS; i++) peers.push(await idlePeer(e.config.socket_path, auditReq()));
  for (const p of peers) assert.equal(checkReply(null, p.reply).ok, true);
  const conns = () => new Promise((r) => server.getConnections((err, n) => r(err ? -1 : n)));
  assert.equal(await conns(), MAX_CONNECTIONS, 'all 16 slots are held right after the replies');
  // The peers never close their side. The broker destroys each socket after
  // the linger, so the slots free up while the peers are still sitting there.
  await waitFor(async () => (await conns()) === 0, { what: 'the broker to drop the idle peers' });
  assert.ok(peers.every((p) => !p.s.destroyed), 'the peers themselves did not close');
  const raw = await new Promise((resolve, reject) => {
    const s = net.connect(e.config.socket_path, () => s.write(auditReq()));
    let out = '';
    s.on('data', (d) => (out += d));
    s.on('error', reject);
    s.on('close', () => resolve(out));
  });
  assert.equal(checkReply(null, raw).ok, true);
  assert.equal(REPLY_LINGER_MS, 2000);
});

test('item 1: hard per-connection lifetime destroys a connection whose handler never answers', async (t) => {
  const e = await handlerEnv(t);
  const stuck = { handleLine: () => new Promise(() => {}) };
  const { close } = await listen({ handler: stuck, config: e.config, maxLifetimeMs: 300 });
  t.after(() => close());
  const start = Date.now();
  // The handler never answers, so the only way this peer sees an end is the
  // broker destroying the connection.
  const raw = await new Promise((resolve) => {
    const s = net.connect({ path: e.config.socket_path, allowHalfOpen: true }, () => s.write(auditReq()));
    let out = '';
    s.on('data', (d) => (out += d));
    s.on('error', () => {});
    s.on('end', () => { s.destroy(); resolve(out); });
  });
  assert.equal(raw, '');
  assert.ok(Date.now() - start < 3000);
  assert.equal(MAX_CONNECTION_MS, 70_000);
});

// ---------- item 2: streaming open, bounded memory ----------

test('item 2: opening a ~100 MB audit log streams it and keeps memory small', async (t) => {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const big = path.join(d, 'big.jsonl');
  const fd = fs.openSync(big, 'w', 0o600);
  let prev = GENESIS;
  let pending = [];
  let pendingLen = 0;
  let total = 0;
  let lines = 0;
  let writes = 0;
  const pad = 'x'.repeat(900);
  while (total < 100 * 1024 * 1024) {
    const write = lines % 1000 === 0;
    const phase = write ? (lines % 2000 === 0 ? 'intent' : 'outcome') : 'request';
    const e = { ts: '2026-12-19T20:00:00.000-07:00', txn: `t${lines}`, phase, action: 'quarantine', caller: 'agent:unifi-manager', mac: null, reason: null, result: 'refused', detail: pad, prev };
    e.hash = hashEntry(e);
    prev = e.hash;
    if (write) writes += 1;
    const line = JSON.stringify(e) + '\n';
    pending.push(line);
    pendingLen += line.length;
    total += line.length;
    lines += 1;
    if (pendingLen > 4 * 1024 * 1024) {
      fs.writeSync(fd, pending.join(''));
      pending = [];
      pendingLen = 0;
    }
  }
  fs.writeSync(fd, pending.join(''));
  fs.closeSync(fd);
  assert.ok(fs.statSync(big).size >= 100 * 1024 * 1024);

  const auditUrl = new URL('../src/audit.mjs', import.meta.url).href;
  const runChild = (code, args) => new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    let out = '';
    c.stdout.on('data', (x) => (out += x));
    c.on('error', reject);
    c.on('exit', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`child exited ${code}`))));
  });
  const base = await runChild(`await import(${JSON.stringify(auditUrl)}); console.log(JSON.stringify({ maxRSS: process.resourceUsage().maxRSS }));`, []);
  const res = await runChild(
    `const { AuditLog } = await import(${JSON.stringify(auditUrl)}); const l = await AuditLog.open(process.argv[1]);` +
      `console.log(JSON.stringify({ maxRSS: process.resourceUsage().maxRSS, count: l.count, ok: l.chainOk, kept: l.entries.length }));`,
    [big],
  );
  assert.equal(res.ok, true);
  assert.equal(res.count, lines);
  assert.equal(res.kept, writes + MAX_OTHER, 'only intents/outcomes plus the last 500 others are kept');
  const growthMB = (res.maxRSS - base.maxRSS) / 1024;
  assert.ok(growthMB < 64, `peak RSS grew by ${growthMB.toFixed(1)} MB for a ${(total / 1048576).toFixed(0)} MB file`);
});

test('item 2: a single enormous line is hashed in pieces, not held, and breaks the chain', async (t) => {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const p = path.join(d, 'a.jsonl');
  const log = await AuditLog.open(p);
  await log.append({ txn: 't1', phase: 'request' });
  fs.appendFileSync(p, 'y'.repeat(3 * 1024 * 1024) + '\n');
  await quietStderr(async () => {
    const re = await AuditLog.open(p);
    assert.equal(re.chainOk, false);
    assert.equal(re.count, 2);
  });
});

// ---------- item 2: refusal lines are coalesced ----------

test('item 2: at most N refusal lines per window; the rest are summarised in one line', async (t) => {
  let nowMs = Date.parse('2026-12-19T20:00:00Z');
  const e = await handlerEnv(t, { handlerOpts: { now: () => new Date(nowMs) } });
  const bad = { v: 1, action: 'release', args: {}, caller: AGENT };
  for (let i = 0; i < MAX_REFUSALS_PER_WINDOW + 5; i++) assert.equal((await e.h.handle(bad)).error.code, 'unknown_action');
  assert.equal(e.lines().length, MAX_REFUSALS_PER_WINDOW, 'only the first N are written');
  // status and audit still work and are not refusals
  assert.equal((await e.h.handle({ v: 1, action: 'status', args: {}, caller: HOST })).ok, true);
  nowMs += REFUSAL_WINDOW_MS + 1000;
  await e.h.handle(bad);
  const lines = e.lines();
  assert.equal(lines.length, MAX_REFUSALS_PER_WINDOW + 2);
  assert.match(lines.at(-2).detail, /^5 more refused requests since .* were not logged one by one/);
  assert.equal(lines.at(-2).result, 'refused');
  assert.equal(lines.at(-1).detail, 'unknown_action');
  assert.equal((await AuditLog.open(e.auditPath)).chainOk, true);
  assert.equal(MAX_REFUSALS_PER_WINDOW, 20);
  assert.equal(REFUSAL_WINDOW_MS, 60_000);
});

test('item 2: the summary is written by a timer even if refusals stop', async (t) => {
  const e = await handlerEnv(t, { handlerOpts: { maxRefusals: 2, refusalWindowMs: 150 } });
  const bad = { v: 1, action: 'release', args: {}, caller: AGENT };
  for (let i = 0; i < 5; i++) await e.h.handle(bad);
  assert.equal(e.lines().length, 2);
  await waitFor(() => e.lines().some((l) => /^3 more refused requests/.test(l.detail ?? '')), { what: 'the summary line' });
  assert.equal(e.lines().length, 3);
});

test('item 2: unit stops restarting on config errors (exit 2) and main exits 2', async () => {
  const unit = fs.readFileSync(path.join(PROJECT_DIR, 'systemd', 'unifi-broker.service'), 'utf8');
  const lines = unit.split('\n').filter((l) => !l.startsWith('#'));
  assert.ok(lines.includes('RestartPreventExitStatus=2'));
  assert.ok(!lines.some((l) => /^StartLimitIntervalSec\s*=\s*0\s*$/.test(l)), 'StartLimitIntervalSec=0 is not wanted');
  const readme = fs.readFileSync(path.join(PROJECT_DIR, 'README.md'), 'utf8');
  assert.match(readme, /systemctl reset-failed unifi-broker/);
  const code = await new Promise((resolve) => {
    const c = spawn(process.execPath, [path.join(PROJECT_DIR, 'src', 'main.mjs')], { env: { ...process.env, UNIFI_BROKER_CONFIG: '/nonexistent/config.json' }, stdio: 'ignore' });
    c.on('exit', (c2) => resolve(c2));
  });
  assert.equal(code, 2);
});

// ---------- item 3: torn lines and halting ----------

test('item 3: one torn final line from a crash is tolerated at open, closed off and noted', async (t) => {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const p = path.join(d, 'a.jsonl');
  const log = await AuditLog.open(p);
  await log.append({ txn: 't1', phase: 'request', result: 'dry_run' });
  await log.append({ txn: 't2', phase: 'intent', result: 'pending' });
  const torn = '{"ts":"2026-12-19T20:00:00.000-07:00","txn":"t3","pha';
  fs.appendFileSync(p, torn);
  let re;
  const err = await quietStderr(async () => { re = await AuditLog.open(p); });
  assert.match(err, /incomplete line/);
  assert.equal(re.chainOk, true);
  assert.equal(re.problem, null);
  assert.deepEqual(re.tornLine, { line: 3, bytes: torn.length });
  const raw = fs.readFileSync(p, 'utf8');
  assert.ok(raw.endsWith('\n'));
  const fileLines = raw.split('\n').filter(Boolean);
  assert.equal(fileLines[2], torn, 'the torn bytes are left as they were, now on their own line');
  const marker = JSON.parse(fileLines[3]);
  assert.equal(marker.result, TORN_RESULT);
  assert.equal(marker.prev, JSON.parse(fileLines[1]).hash, 'the marker links over the torn line');
  assert.ok(marker.detail.includes(crypto.createHash('sha256').update(torn).digest('hex')));
  // real writes are allowed, and a restart still tolerates it
  await re.append({ txn: 't4', phase: 'intent', result: 'pending' }, new Date(), { requireIntact: true });
  const again = await quietStderr(async () => {
    const r2 = await AuditLog.open(p);
    assert.equal(r2.chainOk, true);
    assert.equal(r2.count, 4, 'torn line not counted');
    assert.equal(r2.summarize(10).find((s) => s.result === TORN_RESULT).result, TORN_RESULT);
  });
  assert.match(again, /incomplete line/);
  // a second torn line is not tolerated
  fs.appendFileSync(p, '{"half');
  await quietStderr(async () => assert.equal((await AuditLog.open(p)).chainOk, false));
});

test('item 3: status notes a torn line ignored at startup', async (t) => {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const e = await handlerEnv(t);
  await e.audit.append({ txn: 'x', phase: 'request' });
  fs.appendFileSync(e.auditPath, '{"torn');
  const audit = await quietStderr(async () => {});
  void audit;
  let log;
  await quietStderr(async () => { log = await AuditLog.open(e.auditPath); });
  const h = createHandler({ config: e.config, udm: fakeUdm(), audit: log });
  const st = await h.handle({ v: 1, action: 'status', args: {}, caller: HOST });
  assert.equal(st.data.audit_chain_ok, true);
  assert.equal(st.data.audit_torn_line_ignored, true);
  assert.match(st.data.audit_note, /incomplete audit line/);
});

test('item 3: a failed write mid-line is closed with a newline and a marker; restart tolerates it', async (t) => {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const p = path.join(d, 'a.jsonl');
  const log = await AuditLog.open(p);
  await log.append({ txn: 't1', phase: 'request' });
  let n = 0;
  await quietStderr(async () => {
    await withPatched('write', (orig) => function (buf, off, len, ...rest) {
      n += 1;
      if (n === 1) return orig.call(this, buf, off, 5, ...rest);
      if (n === 2) return Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
      return orig.call(this, buf, off, len, ...rest);
    }, async () => {
      await assert.rejects(log.append({ txn: 't2', phase: 'intent' }), /disk full/);
    });
  });
  assert.equal(log.halted, false);
  assert.match(log.problem, /partial line/);
  await assert.rejects(log.append({ txn: 't3', phase: 'intent' }, new Date(), { requireIntact: true }), AuditIntegrityError);
  await log.append({ txn: 't4', phase: 'request', result: 'refused' });
  const raw = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
  assert.equal(raw[1].length, 5, 'the 5 torn bytes sit on their own line');
  assert.equal(JSON.parse(raw[2]).result, TORN_RESULT);
  await quietStderr(async () => {
    const re = await AuditLog.open(p);
    assert.equal(re.chainOk, true);
    assert.deepEqual(re.tornLine, { line: 2, bytes: 5 });
    assert.equal(re.problem, null, 'real writes allowed again after restart');
  });
});

test('item 3: once the file is changed or replaced, nothing more is appended until restart', async (t) => {
  await t.test('changed', async (t2) => {
    const mac = randomMac();
    const e = await handlerEnv(t2, { udm: fakeUdm({ clients: [{ macAddress: mac }] }) });
    assert.equal((await e.h.handle(qreq(mac, true))).ok, true);
    fs.appendFileSync(e.auditPath, '{"forged":true}\n');
    const before = fs.readFileSync(e.auditPath, 'utf8');
    await quietStderr(async () => {
      assert.equal((await e.h.handle(qreq(mac))).error.code, 'config_error');
      assert.equal((await e.h.handle(qreq(mac, true))).error.code, 'internal_error');
      assert.equal((await e.h.handle({ v: 1, action: 'release', args: {}, caller: AGENT })).error.code, 'unknown_action');
      assert.equal((await e.h.handle(qreq('zz', true))).error.code, 'invalid_mac');
    });
    assert.equal(fs.readFileSync(e.auditPath, 'utf8'), before, 'not a single byte was appended');
    assert.equal(e.audit.halted, true);
    const st = await e.h.handle({ v: 1, action: 'status', args: {}, caller: HOST });
    assert.match(st.data.warning, /CHANGED, REPLACED OR REMOVED/);
    assert.equal(e.udm.creates.length, 0);
  });
  await t.test('replaced', async (t2) => {
    const mac = randomMac();
    const e = await handlerEnv(t2, { udm: fakeUdm({ clients: [{ macAddress: mac }] }) });
    await e.h.handle(qreq(mac, true));
    fs.writeFileSync(e.auditPath + '.new', fs.readFileSync(e.auditPath));
    fs.renameSync(e.auditPath + '.new', e.auditPath);
    const before = fs.readFileSync(e.auditPath, 'utf8');
    await quietStderr(async () => {
      assert.equal((await e.h.handle({ v: 1, action: 'release', args: {}, caller: AGENT })).error.code, 'unknown_action');
      assert.equal((await e.h.handle(qreq(mac, true))).error.code, 'internal_error');
      assert.equal((await e.h.handle(qreq(mac))).error.code, 'config_error');
    });
    assert.equal(fs.readFileSync(e.auditPath, 'utf8'), before);
    assert.match(e.audit.problem, /replaced/);
  });
});

// ---------- item 4: check the open descriptor, not the path ----------

test('item 4: the identity check is on the opened descriptor, so a swap after open never receives the line', async (t) => {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const p = path.join(d, 'a.jsonl');
  const log = await AuditLog.open(p);
  await log.append({ txn: 't1', phase: 'request' });
  const impostor = fs.readFileSync(p, 'utf8');
  let swapped = false;
  let statCalls = 0;
  await withPatched('stat', (orig) => async function (...a) {
    statCalls += 1;
    if (!swapped) {
      // Someone swaps the path between our open and our check.
      swapped = true;
      fs.writeFileSync(p + '.x', impostor);
      fs.renameSync(p + '.x', p);
    }
    return orig.apply(this, a);
  }, async () => {
    await log.append({ txn: 't2', phase: 'request' });
  });
  assert.ok(statCalls >= 1, 'append checked the descriptor with fstat');
  assert.equal(fs.readFileSync(p, 'utf8'), impostor, 'the file now at the path got nothing');
  await quietStderr(async () => {
    await assert.rejects(log.append({ txn: 't3', phase: 'request' }), AuditIntegrityError);
  });
  assert.match(log.problem, /replaced/);
  assert.equal(fs.readFileSync(p, 'utf8'), impostor);
});

test('item 4: append opens first, then fstats, then writes (source order)', () => {
  const src = fs.readFileSync(path.join(PROJECT_DIR, 'src', 'audit.mjs'), 'utf8');
  const fn = src.slice(src.indexOf('async #openChecked()'), src.indexOf('#enqueue(run)'));
  const open = fn.indexOf('fsp.open(this.#path');
  const fstat = fn.indexOf('await fh.stat()');
  assert.ok(open > 0 && fstat > open, 'open before fstat');
  assert.ok(!/fs\.statSync|fsp\.stat\(/.test(fn), 'no stat by path in the write path');
  const app = src.slice(src.indexOf('  append(fields'), src.indexOf('#notSent()'));
  assert.ok(app.indexOf('this.#openChecked()') < app.indexOf('writeAll(fh, buf'));
});

// ---------- item 5 ----------

test('item 5: STALE_MS is 20000', () => {
  assert.equal(STALE_MS, 20000);
});

// ---------- item 6: dry run before rate limit; unaudited dry run is an error ----------

test('item 6: a dry run is never refused as rate_limited', async (t) => {
  const [a, b] = [randomMac(), randomMac()];
  const e = await handlerEnv(t, { udm: fakeUdm({ clients: [{ macAddress: a }, { macAddress: b }] }), config: { max_real_writes_per_day: 1, min_seconds_between_writes: 60 } });
  assert.equal((await e.h.handle(qreq(a))).ok, true);
  assert.equal((await e.h.handle(qreq(b))).error.code, 'rate_limited');
  const dry = await e.h.handle(qreq(b, true));
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.equal(dry.data.dry_run, true);
  assert.equal(dry.data.audit_entry, e.lines().at(-1).txn);
});

test('item 6: a dry run whose audit line could not be written returns an error', async (t) => {
  const mac = randomMac();
  const e = await handlerEnv(t, { dryRun: true, udm: fakeUdm({ clients: [{ macAddress: mac }] }) });
  const res = await quietStderr(() => withPatched('write', () => async function () {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  }, async () => {
    const r = await e.h.handle(qreq(mac, true));
    assert.equal(r.ok, false);
    assert.equal(r.error.code, 'internal_error');
    assert.match(r.error.message, /dry run was not recorded/);
    assert.ok(!('data' in r));
  }));
  void res;
  assert.equal(fs.readFileSync(e.auditPath, 'utf8'), '');
});

test('item 6 (related): already_quarantined reports audit_entry null when its line could not be written', async (t) => {
  const mac = randomMac();
  const udm = fakeUdm({ clients: [{ macAddress: mac }] });
  udm.configs.push({ id: 'o1', name: 'Q-x', enabled: true, secure: { enabled: true, internet: { mode: 'TURN_OFF_INTERNET' } }, targets: [{ type: 'MAC', value: mac }] });
  const e = await handlerEnv(t, { udm });
  await quietStderr(() => withPatched('write', () => async function () {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  }, async () => {
    const r = await e.h.handle(qreq(mac));
    assert.equal(r.data.already_quarantined, true);
    assert.equal(r.data.audit_entry, null);
  }));
});

// ---------- item 7: unsent attempts do not count toward the rate limit ----------

test('item 7: an intent whose flush failed (no POST) does not count; a real POST attempt does', async (t) => {
  const [a, b, c] = [randomMac(), randomMac(), randomMac()];
  let failPost = false;
  const udm = fakeUdm({
    clients: [{ macAddress: a }, { macAddress: b }, { macAddress: c }],
    onCreate: async () => { if (failPost) throw new UdmError('write_failed'); },
  });
  const e = await handlerEnv(t, { udm, config: { max_real_writes_per_day: 1 } });
  let failed = false;
  const r1 = await quietStderr(() => withPatched('sync', (orig) => function (...x) {
    if (!failed) {
      failed = true;
      return Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }));
    }
    return orig.apply(this, x);
  }, async () => {
    const r = await e.h.handle(qreq(a));
    assert.equal(r.error.code, 'internal_error');
  }));
  void r1;
  assert.equal(udm.creates.length, 0);
  assert.equal(e.lines().at(-1).detail, NOT_SENT_DETAIL);
  assert.deepEqual(e.audit.realWriteTimes(), [], 'the unsent attempt is not counted');
  assert.equal((await e.h.handle({ v: 1, action: 'status', args: {}, caller: HOST })).data.last_write_at, null);
  // a real attempt that reached the POST and failed still counts
  failPost = true;
  assert.equal((await e.h.handle(qreq(b))).error.code, 'write_failed');
  failPost = false;
  assert.equal((await e.h.handle(qreq(c))).error.code, 'rate_limited');
  // and after a restart the same holds (derived from the file)
  const re = await AuditLog.open(e.auditPath);
  assert.equal(re.realWriteTimes().length, 1);
});

// ---------- item 9: the freshness check is the last thing before the write ----------

test('item 9: the fresh check runs after every UDM pre-check, so a caller gone by then gets no write', async (t) => {
  const mac = randomMac();
  let gone = false;
  const udm = fakeUdm({ clients: [{ macAddress: mac }], onGet: async (p) => { if (p === OBJECTS_PATH) gone = true; } });
  const e = await handlerEnv(t, { udm });
  const res = await e.h.handle(qreq(mac), { arrivedAt: undefined, isGone: () => gone });
  assert.equal(res.error.code, 'request_stale');
  assert.equal(udm.creates.length, 0);
  assert.ok(!e.lines().some((l) => l.phase === 'intent'));
});

test('item 9: every write is preceded by a passing fresh check, with only the intent append in between', async (t) => {
  const mac = randomMac();
  const events = [];
  let auditPath;
  const udm = fakeUdm({
    clients: [{ macAddress: mac }],
    onGet: async (p) => events.push(`get ${p.split('?')[0].split('/').at(-1)}`),
    onCreate: async () => {
      const text = fs.readFileSync(auditPath, 'utf8');
      const last = JSON.parse(text.trimEnd().split('\n').at(-1));
      events.push(`post (intent on disk: ${text.endsWith('\n') && last.phase === 'intent' && last.hash === hashEntry(last)})`);
    },
  });
  const e = await handlerEnv(t, { udm });
  auditPath = e.auditPath;
  const res = await e.h.handle(qreq(mac), { arrivedAt: undefined, isGone: () => { events.push('fresh check: present'); return false; } });
  assert.equal(res.ok, true, JSON.stringify(res));
  const lastGet = events.findLastIndex((x) => x.startsWith('get '));
  const firstPost = events.findIndex((x) => x.startsWith('post'));
  // after the last pre-check GET: the fresh check, then the POST (verify GETs come after)
  assert.deepEqual(events.slice(events.findLastIndex((x, i) => i < firstPost && x.startsWith('get ')) + 1, firstPost + 1), ['fresh check: present', 'post (intent on disk: true)']);
  assert.ok(lastGet > firstPost, 'verification reads come after the POST');
});

// ---------- item 8: README states the operational caveats ----------

test('item 8: README covers limits reset, logrotate, IP-only base URL, group creation, what is logged, journald, half-close', () => {
  const readme = fs.readFileSync(path.join(PROJECT_DIR, 'README.md'), 'utf8');
  assert.match(readme, /move the audit log aside[^.]*restart, the count starts again from zero/i);
  assert.match(readme, /3-per-day and 60-second limits reset/);
  assert.match(readme, /`unknown` transactions/);
  assert.match(readme, /Never set up logrotate/);
  assert.match(readme, /`udm_base_url` stays an \*\*IP address\*\*/);
  assert.match(readme, /blocks DNS/);
  assert.match(readme, /sudo groupadd --system unifi-broker/);
  assert.match(readme, /--gid unifi-broker/);
  assert.match(readme, /getent group unifi-broker/);
  assert.match(readme, /Successful `status` and `audit` reads are \*\*not\*\* logged/);
  assert.ok(!/Every request is logged, including refusals/.test(readme), 'no blanket "every request is logged" claim');
  assert.match(readme, /second record, not a complete one: it holds only the hashes/);
  assert.ok(!/the journald copy is the independent record/i.test(readme));
  assert.match(readme, /must not half-close the socket/);
  assert.match(readme, /dry runs alone will not reveal this/);
  assert.match(readme, /more than 20 seconds/);
  assert.ok(!/8 seconds/.test(readme));
});
