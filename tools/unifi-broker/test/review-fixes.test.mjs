// Tests for the adversarial-review fixes (items 1-14). Most use an in-memory
// fake UDM object, so they run without openssl.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { createHandler, startBroker, listen, MAX_CONNECTIONS } from '../src/server.mjs';
import { validateConfig } from '../src/config.mjs';
import { AuditLog, AuditIntegrityError, MAX_OTHER } from '../src/audit.mjs';
import { callerLabel, macKey, parseNeverTouch, loadNeverTouch } from '../src/guards.mjs';
import { rateLimitedLogger } from '../src/log.mjs';
import { SITES_PATH, OBJECTS_PATH, POLICIES_PATH } from '../src/udm-client.mjs';
import { tmpDir, randomMac, groupNameForGid, sendRaw, checkReply, waitFor, AGENT, HOST } from './helpers.mjs';

const UDM_MAC = '74:ac:b9:00:00:01';

// Capture stderr written while fn runs.
async function captureStderr(fn) {
  const orig = process.stderr.write;
  let out = '';
  process.stderr.write = function (chunk, ...rest) {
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

// Temporarily replace a FileHandle method for every handle.
async function fileHandleProto() {
  const d = tmpDir();
  const fh = await fsp.open(path.join(d, 'probe'), 'w');
  const proto = Object.getPrototypeOf(fh);
  await fh.close();
  fs.rmSync(d, { recursive: true, force: true });
  return proto;
}
async function withPatched(name, makeImpl, fn) {
  const proto = await fileHandleProto();
  const orig = proto[name];
  proto[name] = makeImpl(orig);
  try {
    return await fn();
  } finally {
    proto[name] = orig;
  }
}

function fakeUdm({ devices = [{ macAddress: UDM_MAC.toUpperCase(), name: 'UDM SE' }], clients = [], deviceGate = null } = {}) {
  const creates = [];
  const configs = [];
  return {
    creates,
    devices,
    clients,
    configs,
    get: async (p) => {
      if (p === SITES_PATH) return { data: [{ id: 'site-1', internalReference: 'default' }] };
      if (p.includes('/devices')) {
        if (deviceGate) await deviceGate();
        return { totalCount: devices.length, data: devices };
      }
      if (p.includes('/clients')) return { totalCount: clients.length, data: clients };
      if (p === OBJECTS_PATH) return configs;
      if (p === POLICIES_PATH) return [];
      throw new Error('unexpected path');
    },
    createQuarantineObject: async (mac, name) => {
      creates.push({ mac, name });
      return { id: 'id' + creates.length, status: 201 };
    },
  };
}

// Handler-level environment with real files and a fake UDM object.
async function handlerEnv(t, { dryRun = false, udm = fakeUdm(), neverTouch = '02:00:00:00:00:aa  # agent-machine\n', auditText = null, handlerOpts = {} } = {}) {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const keyFile = path.join(d, 'api-key');
  fs.writeFileSync(keyFile, 'KEY-' + crypto.randomBytes(8).toString('hex'), { mode: 0o600 });
  const ntFile = path.join(d, 'nt.txt');
  fs.writeFileSync(ntFile, neverTouch);
  const auditPath = path.join(d, 'audit.jsonl');
  if (auditText !== null) fs.writeFileSync(auditPath, auditText, { mode: 0o600 });
  const config = validateConfig({
    socket_path: path.join(d, 's.sock'), socket_group: groupNameForGid() ?? 'x', allowed_caller_folder: 'unifi-manager',
    udm_base_url: 'https://127.0.0.1:1', udm_cert_sha256: Array(32).fill('AB').join(':'), api_key_file: keyFile,
    never_touch_file: ntFile, audit_log: auditPath, dry_run: dryRun, max_real_writes_per_day: 100, min_seconds_between_writes: 0,
  });
  const audit = await AuditLog.open(auditPath);
  const h = createHandler({ config, udm, audit, verifyDelayMs: 0, verifyAttempts: 1, ...handlerOpts });
  const lines = () => fs.readFileSync(auditPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { d, config, audit, h, udm, auditPath, ntFile, lines };
}

const qreq = (mac, dry_run = false, caller = AGENT) => ({ v: 1, action: 'quarantine', args: { mac, reason: 'test', dry_run }, caller });

// ---------- item 1: device-type guard fails closed ----------

test('item 1: device list guard', async (t) => {
  await t.test('empty device list => internal_error, no write', async (t2) => {
    const mac = randomMac();
    const e = await handlerEnv(t2, { udm: fakeUdm({ devices: [], clients: [{ macAddress: mac }] }) });
    const res = await e.h.handle(qreq(mac));
    assert.equal(res.error.code, 'internal_error');
    assert.match(res.error.message, /device list was empty/);
    assert.equal(e.udm.creates.length, 0);
    assert.ok(!e.lines().some((l) => l.phase === 'intent'));
    assert.equal(e.lines().at(-1).detail, 'internal_error');
  });
  await t.test('a device entry without a valid MAC => internal_error, no write', async (t2) => {
    const mac = randomMac();
    for (const bad of [{ name: 'no mac' }, { macAddress: 'zz:zz' }, { macAddress: 12 }, null, { macAddress: '' }]) {
      const e = await handlerEnv(t2, { udm: fakeUdm({ devices: [{ macAddress: UDM_MAC }, bad], clients: [{ macAddress: mac }] }) });
      const res = await e.h.handle(qreq(mac));
      assert.equal(res.error.code, 'internal_error', JSON.stringify(bad));
      assert.equal(e.udm.creates.length, 0);
    }
  });
  await t.test('device MACs match regardless of separators and case', async (t2) => {
    const mac = randomMac();
    const forms = [mac.toUpperCase().replace(/:/g, '-'), mac.replace(/:/g, ''), mac.toUpperCase(), mac.replace(/:/g, '.')];
    for (const form of forms) {
      const e = await handlerEnv(t2, { udm: fakeUdm({ devices: [{ macAddress: UDM_MAC }, { macAddress: form }], clients: [{ macAddress: mac }] }) });
      assert.equal((await e.h.handle(qreq(mac))).error.code, 'never_touch', form);
      assert.equal(e.udm.creates.length, 0);
    }
  });
  await t.test('client MACs with dashes still count as known', async (t2) => {
    const mac = randomMac();
    const e = await handlerEnv(t2, { dryRun: true, udm: fakeUdm({ clients: [{ macAddress: mac.toUpperCase().replace(/:/g, '-') }] }) });
    const res = await e.h.handle(qreq(mac, true));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.dry_run, true);
  });
  await t.test('macKey', () => {
    assert.equal(macKey('AA-BB-CC-DD-EE-FF'), 'aabbccddeeff');
    assert.equal(macKey('aabb.ccdd.eeff'), 'aabbccddeeff');
    for (const bad of ['', 'aa:bb', 'gg:bb:cc:dd:ee:ff', null, 5, 'aa:bb:cc:dd:ee:ff:00']) assert.equal(macKey(bad), null, String(bad));
  });
});

// ---------- item 2: empty never-touch file fails closed ----------

test('item 2: empty or comment-only never-touch file fails closed', async (t) => {
  for (const text of ['', '\n\n', '# only a comment\n', '   # indented\n\n# another\n']) {
    assert.throws(() => parseNeverTouch(text), (e) => e.code === 'config_error' && /no MAC/.test(e.message), JSON.stringify(text));
  }
  const mac = randomMac();
  const e = await handlerEnv(t, { neverTouch: '# Never quarantine these\n', udm: fakeUdm({ clients: [{ macAddress: mac }] }) });
  await assert.rejects(loadNeverTouch(e.ntFile), (err) => err.code === 'config_error');
  const res = await e.h.handle(qreq(mac));
  assert.equal(res.error.code, 'config_error');
  assert.equal(e.udm.creates.length, 0);
  // dry runs are refused too: the check runs before everything else
  assert.equal((await e.h.handle(qreq(mac, true))).error.code, 'config_error');
});

// ---------- item 3: stale requests and the busy cap ----------

test('item 3: staleness, client gone, busy', async (t) => {
  await t.test('request older than the limit => request_stale before the intent line', async (t2) => {
    let nowMs = 0;
    const mac = randomMac();
    const e = await handlerEnv(t2, { udm: fakeUdm({ clients: [{ macAddress: mac }] }), handlerOpts: { clock: () => nowMs } });
    // Changed by second-review item 5: STALE_MS went from 8000 to 4000, so the
    // probe times moved from 8001/7000 to 4001/3000.
    nowMs = 20001;
    const res = await e.h.handle(qreq(mac), { arrivedAt: 0, isGone: () => false });
    assert.equal(res.error.code, 'request_stale');
    assert.equal(e.udm.creates.length, 0);
    assert.ok(!e.lines().some((l) => l.phase === 'intent'));
    assert.equal(e.lines().at(-1).detail, 'request_stale');
    nowMs = 19000;
    assert.equal((await e.h.handle(qreq(mac), { arrivedAt: 0, isGone: () => false })).ok, true);
    assert.equal(e.udm.creates.length, 1);
  });
  await t.test('caller gone => request_stale for a real write; dry run still answers', async (t2) => {
    const mac = randomMac();
    const e = await handlerEnv(t2, { udm: fakeUdm({ clients: [{ macAddress: mac }] }) });
    const gone = { arrivedAt: undefined, isGone: () => true };
    const res = await e.h.handle(qreq(mac), gone);
    assert.equal(res.error.code, 'request_stale');
    assert.match(res.error.message, /went away/);
    assert.equal(e.udm.creates.length, 0);
    assert.equal((await e.h.handle(qreq(mac, true), gone)).data.dry_run, true);
  });
  await t.test('slow pre-checks push a request past the limit => refused', async (t2) => {
    const mac = randomMac();
    const udm = fakeUdm({ clients: [{ macAddress: mac }], deviceGate: () => new Promise((r) => setTimeout(r, 150)) });
    const e = await handlerEnv(t2, { udm, handlerOpts: { staleMs: 100 } });
    assert.equal((await e.h.handle(qreq(mac))).error.code, 'request_stale');
    assert.equal(udm.creates.length, 0);
  });
  await t.test('more than maxWaiting queued quarantines => busy', async (t2) => {
    const macs = [randomMac(), randomMac(), randomMac()];
    let open;
    const gate = new Promise((r) => (open = r));
    const udm = fakeUdm({ clients: macs.map((m) => ({ macAddress: m })), deviceGate: () => gate });
    const e = await handlerEnv(t2, { dryRun: true, udm, handlerOpts: { maxWaiting: 1 } });
    const p1 = e.h.handle(qreq(macs[0], true));
    await new Promise((r) => setImmediate(r)); // first one is now running
    const p2 = e.h.handle(qreq(macs[1], true)); // waiting: 1
    // over the cap; raced against a timer so a regression fails instead of hanging
    const r3 = await Promise.race([e.h.handle(qreq(macs[2], true)), new Promise((r) => setTimeout(() => r({ queued: true }), 1000))]);
    open();
    assert.equal(r3.error && r3.error.code, 'busy', JSON.stringify(r3));
    assert.equal((await p1).ok, true);
    assert.equal((await p2).ok, true);
    assert.ok(e.lines().some((l) => l.detail === 'busy'));
  });
});

// ---------- item 6 and 8: audit integrity ----------

test('item 6: intent and outcome hashes go to stderr; request lines do not', async (t) => {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const log = await AuditLog.open(path.join(d, 'a.jsonl'));
  let intent;
  let outcome;
  let req;
  const err = await captureStderr(async () => {
    req = await log.append({ txn: 't0', phase: 'request', result: 'dry_run' });
    intent = await log.append({ txn: 't1', phase: 'intent', result: 'pending' });
    outcome = await log.append({ txn: 't1', phase: 'outcome', result: 'created' });
  });
  assert.ok(err.includes(`audit intent txn=t1 result=pending hash=${intent.hash}`), err);
  assert.ok(err.includes(`audit outcome txn=t1 result=created hash=${outcome.hash}`), err);
  assert.ok(!err.includes(req.hash));
});

test('item 6: broken chain refuses real writes, dry run works, status says so', async (t) => {
  const mac = randomMac();
  const tampered = JSON.stringify({ ts: 'x', txn: 'a', phase: 'request', prev: '0'.repeat(64), hash: 'f'.repeat(64) }) + '\n';
  const e = await handlerEnv(t, { auditText: tampered, udm: fakeUdm({ clients: [{ macAddress: mac }] }) });
  assert.equal(e.audit.chainOk, false);
  const res = await e.h.handle(qreq(mac));
  assert.equal(res.error.code, 'config_error');
  assert.match(res.error.message, /audit log/);
  assert.equal(e.udm.creates.length, 0);
  assert.equal((await e.h.handle(qreq(mac, true))).data.dry_run, true);
  const st = await e.h.handle({ v: 1, action: 'status', args: {}, caller: HOST });
  assert.equal(st.data.audit_chain_ok, false);
  assert.equal(st.data.real_writes_refused, true);
  assert.match(st.data.warning, /BROKEN/);
  assert.match(st.data.warning, /real writes are refused/);
});

test('item 8: short writes are completed', async (t) => {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const p = path.join(d, 'a.jsonl');
  const log = await AuditLog.open(p);
  let calls = 0;
  await withPatched('write', (orig) => function (buf, off, len, ...rest) {
    calls += 1;
    return orig.call(this, buf, off, Math.min(len, 7), ...rest);
  }, async () => {
    await log.append({ txn: 't1', phase: 'request', result: 'dry_run', detail: 'a fairly long detail string' });
    await log.append({ txn: 't2', phase: 'intent', result: 'pending' });
  });
  assert.ok(calls > 10, 'the write loop ran many times');
  const re = await AuditLog.open(p);
  assert.equal(re.chainOk, true);
  assert.equal(re.count, 2);
  assert.equal(await log.integrity(), null);
});

test('item 8: a zero-byte write is an error, not an endless loop', async (t) => {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const log = await AuditLog.open(path.join(d, 'a.jsonl'));
  await withPatched('write', () => async function () { return { bytesWritten: 0 }; }, async () => {
    await assert.rejects(log.append({ txn: 't1', phase: 'intent' }), /short write/);
  });
  assert.equal(log.count, 0);
});

test('item 8: a partial line blocks real writes', async (t) => {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const log = await AuditLog.open(path.join(d, 'a.jsonl'));
  let n = 0;
  await withPatched('write', (orig) => function (buf, off, len, ...rest) {
    n += 1;
    if (n === 1) return orig.call(this, buf, off, 5, ...rest);
    return Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  }, async () => {
    await assert.rejects(log.append({ txn: 't1', phase: 'intent' }), /disk full/);
  });
  assert.equal(log.chainOk, false);
  assert.match(log.problem, /partial line/);
  await assert.rejects(log.append({ txn: 't2', phase: 'intent' }, new Date(), { requireIntact: true }), AuditIntegrityError);
});

test('item 8: sync failure after the write keeps the chain consistent and propagates', async (t) => {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const p = path.join(d, 'a.jsonl');
  const log = await AuditLog.open(p);
  let failed = false;
  await withPatched('sync', (orig) => function (...a) {
    if (!failed) {
      failed = true;
      return Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }));
    }
    return orig.apply(this, a);
  }, async () => {
    await assert.rejects(log.append({ txn: 't1', phase: 'intent', result: 'pending' }), /EIO/);
    const second = await log.append({ txn: 't2', phase: 'request', result: 'dry_run' });
    const first = log.entries.find((e) => e.txn === 't1');
    assert.ok(first, 'the line that reached the file is in the in-memory chain');
    assert.equal(second.prev, first.hash);
  });
  assert.equal((await AuditLog.open(p)).chainOk, true);
  assert.equal(await log.integrity(), null);
});

test('item 8: intent sync failure => no POST, internal_error, txn closed as failed', async (t) => {
  const mac = randomMac();
  const e = await handlerEnv(t, { udm: fakeUdm({ clients: [{ macAddress: mac }] }) });
  let failed = false;
  const res = await withPatched('sync', (orig) => function (...a) {
    if (!failed) {
      failed = true;
      return Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' }));
    }
    return orig.apply(this, a);
  }, () => e.h.handle(qreq(mac)));
  assert.equal(res.error.code, 'internal_error');
  assert.equal(e.udm.creates.length, 0);
  const lines = e.lines();
  assert.deepEqual(lines.map((l) => l.phase), ['intent', 'outcome']);
  assert.equal(lines[1].result, 'failed');
  assert.match(lines[1].detail, /not sent/);
});

test('item 8: audit file removed while running => real writes refused, not recreated', async (t) => {
  const mac = randomMac();
  const e = await handlerEnv(t, { udm: fakeUdm({ clients: [{ macAddress: mac }] }) });
  await e.h.handle(qreq(mac, true));
  fs.unlinkSync(e.auditPath);
  const res = await e.h.handle(qreq(mac));
  assert.equal(res.error.code, 'config_error');
  assert.equal(e.udm.creates.length, 0);
  assert.ok(!fs.existsSync(e.auditPath), 'the audit file was not silently recreated');
  // Changed by second-review items 3 and 6: once the file is missing nothing
  // more is appended, and a dry run whose audit line cannot be written is an
  // error, not ok. It used to answer ok with an audit_entry that did not exist.
  const dry = await e.h.handle(qreq(mac, true));
  assert.equal(dry.error.code, 'internal_error');
  assert.match(dry.error.message, /dry run was not recorded/);
  assert.ok(!fs.existsSync(e.auditPath), 'still not recreated');
  const st = await e.h.handle({ v: 1, action: 'status', args: {}, caller: HOST });
  assert.equal(st.data.audit_chain_ok, false);
  assert.match(st.data.warning, /missing/);
});

test('item 8: audit file changed or replaced outside the broker => real writes refused', async (t) => {
  await t.test('appended by someone else', async (t2) => {
    const mac = randomMac();
    const e = await handlerEnv(t2, { udm: fakeUdm({ clients: [{ macAddress: mac }] }) });
    await e.h.handle(qreq(mac, true));
    fs.appendFileSync(e.auditPath, '{"forged":true}\n');
    const size = fs.statSync(e.auditPath).size;
    assert.equal((await e.h.handle(qreq(mac))).error.code, 'config_error');
    assert.equal(e.udm.creates.length, 0);
    assert.ok(!fs.readFileSync(e.auditPath, 'utf8').slice(size).includes('"intent"'), 'no intent line written');
  });
  await t.test('replaced with another file', async (t2) => {
    const d = tmpDir();
    t2.after(() => fs.rmSync(d, { recursive: true, force: true }));
    const p = path.join(d, 'a.jsonl');
    const log = await AuditLog.open(p);
    await log.append({ txn: 't', phase: 'request' });
    fs.writeFileSync(p + '.new', fs.readFileSync(p));
    fs.renameSync(p + '.new', p);
    assert.match(await log.integrity(), /replaced/);
    await assert.rejects(log.append({ txn: 'u', phase: 'intent' }, new Date(), { requireIntact: true }), AuditIntegrityError);
  });
  await t.test('first write at startup still creates the file', async (t2) => {
    const d = tmpDir();
    t2.after(() => fs.rmSync(d, { recursive: true, force: true }));
    const p = path.join(d, 'new.jsonl');
    const log = await AuditLog.open(p);
    await log.append({ txn: 't', phase: 'intent' }, new Date(), { requireIntact: true });
    assert.equal(log.chainOk, true);
  });
});

// ---------- item 7: memory bound, rate-limited stderr, pre-envelope not audited ----------

test('item 7: memory keeps all intents/outcomes plus the last 500 other entries', async (t) => {
  const d = tmpDir();
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const p = path.join(d, 'a.jsonl');
  const log = await AuditLog.open(p);
  await log.append({ txn: 'w1', phase: 'intent', mac: 'm1' });
  await log.append({ txn: 'w1', phase: 'outcome', result: 'created' });
  let max = 0;
  for (let i = 0; i < 750; i++) {
    await log.append({ txn: `r${i}`, phase: 'request', result: 'refused' });
    max = Math.max(max, log.entries.length);
  }
  assert.ok(max <= MAX_OTHER + 100 + 2, `bounded (${max})`);
  assert.equal(log.count, 752, 'count is still every line');
  const kept = log.entries;
  assert.ok(kept.some((e) => e.phase === 'intent') && kept.some((e) => e.phase === 'outcome'));
  assert.equal(kept.at(-1).txn, 'r749');
  assert.equal(log.realWriteTimes().length, 1);
  const re = await AuditLog.open(p);
  assert.equal(re.entries.length, MAX_OTHER + 2);
  assert.equal(re.summarize(200).at(-1).result, 'refused');
  assert.equal(re.summarize(MAX_OTHER + 10).find((s) => s.mac === 'm1').result, 'created', 'old write still collapsed');
});

test('item 7: rate-limited stderr logger', async () => {
  let now = 0;
  const log = rateLimitedLogger(3, 1000, () => now);
  const out = await captureStderr(async () => {
    const results = [];
    for (let i = 0; i < 10; i++) results.push(log(`noise ${i}`));
    assert.deepEqual(results, [true, true, true, false, false, false, false, false, false, false]);
    now = 1500;
    assert.equal(log('after'), true);
  });
  assert.equal((out.match(/noise/g) || []).length, 3);
  assert.match(out, /7 similar lines suppressed/);
});

test('item 7: pre-envelope failures are not audited (handler level)', async (t) => {
  const e = await handlerEnv(t);
  await captureStderr(async () => {
    for (const line of ['{bad', '[]', 'null', '{"v":2,"action":"status","args":{},"caller":{}}', '{"v":1,"action":"status","caller":{}}']) {
      assert.equal((await e.h.handleLine(line)).error.code, 'bad_request');
    }
  });
  assert.equal(e.audit.count, 0);
  assert.ok(!fs.existsSync(e.auditPath) || fs.readFileSync(e.auditPath, 'utf8') === '');
});

// ---------- socket-level: items 3, 7, 11 (fake UDM object, no TLS needed) ----------

async function socketEnv(t, { dryRun = false, udm, brokerOpts = {} } = {}) {
  const e = await handlerEnv(t, { dryRun, udm });
  const broker = await startBroker({ config: e.config, apiKey: 'unused-key-123', udm: e.udm, audit: e.audit, verifyDelayMs: 0, ...brokerOpts });
  t.after(() => broker.close());
  return { ...e, broker, sock: e.config.socket_path };
}

test('item 7: connection cap, total read deadline, unparsed requests not audited', async (t) => {
  const e = await socketEnv(t, { brokerOpts: { readTimeoutMs: 300 } });
  assert.equal(e.broker.server.maxConnections, MAX_CONNECTIONS);
  assert.equal(MAX_CONNECTIONS, 16);
  // trickle a byte every 50ms: an idle timer would never fire, the total deadline does
  const start = Date.now();
  const raw = await new Promise((resolve) => {
    const s = net.connect(e.sock);
    let out = '';
    const iv = setInterval(() => { if (!s.destroyed) s.write('x'); }, 50);
    s.on('data', (d) => (out += d));
    s.on('error', () => {});
    s.on('close', () => { clearInterval(iv); resolve(out); });
  });
  const elapsed = Date.now() - start;
  const res = checkReply(null, raw);
  assert.equal(res.error.code, 'bad_request');
  assert.match(res.error.message, /in time/);
  assert.ok(elapsed < 1500, `closed after ${elapsed}ms`);
  await sendRaw(e.sock, '{bad json\n');
  await sendRaw(e.sock, 'y'.repeat(9000));
  await sendRaw(e.sock, '', { end: true });
  assert.equal(e.audit.count, 0, 'nothing audited for unparsed requests');
});

test('item 7: connections over the cap are dropped without a reply', async (t) => {
  const e = await socketEnv(t, { brokerOpts: { readTimeoutMs: 2000, maxConnections: 2 } });
  const held = [];
  for (let i = 0; i < 2; i++) {
    held.push(await new Promise((r) => { const s = net.connect(e.sock, () => r(s)); s.on('error', () => {}); }));
  }
  const conns = () => new Promise((r) => e.broker.server.getConnections((err, n) => r(err ? -1 : n)));
  await waitFor(async () => (await conns()) === 2, { what: 'both held connections to be accepted' });
  const raw = await sendRaw(e.sock, JSON.stringify({ v: 1, action: 'audit', args: { limit: 1 }, caller: HOST }) + '\n');
  assert.equal(raw, '');
  for (const s of held) s.destroy();
  await waitFor(async () => (await conns()) === 0, { what: 'the held connections to close' });
  const ok = checkReply(null, await sendRaw(e.sock, JSON.stringify({ v: 1, action: 'audit', args: { limit: 1 }, caller: HOST }) + '\n'));
  assert.equal(ok.ok, true);
});

test('item 3: a client that half-closes or vanishes never gets a real write', async (t) => {
  await t.test('FIN after the request => request_stale, no write', async (t2) => {
    const mac = randomMac();
    // Second-review item 9: no timing guess. The device-list GET (a pre-check,
    // before the write step) is held until the broker has processed the
    // client's FIN. Our 'end' listener is added after the broker's own (its
    // connection handler runs first), so when it fires the broker has seen it.
    let sawFin;
    const fin = new Promise((r) => (sawFin = r));
    const e = await socketEnv(t2, { udm: fakeUdm({ clients: [{ macAddress: mac }], deviceGate: () => fin }) });
    e.broker.server.on('connection', (s) => s.once('end', sawFin));
    const raw = await sendRaw(e.sock, JSON.stringify(qreq(mac)) + '\n', { end: true });
    assert.equal(checkReply(null, raw).error.code, 'request_stale');
    assert.equal(e.udm.creates.length, 0);
    assert.ok(!e.lines().some((l) => l.phase === 'intent'), 'no intent line either');
    // a normal client still writes
    const ok = checkReply(null, await sendRaw(e.sock, JSON.stringify(qreq(mac)) + '\n'));
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(e.udm.creates.length, 1);
  });
  await t.test('client destroyed while queued behind another quarantine => no write for it', async (t2) => {
    const [a, b] = [randomMac(), randomMac()];
    let open;
    const gate = new Promise((r) => (open = r));
    let first = true;
    let gateReached = false;
    const udm = fakeUdm({ clients: [{ macAddress: a }, { macAddress: b }], deviceGate: () => (first ? ((first = false), (gateReached = true), gate) : undefined) });
    const e = await socketEnv(t2, { udm });
    // Second-review item 9: wait on conditions, not fixed sleeps. Server-side
    // listeners added here run after the broker's own, so when they fire the
    // broker has already read the request / seen the close.
    const serverSide = [];
    e.broker.server.on('connection', (s) => {
      const rec = { gotLine: false, gone: false };
      serverSide.push(rec);
      s.on('data', () => (rec.gotLine = true));
      s.on('end', () => (rec.gone = true)); // the broker's server is half-open, so a client destroy shows up as 'end'
    });
    const pa = sendRaw(e.sock, JSON.stringify(qreq(a)) + '\n');
    await waitFor(() => gateReached, { what: 'the first quarantine to hold the mutex' });
    const s = net.connect(e.sock, () => s.write(JSON.stringify(qreq(b)) + '\n'));
    s.on('error', () => {});
    await waitFor(() => serverSide[1] && serverSide[1].gotLine, { what: 'the broker to read the second request' });
    s.destroy();
    await waitFor(() => serverSide[1].gone, { what: 'the broker to see the second client go' });
    open();
    assert.equal(checkReply(null, await pa).ok, true);
    await waitFor(() => e.lines().some((l) => l.mac === b && l.detail === 'request_stale'), { what: 'the queued request to be refused' });
    assert.deepEqual(e.udm.creates.map((c) => c.mac), [a]);
  });
});

// If listen unexpectedly succeeds, close it so the failure does not hang the run.
async function expectListenRefused(handler, config, re) {
  const r = await listen({ handler, config }).then(async (x) => { await x.close(); return null; }, (err) => err);
  assert.ok(r instanceof Error, 'listen should have refused');
  assert.match(r.message, re);
}

test('item 11: socket directory must be private', async (t) => {
  const mk = async (t2, dirMode) => {
    const e = await handlerEnv(t2);
    const sub = path.join(e.d, 'run');
    fs.mkdirSync(sub);
    fs.chmodSync(sub, dirMode);
    const config = validateConfig({ ...e.config, socket_path: path.join(sub, 'b.sock') });
    return { e, config };
  };
  await t.test('group-writable directory => refuse', async (t2) => {
    const { e, config } = await mk(t2, 0o770);
    await expectListenRefused(e.h, config, /group- or world-writable/);
    assert.ok(!fs.existsSync(config.socket_path));
  });
  await t.test('world-writable directory => refuse', async (t2) => {
    const { e, config } = await mk(t2, 0o703);
    await expectListenRefused(e.h, config, /group- or world-writable/);
  });
  await t.test('sticky directory => refuse', async (t2) => {
    const { e, config } = await mk(t2, 0o1700);
    await expectListenRefused(e.h, config, /sticky/);
  });
  await t.test('missing directory => refuse', async (t2) => {
    const e = await handlerEnv(t2);
    const config = validateConfig({ ...e.config, socket_path: path.join(e.d, 'nope', 'b.sock') });
    await expectListenRefused(e.h, config, /cannot be used/);
  });
  await t.test('shared tmp directory => refuse', async (t2) => {
    const real = fs.realpathSync(os.tmpdir());
    if (!['/tmp', '/var/tmp', '/dev/shm'].some((p) => real === p || real.startsWith(p + '/'))) {
      t2.skip(`os.tmpdir() is ${real}, not a shared tmp directory`);
      return;
    }
    const e = await handlerEnv(t2);
    const priv = fs.mkdtempSync(path.join(os.tmpdir(), 'ub-'));
    t2.after(() => fs.rmSync(priv, { recursive: true, force: true }));
    const config = validateConfig({ ...e.config, socket_path: path.join(priv, 'b.sock') });
    await expectListenRefused(e.h, config, /shared temporary/);
  });
  await t.test('private 0700 and 0750 directories are fine; socket ends 0660 with the group', async (t2) => {
    for (const mode of [0o700, 0o750]) {
      const { e, config } = await mk(t2, mode);
      const { close } = await listen({ handler: e.h, config });
      const st = fs.statSync(config.socket_path);
      assert.equal(st.mode & 0o777, 0o660);
      assert.equal(st.gid, process.getgid());
      await close();
      fs.rmSync(path.dirname(config.socket_path), { recursive: true, force: true });
    }
  });
});

// ---------- item 9: caller attribution ----------

test('item 9: caller labels cannot be spoofed', async (t) => {
  assert.equal(callerLabel({ kind: 'host' }), 'host');
  assert.equal(callerLabel({ kind: 'host', folder: 'evil' }), 'host');
  assert.equal(callerLabel({ kind: 'agent', folder: 'unifi-manager' }), 'agent:unifi-manager');
  assert.equal(callerLabel({ kind: 'agent', folder: 'host' }), 'agent:host');
  assert.equal(callerLabel({ folder: 'host' }), 'invalid');
  assert.equal(callerLabel({ kind: 'root', folder: 'host' }), 'invalid');
  assert.equal(callerLabel({ kind: 'agent' }), 'invalid');
  assert.equal(callerLabel({ kind: 'agent', folder: 5 }), 'invalid');
  assert.equal(callerLabel(null), 'invalid');
  assert.equal(callerLabel([]), 'invalid');
  assert.equal(callerLabel({ kind: 'agent', folder: 'a\nb' }), 'agent:a?b');

  const e = await handlerEnv(t);
  const res = await e.h.handle({ v: 1, action: 'quarantine', args: { mac: randomMac(), reason: null, dry_run: true }, caller: { kind: 'agent', folder: 'host' } });
  assert.equal(res.error.code, 'caller_not_allowed');
  await e.h.handle({ v: 1, action: 'quarantine', args: {}, caller: { folder: 'host' } });
  const callers = e.lines().map((l) => l.caller);
  assert.deepEqual(callers, ['agent:host', 'invalid']);
  assert.ok(!callers.includes('host'));
});

test('third review: drain() waits for an in-flight write', async (t) => {
  const mac = randomMac();
  let open;
  const gate = new Promise((r) => (open = r));
  const e = await handlerEnv(t, { udm: fakeUdm({ clients: [{ macAddress: mac }], deviceGate: () => gate }) });
  const p = e.h.handle(qreq(mac));
  await new Promise((r) => setImmediate(r));
  let drained = false;
  const d = e.h.drain().then(() => { drained = true; });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(drained, false);
  open();
  await p; await d;
  assert.equal(drained, true);
});
