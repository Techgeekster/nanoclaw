// Runs src/main.mjs as a real child process against the fake UDM.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setupEnv, startInProcess, call, readAudit, posts, randomMac, PROJECT_DIR, AGENT, HOST, SKIP_TLS } from './helpers.mjs';

const MAIN = path.join(PROJECT_DIR, 'src', 'main.mjs');

function runMain(configPath) {
  const child = spawn(process.execPath, [MAIN], {
    env: { ...process.env, UNIFI_BROKER_CONFIG: configPath, NODE_NO_WARNINGS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (d) => (out.stdout += d));
  child.stderr.on('data', (d) => (out.stderr += d));
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const ready = new Promise((resolve, reject) => {
    const check = () => {
      if (/listening on/.test(out.stderr)) resolve();
    };
    child.stderr.on('data', check);
    exited.then(() => reject(new Error(`exited early: ${out.stderr}`)));
  });
  ready.catch(() => {}); // tests that expect an early exit never await ready
  return { child, out, exited, ready };
}

test('config failures exit non-zero with a clear message', async (t) => {
  await t.test('missing config file', async () => {
    const r = runMain('/nonexistent/config.json');
    const { code } = await r.exited;
    assert.notEqual(code, 0);
    assert.match(r.out.stderr, /fatal: Could not read the config file \(ENOENT\)\./);
  });
  await t.test('unknown key', { skip: SKIP_TLS }, async (t2) => {
    const ctx = await setupEnv();
    t2.after(() => ctx.cleanup());
    fs.writeFileSync(ctx.configPath, JSON.stringify({ ...ctx.rawConfig, surprise: true }));
    const r = runMain(ctx.configPath);
    assert.notEqual((await r.exited).code, 0);
    assert.match(r.out.stderr, /unknown key "surprise"/);
  });
  await t.test('group- or world-readable key file refuses to start, key not printed', { skip: SKIP_TLS }, async (t2) => {
    const ctx = await setupEnv();
    t2.after(() => ctx.cleanup());
    for (const mode of [0o640, 0o604]) {
      fs.chmodSync(ctx.keyFile, mode);
      const r = runMain(ctx.configPath);
      assert.notEqual((await r.exited).code, 0);
      assert.match(r.out.stderr, /chmod 600/);
      assert.ok(!(r.out.stderr + r.out.stdout).includes(ctx.apiKey));
    }
    assert.ok(!fs.existsSync(ctx.config.socket_path));
  });
});

test('starts, serves, and shuts down cleanly on SIGTERM', { skip: SKIP_TLS }, async (t) => {
  const ctx = await setupEnv();
  t.after(() => ctx.cleanup());
  const r = runMain(ctx.configPath);
  t.after(() => r.child.kill('SIGKILL'));
  await r.ready;
  const st = await call(ctx, 'status', {}, HOST);
  assert.equal(st.data.dry_run, true);
  assert.equal(st.data.gateway_reachable, true);
  assert.equal(fs.statSync(ctx.config.socket_path).mode & 0o777, 0o660);
  r.child.kill('SIGTERM');
  assert.equal((await r.exited).code, 0);
  assert.ok(!fs.existsSync(ctx.config.socket_path), 'socket removed');
});

test('crash between POST and outcome leaves an intent with no outcome => audit says unknown', { skip: SKIP_TLS }, async (t) => {
  const mac = randomMac();
  const ctx = await setupEnv({ clients: [{ macAddress: mac, name: 'suspect' }], configOverrides: { dry_run: false } });
  t.after(() => ctx.cleanup());
  const r = runMain(ctx.configPath);
  t.after(() => r.child.kill('SIGKILL'));
  await r.ready;
  let intentOnDisk = false;
  ctx.udm.state.onPost = async (_body, _req, res) => {
    const last = readAudit(ctx).at(-1);
    intentOnDisk = !!last && last.phase === 'intent' && last.mac === mac;
    r.child.kill('SIGKILL');
    await r.exited;
    res.destroy();
    return true;
  };
  const reply = await new Promise((resolve) => {
    import('node:net').then(({ default: net }) => {
      const s = net.connect(ctx.config.socket_path, () => s.write(JSON.stringify({ v: 1, action: 'quarantine', args: { mac, reason: 'test', dry_run: false }, caller: AGENT }) + '\n'));
      let out = '';
      s.on('data', (d) => (out += d));
      s.on('error', () => {});
      s.on('close', () => resolve(out));
    });
  });
  assert.equal(reply, '', 'no reply: the broker died mid-write');
  assert.ok(intentOnDisk, 'intent was on disk when the POST arrived');
  assert.equal(posts(ctx).length, 1);
  const lines = readAudit(ctx);
  assert.equal(lines.at(-1).phase, 'intent');
  assert.ok(!lines.some((l) => l.phase === 'outcome'));

  // Restart (in-process) and ask for the audit.
  ctx.udm.state.onPost = null;
  await startInProcess(ctx);
  const audit = await call(ctx, 'audit', { limit: 10 }, HOST);
  const entry = audit.data.entries.at(-1);
  assert.equal(entry.mac, mac);
  assert.equal(entry.result, 'unknown');
  const st = await call(ctx, 'status', {}, HOST);
  assert.equal(st.data.audit_chain_ok, true);
  assert.equal(st.data.last_write_at, lines.at(-1).ts, 'an unconfirmed write still counts as a write');
});

test('the API key never appears in any output of a failing run', { skip: SKIP_TLS }, async (t) => {
  const mac = randomMac();
  const ctx = await setupEnv({ clients: [{ macAddress: mac, name: 'suspect' }], configOverrides: { dry_run: false } });
  t.after(() => ctx.cleanup());
  const r = runMain(ctx.configPath);
  t.after(() => r.child.kill('SIGKILL'));
  await r.ready;
  const replies = [];
  const ask = async (...a) => {
    const res = await call(ctx, ...a);
    replies.push(JSON.stringify(res));
    return res;
  };
  // UDM write fails with a body that echoes the key and a stack trace.
  ctx.udm.state.postStatus = 500;
  assert.equal((await ask('quarantine', { mac, reason: null, dry_run: false })).error.code, 'write_failed');
  // UDM rejects auth with a body echoing the key, three times, then lockout.
  ctx.udm.state.postStatus = 201;
  ctx.udm.state.authFail = true;
  for (let i = 0; i < 4; i++) assert.equal((await ask('quarantine', { mac, reason: null, dry_run: true })).error.code, 'udm_auth_failed');
  await ask('status', {}, HOST);
  await ask('audit', { limit: 200 }, HOST);
  await ask('release', { mac });
  r.child.kill('SIGTERM');
  await r.exited;
  const everything = [r.out.stdout, r.out.stderr, ...replies, fs.readFileSync(ctx.config.audit_log, 'utf8')].join('\n');
  assert.ok(everything.length > 0);
  assert.ok(!everything.includes(ctx.apiKey), 'key leaked');
  assert.ok(!everything.includes('expected key'), 'raw UDM body leaked');
  assert.ok(!/at Object\.<anonymous>/.test(everything), 'stack trace leaked');
});
