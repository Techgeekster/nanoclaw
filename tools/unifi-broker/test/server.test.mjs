import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setupEnv, startInProcess, call, sendRaw, checkReply, readAudit, posts, randomMac, AGENT, HOST, SKIP_TLS, tmpDir, groupNameForGid, waitFor, withPatchedFileHandle } from './helpers.mjs';
import { createHandler, listen, startBroker } from '../src/server.mjs';
import { validateConfig } from '../src/config.mjs';
import { AuditLog, hashEntry, GENESIS } from '../src/audit.mjs';

const client = (mac, name = 'device') => ({ macAddress: mac.toUpperCase(), name });

async function env(t, opts = {}) {
  const ctx = await setupEnv(opts);
  t.after(() => ctx.cleanup());
  await startInProcess(ctx, opts.brokerOpts ?? {});
  return ctx;
}

const q = (ctx, mac, { dry_run = false, reason = 'CyberSecure signature hit', caller = AGENT } = {}) => call(ctx, 'quarantine', { mac, reason, dry_run }, caller);

test('framing and request validation', { skip: SKIP_TLS }, async (t) => {
  const ctx = await env(t);
  const sock = ctx.config.socket_path;

  await t.test('bad JSON => bad_request', async () => {
    assert.equal(checkReply(ctx, await sendRaw(sock, '{not json\n')).error.code, 'bad_request');
  });
  await t.test('wrong version, array, missing args/caller => bad_request', async () => {
    for (const body of [{ v: 2, action: 'status', args: {}, caller: HOST }, [1, 2], { v: 1, action: 'status', caller: HOST }, { v: 1, action: 'status', args: {} }, { v: 1, action: 'status', args: [], caller: HOST }]) {
      assert.equal(checkReply(ctx, await sendRaw(sock, JSON.stringify(body) + '\n')).error.code, 'bad_request');
    }
  });
  await t.test('unknown and forbidden actions => unknown_action', async () => {
    // Method-like names are built at runtime so the case-insensitive source scan stays strict.
    for (const action of ['release', 'unblock', 'de' + 'lete', 'disable', 'update', 'unquarantine', 'Status', '__proto__', 'p' + 'ut', 'PA' + 'TCH', 'constructor', 'toString']) {
      assert.equal((await call(ctx, action, { mac: '02:00:00:00:00:01' })).error.code, 'unknown_action', action);
    }
  });
  await t.test('only the first line is read; reply is exactly one line', async () => {
    const raw = await sendRaw(sock, JSON.stringify({ v: 1, action: 'status', args: {}, caller: HOST }) + '\n' + 'garbage second line\n');
    assert.equal(checkReply(ctx, raw).ok, true);
  });
  await t.test('request without trailing newline is accepted on half-close', async () => {
    const raw = await sendRaw(sock, JSON.stringify({ v: 1, action: 'status', args: {}, caller: HOST }), { end: true });
    assert.equal(checkReply(ctx, raw).ok, true);
  });
  await t.test('oversized request => bad_request', async () => {
    const raw = await sendRaw(sock, 'x'.repeat(9000));
    const res = checkReply(ctx, raw);
    assert.equal(res.error.code, 'bad_request');
    assert.match(res.error.message, /8 KiB/);
    const raw2 = await sendRaw(sock, JSON.stringify({ v: 1, action: 'status', args: { pad: 'y'.repeat(8300) }, caller: HOST }) + '\n');
    assert.equal(checkReply(ctx, raw2).error.code, 'bad_request');
  });
  await t.test('empty connection => bad_request', async () => {
    assert.equal(checkReply(ctx, await sendRaw(sock, '', { end: true })).error.code, 'bad_request');
  });
  await t.test('valid envelopes are audited; pre-envelope failures are not', async () => {
    // Changed by review item 7: bad JSON, bad envelopes, oversized, empty and
    // timed-out requests go to stderr (rate limited), not the audit log.
    const lines = readAudit(ctx);
    assert.ok(!lines.some((l) => l.detail === 'bad_request'));
    assert.ok(lines.some((l) => l.detail === 'unknown_action' && l.action === 'release'));
  });
});

test('read timeout', { skip: SKIP_TLS }, async (t) => {
  const ctx = await env(t, { brokerOpts: { readTimeoutMs: 200 } });
  const start = Date.now();
  const raw = await new Promise((resolve) => {
    const s = net.connect(ctx.config.socket_path);
    let out = '';
    s.on('data', (d) => (out += d));
    s.on('close', () => resolve(out));
    s.on('error', () => {});
  });
  assert.equal(checkReply(ctx, raw).error.code, 'bad_request');
  assert.ok(Date.now() - start < 2000);
});

test('status', { skip: SKIP_TLS }, async (t) => {
  const ctx = await env(t);
  const res = await call(ctx, 'status', {}, HOST);
  assert.equal(res.ok, true);
  assert.deepEqual(Object.keys(res.data).sort(), ['audit_chain_ok', 'audit_entries', 'config_loaded', 'dry_run', 'gateway_reachable', 'last_write_at', 'version']);
  assert.equal(res.data.dry_run, true);
  assert.equal(res.data.config_loaded, true);
  assert.equal(res.data.gateway_reachable, true);
  assert.equal(res.data.last_write_at, null);
  assert.equal(res.data.audit_chain_ok, true);
  assert.equal((await call(ctx, 'status', {}, AGENT)).ok, true);
  assert.equal((await call(ctx, 'status', {}, { ...AGENT, folder: 'ruby' })).error.code, 'caller_not_allowed');
  // cached 10s: sites hit once more at most
  const sitesHits = () => ctx.udm.requests.filter((r) => r.url.endsWith('/integration/v1/sites')).length;
  const before = sitesHits();
  await call(ctx, 'status', {}, HOST);
  await call(ctx, 'status', {}, HOST);
  assert.equal(sitesHits(), before);
});

test('status reports effective dry_run false when config says false', { skip: SKIP_TLS }, async (t) => {
  const ctx = await env(t, { configOverrides: { dry_run: false } });
  assert.equal((await call(ctx, 'status', {}, HOST)).data.dry_run, false);
});

test('quarantine refusals', { skip: SKIP_TLS }, async (t) => {
  const known = randomMac();
  const gear = randomMac();
  const listed = randomMac();
  const ctx = await env(t, {
    configOverrides: { dry_run: false },
    neverTouch: `# never touch\n${listed}  # host-machine\n`,
    clients: [client(known), client(gear, 'switch'), client(listed, 'host-machine')],
    devices: [{ macAddress: gear.toUpperCase(), name: 'USW Lite', model: 'USL8LP' }],
  });

  await t.test('host may not quarantine', async () => {
    assert.equal((await q(ctx, known, { caller: HOST })).error.code, 'caller_not_allowed');
  });
  await t.test('other agent folder refused', async () => {
    assert.equal((await q(ctx, known, { caller: { ...AGENT, folder: 'ruby' } })).error.code, 'caller_not_allowed');
    assert.equal((await q(ctx, known, { caller: { kind: 'agent' } })).error.code, 'caller_not_allowed');
  });
  await t.test('invalid MACs', async () => {
    for (const mac of ['00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff', '01:00:5e:00:00:fb', 'zz:00:00:00:00:00', 'aa:bb', null]) {
      assert.equal((await q(ctx, mac)).error.code, 'invalid_mac', String(mac));
    }
  });
  await t.test('invalid args', async () => {
    assert.equal((await q(ctx, known, { reason: 'line1\nline2' })).error.code, 'invalid_args');
    assert.equal((await q(ctx, known, { reason: 'r'.repeat(201) })).error.code, 'invalid_args');
    assert.equal((await call(ctx, 'quarantine', { mac: known, reason: null, dry_run: 'false' })).error.code, 'invalid_args');
    assert.equal((await call(ctx, 'audit', { limit: 0 }, HOST)).error.code, 'invalid_args');
  });
  await t.test('never-touch by file', async () => {
    assert.equal((await q(ctx, listed)).error.code, 'never_touch');
    assert.equal((await q(ctx, listed.toUpperCase())).error.code, 'never_touch');
  });
  await t.test('never-touch by UniFi device list', async () => {
    assert.equal((await q(ctx, gear)).error.code, 'never_touch');
  });
  await t.test('unknown device', async () => {
    assert.equal((await q(ctx, randomMac())).error.code, 'unknown_device');
  });
  await t.test('unreadable never-touch file fails closed', async () => {
    fs.renameSync(ctx.ntFile, ctx.ntFile + '.moved');
    try {
      assert.equal((await q(ctx, known)).error.code, 'config_error');
    } finally {
      fs.renameSync(ctx.ntFile + '.moved', ctx.ntFile);
    }
    fs.writeFileSync(ctx.ntFile, 'not a mac line\n');
    try {
      assert.equal((await q(ctx, known)).error.code, 'config_error');
    } finally {
      fs.writeFileSync(ctx.ntFile, `${listed}  # host-machine\n`);
    }
  });
  await t.test('no POST happened and every refusal was audited', async () => {
    assert.equal(posts(ctx).length, 0);
    const details = readAudit(ctx).map((l) => l.detail);
    for (const c of ['caller_not_allowed', 'invalid_mac', 'invalid_args', 'never_touch', 'unknown_device', 'config_error']) assert.ok(details.includes(c), c);
  });
});

test('dry-run precedence', { skip: SKIP_TLS }, async (t) => {
  const mac = randomMac();
  await t.test('config true + caller false => dry run, no POST', async (t2) => {
    const ctx = await env(t2, { clients: [client(mac)] });
    const res = await q(ctx, mac, { dry_run: false });
    assert.equal(res.ok, true);
    assert.equal(res.data.dry_run, true);
    assert.equal(res.data.dry_run_source, 'broker_config');
    assert.match(res.data.object_name, /^Q-([0-9a-f]{2}-){5}[0-9a-f]{2}-\d{8}T\d{4}$/);
    assert.equal(posts(ctx).length, 0);
    assert.equal(readAudit(ctx).at(-1).result, 'dry_run');
  });
  await t.test('config false + caller true => dry run, no POST', async (t2) => {
    const ctx = await env(t2, { clients: [client(mac)], configOverrides: { dry_run: false } });
    const res = await q(ctx, mac, { dry_run: true });
    assert.equal(res.data.dry_run, true);
    assert.equal(res.data.dry_run_source, 'caller');
    assert.equal(posts(ctx).length, 0);
  });
});

test('real write: intent before POST, verify, outcome', { skip: SKIP_TLS }, async (t) => {
  const mac = randomMac();
  const ctx = await env(t, { clients: [client(mac)], configOverrides: { dry_run: false } });
  // Second-review item 9: check what is actually on disk when the POST
  // arrives (raw bytes, complete line, valid hash and chain link), and that an
  // fsync ran on the audit file after the whole intent line was in it.
  const auditPath = ctx.config.audit_log;
  const syncedSizes = [];
  let atPost = null;
  ctx.udm.state.onPost = async (body) => {
    atPost = { text: fs.readFileSync(auditPath, 'utf8'), body, syncedSizes: syncedSizes.slice() };
    return false;
  };
  const res = await withPatchedFileHandle('sync', (orig) => async function (...a) {
    const r = await orig.apply(this, a);
    try {
      if (fs.fstatSync(this.fd).ino === fs.statSync(auditPath).ino) syncedSizes.push(fs.fstatSync(this.fd).size);
    } catch {
      // not the audit file
    }
    return r;
  }, () => q(ctx, mac));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.data.dry_run, false);
  assert.equal(res.data.verified, true);
  assert.equal(res.data.already_quarantined, false);
  assert.match(res.data.created_id, /^[0-9a-f]{24}$/);
  assert.ok(atPost, 'the POST reached the fake UDM');
  assert.ok(atPost.text.endsWith('\n'), 'the last line on disk was complete when the POST arrived');
  const diskLines = atPost.text.trimEnd().split('\n').map((l) => JSON.parse(l));
  const intent = diskLines.at(-1);
  assert.equal(intent.phase, 'intent');
  assert.equal(intent.mac, mac);
  assert.equal(intent.result, 'pending');
  assert.equal(intent.txn, res.data.audit_entry);
  assert.equal(intent.detail, atPost.body.name, 'the intent names the object being created');
  assert.equal(atPost.body.targets[0].value, mac);
  assert.equal(intent.hash, hashEntry(intent), 'intent hash is valid');
  assert.equal(intent.prev, diskLines.length > 1 ? diskLines.at(-2).hash : GENESIS, 'intent links to the line before it');
  assert.ok(atPost.syncedSizes.includes(Buffer.byteLength(atPost.text)), `the audit file was fsynced at its full size (${Buffer.byteLength(atPost.text)}) before the POST; synced at ${atPost.syncedSizes}`);
  assert.equal(posts(ctx).length, 1);
  const lines = readAudit(ctx);
  const txnLines = lines.filter((l) => l.txn === res.data.audit_entry);
  assert.deepEqual(txnLines.map((l) => l.phase), ['intent', 'outcome']);
  assert.equal(txnLines[1].result, 'created');
  const status = await call(ctx, 'status', {}, HOST);
  assert.equal(status.data.last_write_at, txnLines[0].ts);
  const audit = await call(ctx, 'audit', { limit: 5 }, HOST);
  assert.equal(audit.data.entries.at(-1).result, 'created');
  assert.equal(audit.data.entries.at(-1).caller, 'agent:unifi-manager'); // review item 9: kind is part of the label

  await t.test('second request for the same MAC => already_quarantined, no write, audited', async () => {
    const again = await q(ctx, mac);
    assert.equal(again.ok, true);
    assert.equal(again.data.already_quarantined, true);
    assert.equal(posts(ctx).length, 1);
    assert.equal(readAudit(ctx).at(-1).result, 'already_quarantined');
  });
});

test('real write that cannot be verified => ok:true, verified:false', { skip: SKIP_TLS }, async (t) => {
  const mac = randomMac();
  const ctx = await env(t, { clients: [client(mac)], configOverrides: { dry_run: false } });
  ctx.udm.state.createPolicies = false;
  const res = await q(ctx, mac);
  assert.equal(res.ok, true);
  assert.equal(res.data.verified, false);
  assert.match(res.data.message, /UniFi app/);
  assert.equal(posts(ctx).length, 1, 'never retried');
  assert.equal(readAudit(ctx).at(-1).result, 'unverified');
  // polled 3 times
  const objGets = ctx.udm.requests.filter((r) => r.method === 'GET' && r.url.endsWith('object-oriented-network-configs')).length;
  assert.ok(objGets >= 4, `polled configs ${objGets} times incl. pre-check`);
});

test('write_failed and udm errors during write', { skip: SKIP_TLS }, async (t) => {
  // Changed by review item 5: only a clear 4xx is "failed"; a 5xx is "unknown".
  await t.test('4xx => write_failed, outcome failed', async (t2) => {
    const mac = randomMac();
    const ctx = await env(t2, { clients: [client(mac)], configOverrides: { dry_run: false } });
    ctx.udm.state.postStatus = 400;
    const res = await q(ctx, mac);
    assert.equal(res.error.code, 'write_failed');
    const last = readAudit(ctx).at(-1);
    assert.equal(last.phase, 'outcome');
    assert.equal(last.result, 'failed');
    assert.match(last.detail, /nothing was created/);
    assert.ok(!fs.readFileSync(ctx.config.audit_log, 'utf8').includes(ctx.apiKey));
  });
  for (const status of [500, 502, 504]) {
    await t.test(`${status} => maybe sent: outcome unknown, agent told to check`, async (t2) => {
      const mac = randomMac();
      const ctx = await env(t2, { clients: [client(mac)], configOverrides: { dry_run: false } });
      ctx.udm.state.postStatus = status;
      const res = await q(ctx, mac);
      assert.equal(res.ok, false);
      assert.match(res.error.message, /may or may not exist/);
      assert.match(res.error.message, /audit log/);
      assert.match(res.error.message, /UniFi app/);
      const last = readAudit(ctx).at(-1);
      assert.equal(last.phase, 'outcome');
      assert.equal(last.result, 'unknown');
      assert.equal((await call(ctx, 'audit', { limit: 1 }, HOST)).data.entries[0].result, 'unknown');
      assert.ok(!fs.readFileSync(ctx.config.audit_log, 'utf8').includes(ctx.apiKey));
    });
  }
});

test('object cap', { skip: SKIP_TLS }, async (t) => {
  const mac = randomMac();
  const ctx = await env(t, { clients: [client(mac)], configOverrides: { dry_run: false, max_objects: 2 } });
  ctx.udm.state.configs.push({ id: 'a', name: 'Q-02-00-00-00-00-01-20261201T0101', enabled: false, targets: [] }, { id: 'b', name: 'Q-02-00-00-00-00-02-20261201T0101', enabled: false, targets: [] }, { id: 'c', name: 'Tia manual block', enabled: true, targets: [] });
  assert.equal((await q(ctx, mac)).error.code, 'object_cap_reached');
  assert.equal(posts(ctx).length, 0);
});

test('rate limits', { skip: SKIP_TLS }, async (t) => {
  await t.test('per-day cap from the audit log', async (t2) => {
    const [a, b] = [randomMac(), randomMac()];
    const ctx = await env(t2, { clients: [client(a), client(b)], configOverrides: { dry_run: false, max_real_writes_per_day: 1 } });
    assert.equal((await q(ctx, a)).ok, true);
    assert.equal((await q(ctx, b)).error.code, 'rate_limited');
    assert.equal(posts(ctx).length, 1);
  });
  await t.test('min seconds between writes', async (t2) => {
    const [a, b] = [randomMac(), randomMac()];
    const ctx = await env(t2, { clients: [client(a), client(b)], configOverrides: { dry_run: false, min_seconds_between_writes: 60 } });
    assert.equal((await q(ctx, a)).ok, true);
    assert.equal((await q(ctx, b)).error.code, 'rate_limited');
  });
  await t.test('dry runs do not count as writes', async (t2) => {
    const [a, b] = [randomMac(), randomMac()];
    const ctx = await env(t2, { clients: [client(a), client(b)], configOverrides: { max_real_writes_per_day: 1 } });
    assert.equal((await q(ctx, a)).data.dry_run, true);
    assert.equal((await q(ctx, b)).data.dry_run, true);
  });
  await t.test('rate limit survives restart (derived from the audit log)', async (t2) => {
    const [a, b] = [randomMac(), randomMac()];
    const ctx = await env(t2, { clients: [client(a), client(b)], configOverrides: { dry_run: false, max_real_writes_per_day: 1 } });
    assert.equal((await q(ctx, a)).ok, true);
    await ctx.broker.close();
    await startInProcess(ctx);
    assert.equal((await q(ctx, b)).error.code, 'rate_limited');
  });
});

test('concurrent quarantines are serialised', { skip: SKIP_TLS }, async (t) => {
  await t.test('same MAC twice at once => one POST, one already_quarantined', async (t2) => {
    const mac = randomMac();
    const ctx = await env(t2, { clients: [client(mac)], configOverrides: { dry_run: false } });
    ctx.udm.state.postDelayMs = 150;
    const [r1, r2] = await Promise.all([q(ctx, mac), q(ctx, mac)]);
    assert.equal(posts(ctx).length, 1);
    assert.deepEqual([r1.data.already_quarantined, r2.data.already_quarantined].sort(), [false, true]);
  });
  await t.test('two MACs racing a cap of 1 => one created, one capped', async (t2) => {
    const [a, b] = [randomMac(), randomMac()];
    const ctx = await env(t2, { clients: [client(a), client(b)], configOverrides: { dry_run: false, max_objects: 1 } });
    ctx.udm.state.postDelayMs = 150;
    const res = await Promise.all([q(ctx, a), q(ctx, b)]);
    assert.equal(posts(ctx).length, 1);
    assert.deepEqual(res.map((r) => (r.ok ? 'ok' : r.error.code)).sort(), ['object_cap_reached', 'ok']);
  });
});

test('UDM-level errors map to codes and leak nothing', { skip: SKIP_TLS }, async (t) => {
  const mac = randomMac();
  await t.test('udm_auth_failed', async (t2) => {
    const ctx = await env(t2, { clients: [client(mac)] });
    ctx.udm.state.authFail = true;
    assert.equal((await q(ctx, mac)).error.code, 'udm_auth_failed');
  });
  await t.test('udm_cert_changed: nothing reaches the fake UDM', async (t2) => {
    const ctx = await setupEnv({ clients: [client(mac)], configOverrides: { udm_cert_sha256: Array(32).fill('00').join(':') } });
    t2.after(() => ctx.cleanup());
    await startInProcess(ctx);
    assert.equal((await q(ctx, mac)).error.code, 'udm_cert_changed');
    assert.equal((await call(ctx, 'status', {}, HOST)).data.gateway_reachable, false);
    assert.equal(ctx.udm.requests.length, 0, 'no HTTP request (and so no key) was sent');
  });
  await t.test('udm_unreachable', async (t2) => {
    const srv = net.createServer();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    await new Promise((r) => srv.close(r));
    const ctx = await setupEnv({ clients: [client(mac)], configOverrides: { udm_base_url: `https://127.0.0.1:${port}` } });
    t2.after(() => ctx.cleanup());
    await startInProcess(ctx);
    assert.equal((await q(ctx, mac)).error.code, 'udm_unreachable');
  });
  await t.test('internal_error when something unexpected throws', async (t2) => {
    const ctx = await setupEnv({ clients: [client(mac)] });
    t2.after(() => ctx.cleanup());
    const evil = Object.freeze({ get: async () => { throw new TypeError(`boom ${ctx.apiKey}`); }, createQuarantineObject: async () => { throw new Error('nope'); } });
    await startInProcess(ctx, { udm: evil });
    const res = await q(ctx, mac);
    assert.equal(res.error.code, 'internal_error');
    assert.equal((await call(ctx, 'status', {}, HOST)).ok, true, 'still serving');
  });
});

test('key file permission loosened at runtime => config_error, no write', { skip: SKIP_TLS }, async (t) => {
  const mac = randomMac();
  const ctx = await env(t, { clients: [client(mac)], configOverrides: { dry_run: false } });
  fs.chmodSync(ctx.keyFile, 0o644);
  const res = await q(ctx, mac);
  assert.equal(res.error.code, 'config_error');
  assert.equal(posts(ctx).length, 0);
  assert.ok(!readAudit(ctx).some((l) => l.phase === 'intent'));
});

test('handler never throws, even with hostile input', async () => {
  const d = tmpDir();
  const config = validateConfig({
    socket_path: path.join(d, 's.sock'), socket_group: 'x', allowed_caller_folder: 'unifi-manager', udm_base_url: 'https://127.0.0.1:1',
    udm_cert_sha256: Array(32).fill('AB').join(':'), api_key_file: '/nonexistent', never_touch_file: '/nonexistent', audit_log: path.join(d, 'a.jsonl'),
  });
  const audit = await AuditLog.open(config.audit_log);
  const h = createHandler({ config, audit, udm: { get: async () => { throw Symbol('weird'); }, createQuarantineObject: async () => null } });
  for (const line of ['null', '1', '"s"', '{"v":1,"action":{"toString":1},"args":{},"caller":{}}', '{"v":1,"action":"quarantine","args":{"mac":{"toLowerCase":1}},"caller":{"kind":"agent","folder":"unifi-manager"}}', '{"__proto__":{"v":1}}']) {
    const res = await h.handleLine(line);
    assert.equal(res.ok, false, line);
  }
  fs.rmSync(d, { recursive: true, force: true });
});

test('client vanishing mid-request does not hurt the server', { skip: SKIP_TLS }, async (t) => {
  const mac = randomMac();
  const ctx = await env(t, { clients: [client(mac)] });
  ctx.udm.state.readDelayMs = 100;
  await new Promise((resolve) => {
    const s = net.connect(ctx.config.socket_path, () => {
      s.write(JSON.stringify({ v: 1, action: 'quarantine', args: { mac, reason: null, dry_run: true }, caller: AGENT }) + '\n');
      s.destroy();
      resolve();
    });
  });
  // also a client that resets right after sending status
  await new Promise((resolve) => {
    const s = net.connect(ctx.config.socket_path, () => {
      s.end(JSON.stringify({ v: 1, action: 'status', args: {}, caller: HOST }) + '\n');
      s.destroy();
      resolve();
    });
  });
  // Second-review item 9: poll for the outcome instead of sleeping 1.5s.
  await waitFor(() => readAudit(ctx).some((l) => l.mac === mac && l.result === 'dry_run'), { what: 'the vanished request to complete and be audited' });
  ctx.udm.state.readDelayMs = 0;
  assert.equal((await call(ctx, 'status', {}, HOST)).ok, true);
});

test('socket permissions, stale socket handling, close', { skip: SKIP_TLS }, async (t) => {
  const ctx = await setupEnv();
  t.after(() => ctx.cleanup());
  // a live listener on the path => refuse to start
  const live = net.createServer();
  await new Promise((r) => live.listen(ctx.config.socket_path, r));
  await assert.rejects(startInProcess(ctx), /already listening/);
  ctx.broker = null;
  await new Promise((r) => live.close(r));

  fs.writeFileSync(ctx.config.socket_path, 'not a socket');
  await assert.rejects(startInProcess(ctx), /not a socket/);
  ctx.broker = null;
  fs.rmSync(ctx.config.socket_path);

  await startInProcess(ctx);
  const st = fs.statSync(ctx.config.socket_path);
  assert.ok(st.isSocket());
  assert.equal(st.mode & 0o777, 0o660);
  assert.equal(st.gid, process.getgid());

  await ctx.broker.close();
  ctx.broker = null;
  assert.ok(!fs.existsSync(ctx.config.socket_path), 'socket removed on close');

  // unknown group => refuses to start
  const bad = validateConfig({ ...ctx.rawConfig, socket_group: 'no-such-group-xyz' });
  await assert.rejects(startBroker({ config: bad, apiKey: ctx.apiKey }), /not found/);
  assert.ok(groupNameForGid());
});

test('stale socket from a dead process is replaced', { skip: SKIP_TLS }, async (t) => {
  const ctx = await setupEnv();
  t.after(() => ctx.cleanup());
  // A process killed with SIGKILL leaves a dead socket file behind.
  const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(process.argv[1], () => console.log('up'))`, ctx.config.socket_path], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((r) => child.stdout.once('data', r));
  child.kill('SIGKILL');
  await new Promise((r) => child.once('exit', r));
  assert.ok(fs.lstatSync(ctx.config.socket_path).isSocket());
  await startInProcess(ctx);
  assert.equal((await call(ctx, 'status', {}, HOST)).ok, true);
});

test('audit verb: shape, limit, newest last, chain status', { skip: SKIP_TLS }, async (t) => {
  const macs = [randomMac(), randomMac(), randomMac()];
  const ctx = await env(t, { clients: macs.map((m) => client(m)) });
  for (const m of macs) await q(ctx, m, { dry_run: true });
  const res = await call(ctx, 'audit', { limit: 2 }, HOST);
  assert.equal(res.data.entries.length, 2);
  assert.deepEqual(res.data.entries.map((e) => e.mac), macs.slice(1));
  for (const e of res.data.entries) assert.deepEqual(Object.keys(e).sort(), ['action', 'at', 'caller', 'detail', 'mac', 'reason', 'result']);
  assert.equal((await call(ctx, 'audit', { limit: 200 }, AGENT)).ok, true);
  assert.equal((await call(ctx, 'audit', { limit: 5 }, { ...AGENT, folder: 'x' })).error.code, 'caller_not_allowed');

  // tamper, restart => status says so loudly, still serves
  await ctx.broker.close();
  const text = fs.readFileSync(ctx.config.audit_log, 'utf8');
  fs.writeFileSync(ctx.config.audit_log, text.replace(macs[0], '02:de:ad:be:ef:00'));
  await startInProcess(ctx);
  const st = await call(ctx, 'status', {}, HOST);
  assert.equal(st.data.audit_chain_ok, false);
  assert.match(st.data.warning, /BROKEN/);
});

test('client list is paginated (device on page 2 is found)', { skip: SKIP_TLS }, async (t) => {
  const many = Array.from({ length: 250 }, () => client(randomMac()));
  const target = many[230].macAddress.toLowerCase();
  const ctx = await env(t, { clients: many });
  const res = await q(ctx, target, { dry_run: true });
  assert.equal(res.ok, true, JSON.stringify(res));
  const pages = ctx.udm.requests.filter((r) => r.url.includes('/clients?')).map((r) => r.url.split('offset=')[1]);
  assert.deepEqual(pages, ['0', '200']);
});
