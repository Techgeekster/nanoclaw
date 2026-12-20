import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeMac, validateReason, validateQuarantineArgs, validateAuditArgs, effectiveDryRun,
  parseNeverTouch, loadNeverTouch, checkCaller, quarantineObjectName, isoLocal, ACTIONS,
} from '../src/guards.mjs';
import { validateConfig, loadConfig, readApiKey, checkApiKeyFilePerms } from '../src/config.mjs';
import { AuditLog, parseAndVerify } from '../src/audit.mjs';
import { ERROR_CODES, BrokerError } from '../src/errors.mjs';
import { tmpDir, groupNameForGid } from './helpers.mjs';

const code = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};

test('actions are exactly status, audit, quarantine', () => {
  assert.deepEqual([...ACTIONS], ['status', 'audit', 'quarantine']);
  assert.ok(Object.isFrozen(ACTIONS));
});

test('error codes are the spec list and avoid NanoClaw codes', () => {
  assert.deepEqual([...ERROR_CODES].sort(), [
    'bad_request', 'busy', 'caller_not_allowed', 'config_error', 'internal_error', 'invalid_args', 'invalid_mac',
    'never_touch', 'object_cap_reached', 'rate_limited', 'request_stale', 'udm_auth_failed', 'udm_cert_changed',
    'udm_unreachable', 'unknown_action', 'unknown_device', 'write_failed',
  ]);
  for (const c of ERROR_CODES) assert.ok(!c.startsWith('broker_'));
  assert.equal(new BrokerError('nonsense').code, 'internal_error');
});

test('MAC validation', () => {
  assert.equal(normalizeMac('AA:BB:CC:DD:EE:F0'), 'aa:bb:cc:dd:ee:f0');
  for (const bad of ['00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff', '01:00:5e:00:00:01', '33:33:00:00:00:01', 'aa:bb:cc:dd:ee', 'aa-bb-cc-dd-ee-ff', ' aa:bb:cc:dd:ee:f0', 'aa:bb:cc:dd:ee:f0\n', 12, null, 'gg:bb:cc:dd:ee:ff']) {
    assert.equal(code(() => normalizeMac(bad)), 'invalid_mac', String(bad));
  }
});

test('reason validation', () => {
  assert.equal(validateReason(null), null);
  assert.equal(validateReason('CyberSecure hit ET TROJAN'), 'CyberSecure hit ET TROJAN');
  assert.equal(code(() => validateReason('x'.repeat(201))), 'invalid_args');
  assert.equal(code(() => validateReason('two\nlines')), 'invalid_args');
  assert.equal(code(() => validateReason('tab\there')), 'invalid_args');
  assert.equal(code(() => validateReason('ls\u2028x')), 'invalid_args');
  assert.equal(code(() => validateReason(5)), 'invalid_args');
});

test('quarantine and audit args', () => {
  assert.deepEqual(validateQuarantineArgs({ mac: 'aa:bb:cc:dd:ee:f0', reason: null, dry_run: false }), { mac: 'aa:bb:cc:dd:ee:f0', reason: null, callerDryRun: false });
  assert.equal(code(() => validateQuarantineArgs({ mac: 'aa:bb:cc:dd:ee:f0', reason: null })), 'invalid_args');
  assert.equal(code(() => validateQuarantineArgs({ mac: 'aa:bb:cc:dd:ee:f0', reason: null, dry_run: 'no' })), 'invalid_args');
  assert.equal(code(() => validateQuarantineArgs({ mac: 'aa:bb:cc:dd:ee:f0', reason: null, dry_run: true, extra: 1 })), 'invalid_args');
  assert.equal(code(() => validateQuarantineArgs({ reason: null, dry_run: true })), 'invalid_mac');
  assert.deepEqual(validateAuditArgs({ limit: 200 }), { limit: 200 });
  for (const l of [0, 201, 1.5, '5']) assert.equal(code(() => validateAuditArgs({ limit: l })), 'invalid_args');
});

test('dry-run precedence: caller can only add caution', () => {
  assert.deepEqual(effectiveDryRun(true, false), { dryRun: true, source: 'broker_config' });
  assert.deepEqual(effectiveDryRun(true, true), { dryRun: true, source: 'broker_config' });
  assert.deepEqual(effectiveDryRun(false, true), { dryRun: true, source: 'caller' });
  assert.deepEqual(effectiveDryRun(false, false), { dryRun: false, source: null });
  assert.equal(effectiveDryRun(undefined, false).dryRun, true);
});

test('caller checks', () => {
  assert.equal(checkCaller('status', { kind: 'host' }, 'unifi-manager'), 'host');
  assert.equal(checkCaller('audit', { kind: 'host' }, 'unifi-manager'), 'host');
  assert.equal(code(() => checkCaller('quarantine', { kind: 'host' }, 'unifi-manager')), 'caller_not_allowed');
  assert.equal(checkCaller('quarantine', { kind: 'agent', folder: 'unifi-manager' }, 'unifi-manager'), 'unifi-manager');
  assert.equal(code(() => checkCaller('quarantine', { kind: 'agent', folder: 'ruby' }, 'unifi-manager')), 'caller_not_allowed');
  assert.equal(code(() => checkCaller('status', { kind: 'agent', folder: 'ruby' }, 'unifi-manager')), 'caller_not_allowed');
  assert.equal(code(() => checkCaller('status', { kind: 'root' }, 'unifi-manager')), 'caller_not_allowed');
  assert.equal(code(() => checkCaller('status', null, 'unifi-manager')), 'caller_not_allowed');
});

test('never-touch parsing', () => {
  const set = parseNeverTouch('# header\n\n02:00:00:00:00:AA  # agent-machine\naa:bb:cc:dd:ee:f0\n   # indented comment\n');
  assert.deepEqual([...set].sort(), ['02:00:00:00:00:aa', 'aa:bb:cc:dd:ee:f0']);
  assert.equal(code(() => parseNeverTouch('not-a-mac  # x\n')), 'config_error');
  assert.equal(code(() => parseNeverTouch('aa:bb:cc:dd:ee:f0 extra\n')), 'config_error');
});

test('unreadable never-touch file fails closed', async (t) => {
  await assert.rejects(loadNeverTouch('/nonexistent/never-touch.txt'), (e) => e.code === 'config_error');
  // Root-safe: a directory in place of the file cannot be read as text, even by root.
  await t.test('path is a directory (root-safe)', async () => {
    const d = tmpDir();
    try {
      await assert.rejects(loadNeverTouch(d), (e) => e.code === 'config_error');
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
  // Second-review item 9: say so when this case cannot run, instead of passing silently.
  const asRoot = process.getuid() === 0;
  await t.test('mode 000 file', { skip: asRoot ? 'running as root: root can read a mode-000 file, so this case cannot be exercised (the directory case above still runs)' : false }, async () => {
    const d = tmpDir();
    try {
      const f = path.join(d, 'nt.txt');
      fs.writeFileSync(f, 'aa:bb:cc:dd:ee:f0\n', { mode: 0o000 });
      await assert.rejects(loadNeverTouch(f), (e) => e.code === 'config_error');
    } finally {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

test('object name and timestamps', () => {
  const d = new Date(2026, 11, 19, 20, 5, 9);
  assert.equal(quarantineObjectName('aa:bb:cc:dd:ee:f0', d), 'Q-aa-bb-cc-dd-ee-f0-20261219T2005');
  assert.match(isoLocal(d), /^2026-12-19T20:05:09\.000[+-]\d{2}:\d{2}$/);
});

const goodConfig = () => ({
  socket_path: '/run/unifi-broker/broker.sock', socket_mode: '0660', socket_group: 'nanoclaw-unifi',
  allowed_caller_folder: 'unifi-manager', dry_run: true, udm_base_url: 'https://192.168.0.1',
  udm_cert_sha256: Array(32).fill('ab').join(':'), api_key_file: '/etc/unifi-broker/api-key',
  never_touch_file: '/etc/unifi-broker/never-touch.txt', audit_log: '/var/log/unifi-broker/audit.jsonl',
  max_objects: 20, max_real_writes_per_day: 3, min_seconds_between_writes: 60,
});

test('config validation', () => {
  const c = validateConfig(goodConfig());
  assert.equal(c.dry_run, true);
  assert.ok(Object.isFrozen(c));
  const { max_objects, dry_run, ...minimal } = goodConfig();
  assert.equal(validateConfig(minimal).max_objects, 20);
  assert.equal(validateConfig(minimal).dry_run, true, 'dry-run on by default');
  assert.throws(() => validateConfig({ ...goodConfig(), extra: 1 }), /unknown key/);
  const { api_key_file, ...missing } = goodConfig();
  assert.throws(() => validateConfig(missing), /missing the required key "api_key_file"/);
  assert.throws(() => validateConfig({ ...goodConfig(), socket_group: 'CHANGE_ME_shared_group' }), /socket_group/);
  assert.throws(() => validateConfig({ ...goodConfig(), udm_cert_sha256: 'CHANGE_ME_colon_separated_fingerprint' }), /udm_cert_sha256/);
  assert.throws(() => validateConfig({ ...goodConfig(), udm_base_url: 'http://192.168.0.1' }), /udm_base_url/);
  assert.throws(() => validateConfig({ ...goodConfig(), dry_run: 'false' }), /dry_run/);
  assert.throws(() => validateConfig({ ...goodConfig(), socket_mode: '0666' }), /socket_mode/);
  assert.throws(() => validateConfig([]), /JSON object/);
});

test('config.example.json has every key and is rejected only for its placeholders', () => {
  const ex = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(ex).sort(), Object.keys(goodConfig()).sort());
  assert.equal(ex.dry_run, true);
  assert.throws(() => validateConfig(ex), /socket_group/);
  assert.doesNotThrow(() => validateConfig({ ...ex, socket_group: 'nanoclaw-unifi', udm_cert_sha256: goodConfig().udm_cert_sha256 }));
});

test('loadConfig errors are clear', () => {
  const d = tmpDir();
  assert.throws(() => loadConfig(path.join(d, 'missing.json')), /Could not read the config file \(ENOENT\)/);
  fs.writeFileSync(path.join(d, 'bad.json'), '{nope');
  assert.throws(() => loadConfig(path.join(d, 'bad.json')), /not valid JSON/);
  fs.rmSync(d, { recursive: true, force: true });
});

test('API key file permissions are enforced and the key never appears in errors', () => {
  const d = tmpDir();
  const f = path.join(d, 'key');
  const key = 'SECRETKEY-1234567890abcdef';
  fs.writeFileSync(f, key + '\n', { mode: 0o600 });
  assert.equal(readApiKey(f), key);
  for (const mode of [0o640, 0o604, 0o660, 0o644]) {
    fs.chmodSync(f, mode);
    assert.throws(() => readApiKey(f), (e) => /chmod 600/.test(e.message) && !e.message.includes(key) && !String(e.stack).includes(key));
    assert.throws(() => checkApiKeyFilePerms(f));
  }
  fs.chmodSync(f, 0o600);
  fs.writeFileSync(f, 'two words here\n');
  assert.throws(() => readApiKey(f), (e) => !e.message.includes('two words'));
  fs.rmSync(d, { recursive: true, force: true });
});

test('audit log: hash chain, collapse, unknown, tamper detection', async () => {
  const d = tmpDir();
  const p = path.join(d, 'audit.jsonl');
  const log = await AuditLog.open(p);
  assert.equal((fs.statSync(p).mode & 0o777), 0o600);
  await log.append({ txn: 't1', phase: 'request', action: 'quarantine', caller: 'unifi-manager', mac: 'aa:bb:cc:dd:ee:01', reason: null, result: 'dry_run', detail: 'x' });
  await log.append({ txn: 't2', phase: 'intent', action: 'quarantine', caller: 'unifi-manager', mac: 'aa:bb:cc:dd:ee:02', result: 'pending' });
  await log.append({ txn: 't2', phase: 'outcome', action: 'quarantine', caller: 'unifi-manager', mac: 'aa:bb:cc:dd:ee:02', result: 'created', detail: 'id 1' });
  await log.append({ txn: 't3', phase: 'intent', action: 'quarantine', caller: 'unifi-manager', mac: 'aa:bb:cc:dd:ee:03', result: 'pending' });
  const reopened = await AuditLog.open(p);
  assert.equal(reopened.chainOk, true);
  assert.equal(reopened.count, 4);
  const s = reopened.summarize(200);
  assert.deepEqual(s.map((e) => e.result), ['dry_run', 'created', 'unknown']);
  assert.deepEqual(Object.keys(s[0]).sort(), ['action', 'at', 'caller', 'detail', 'mac', 'reason', 'result']);
  assert.deepEqual(reopened.summarize(1).map((e) => e.mac), ['aa:bb:cc:dd:ee:03'], 'newest last');
  assert.equal(reopened.realWriteTimes().length, 2);

  const lines = fs.readFileSync(p, 'utf8').split('\n');
  // edit a field
  fs.writeFileSync(p, lines.join('\n').replace('aa:bb:cc:dd:ee:01', 'aa:bb:cc:dd:ee:99'));
  assert.equal((await AuditLog.open(p)).chainOk, false);
  // drop a middle line
  fs.writeFileSync(p, [lines[0], lines[2], lines[3], ''].join('\n'));
  assert.equal(parseAndVerify(fs.readFileSync(p, 'utf8')).chainOk, false);
  // garbage line
  fs.writeFileSync(p, lines.join('\n') + 'garbage\n');
  assert.equal((await AuditLog.open(p)).chainOk, false);
  fs.rmSync(d, { recursive: true, force: true });
});

test('helpers can find a group for the test process', () => {
  assert.ok(groupNameForGid(), 'process gid has a name in /etc/group');
});

test('API key file owned by another user is refused', () => {
  const d = tmpDir();
  const f = path.join(d, 'key');
  fs.writeFileSync(f, 'SECRETKEY-1234567890abcdef\n', { mode: 0o600 });
  const real = process.getuid;
  process.getuid = () => real.call(process) + 1;
  try {
    assert.throws(() => checkApiKeyFilePerms(f), /not owned by the user/);
  } finally {
    process.getuid = real;
    fs.rmSync(d, { recursive: true, force: true });
  }
});
