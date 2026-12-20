// Structural checks on the source tree. This file is the one place where the
// forbidden method names appear, inside the patterns that assert their absence.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_DIR } from './helpers.mjs';
import * as udmClient from '../src/udm-client.mjs';

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

const shipped = () => [
  ...walk(path.join(PROJECT_DIR, 'src')),
  ...walk(path.join(PROJECT_DIR, 'systemd')),
  path.join(PROJECT_DIR, 'config.example.json'),
  path.join(PROJECT_DIR, 'package.json'),
  path.join(PROJECT_DIR, 'README.md'),
];
const srcFiles = () => walk(path.join(PROJECT_DIR, 'src')).filter((f) => f.endsWith('.mjs'));
const testFiles = () => walk(path.join(PROJECT_DIR, 'test')).filter((f) => f.endsWith('.mjs'));

const FORBIDDEN_METHODS = new RegExp(['P' + 'UT', 'PA' + 'TCH', 'DE' + 'LETE'].map((m) => `\\b${m}\\b`).join('|'));

test('PUT, PATCH and DELETE appear nowhere outside this test', () => {
  for (const f of shipped()) {
    assert.ok(!FORBIDDEN_METHODS.test(fs.readFileSync(f, 'utf8')), `forbidden HTTP method in ${path.relative(PROJECT_DIR, f)}`);
  }
  for (const f of testFiles()) {
    if (f.endsWith('source-scan.test.mjs')) continue;
    assert.ok(!FORBIDDEN_METHODS.test(fs.readFileSync(f, 'utf8')), `forbidden HTTP method in ${path.relative(PROJECT_DIR, f)}`);
  }
});

// Case-insensitive (review item 14). In src and the shipped non-prose files the
// words may not appear at all, in any case. In tests they may not appear as
// string literals in any case (prose comments in tests are not scanned).
const FORBIDDEN_ANY_CASE = new RegExp(['p' + 'ut', 'pa' + 'tch', 'de' + 'lete'].map((m) => `\\b${m}\\b`).join('|'), 'i');
const FORBIDDEN_LITERAL_ANY_CASE = new RegExp(`['"\`](${['p' + 'ut', 'pa' + 'tch', 'de' + 'lete'].join('|')})['"\`]`, 'i');

test('put, patch and delete in any case: absent from src and config, never a literal in tests', () => {
  const files = [...walk(path.join(PROJECT_DIR, 'src')), ...walk(path.join(PROJECT_DIR, 'systemd')), path.join(PROJECT_DIR, 'config.example.json'), path.join(PROJECT_DIR, 'package.json')];
  for (const f of files) {
    const m = fs.readFileSync(f, 'utf8').match(FORBIDDEN_ANY_CASE);
    assert.equal(m, null, `found "${m && m[0]}" in ${path.relative(PROJECT_DIR, f)}`);
  }
  for (const f of testFiles()) {
    if (f.endsWith('source-scan.test.mjs')) continue;
    const m = fs.readFileSync(f, 'utf8').match(FORBIDDEN_LITERAL_ANY_CASE);
    assert.equal(m, null, `found literal ${m && m[0]} in ${path.relative(PROJECT_DIR, f)}`);
  }
  // the scanners themselves work
  assert.ok(FORBIDDEN_ANY_CASE.test('method: "' + 'Pa' + 'tch' + '"'));
  assert.ok(FORBIDDEN_LITERAL_ANY_CASE.test(`'${'de' + 'Lete'}'`));
});

test('the only HTTP method literals in src are GET and POST, POST exactly once', () => {
  const found = [];
  for (const f of srcFiles()) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/['"`](GET|POST|HEAD|OPTIONS|CONNECT|TRACE)['"`]/g)) found.push(m[1]);
  }
  assert.deepEqual([...new Set(found)].sort(), ['GET', 'POST']);
  assert.equal(found.filter((m) => m === 'POST').length, 1);
});

test('no release/unblock/disable/delete/update vocabulary in src', () => {
  for (const f of srcFiles()) {
    const text = fs.readFileSync(f, 'utf8').replace(/\.update\(/g, '.hashfeed(');
    const m = text.match(/\b(release|unblock|unquarantine|disable|delete|update|undo|unban)\b/i);
    assert.equal(m, null, `found "${m && m[0]}" in ${path.relative(PROJECT_DIR, f)}`);
  }
});

test('no generic request function: only GET and POST paths, client exposes exactly get + createQuarantineObject', () => {
  const text = fs.readFileSync(path.join(PROJECT_DIR, 'src', 'udm-client.mjs'), 'utf8');
  // Null-prototype map looked up with Object.hasOwn (review item 14).
  assert.match(text, /const METHOD = Object\.freeze\(Object\.assign\(Object\.create\(null\), \{ read: 'GET', create: 'POST' \}\)\);/);
  assert.ok(!/export\s+(async\s+)?function\s+request/i.test(text));
  assert.match(text, /const method = typeof op === 'string' && Object\.hasOwn\(METHOD, op\) \? METHOD\[op\] : null;/);
  assert.equal(text.match(/METHOD\[/g).length, 1, 'method only comes from the frozen METHOD map');
  assert.equal(text.match(/send\('create'/g).length, 1, 'one create call site');
  assert.ok(text.includes(`send('create', OBJECT_CREATE_PATH, body)`), 'create goes only to the object path');
  const client = udmClient.createUdmClient({ baseUrl: 'https://127.0.0.1:1', certSha256: Array(32).fill('AB').join(':'), apiKey: 'k'.repeat(16) });
  assert.deepEqual(Object.keys(client).sort(), ['createQuarantineObject', 'get']);
  assert.ok(Object.isFrozen(client));
  assert.deepEqual(Object.keys(udmClient).filter((k) => /request|send|put|patch|del/i.test(k)), []);
});

test('no runtime dependencies and ESM only', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.ok(pkg.scripts && pkg.scripts.test);
  for (const f of [...srcFiles(), ...testFiles()]) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      assert.ok(m[1].startsWith('node:') || m[1].startsWith('.'), `${m[1]} in ${path.relative(PROJECT_DIR, f)}`);
    }
  }
});

test('MemoryDenyWriteExecute is not enabled in the unit (breaks the Node JIT)', () => {
  const unit = fs.readFileSync(path.join(PROJECT_DIR, 'systemd', 'unifi-broker.service'), 'utf8');
  assert.ok(!/^MemoryDenyWriteExecute\s*=\s*(yes|true)/m.test(unit));
  for (const k of ['User=unifi-broker', 'RuntimeDirectory=unifi-broker', 'RuntimeDirectoryMode=0750', 'Restart=always', 'RestartSec=1', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'CapabilityBoundingSet=', 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6']) {
    assert.ok(unit.includes(k), k);
  }
});

test('unit hardening from review item 12', () => {
  const unit = fs.readFileSync(path.join(PROJECT_DIR, 'systemd', 'unifi-broker.service'), 'utf8');
  const lines = unit.split('\n').filter((l) => !l.startsWith('#'));
  const has = (k) => lines.includes(k);
  assert.ok(has('ExecStart=/opt/unifi-broker/node /opt/unifi-broker/src/main.mjs'), 'absolute node path, no env lookup');
  assert.ok(!/^ExecStart=.*\benv\b/m.test(unit));
  for (const k of ['LimitCORE=0', 'ProtectProc=invisible', 'MemoryMax=256M', 'LimitNOFILE=256', 'SystemCallFilter=@system-service', 'IPAddressDeny=any', 'IPAddressAllow=192.168.0.1', 'Group=CHANGE_ME_shared_group']) {
    assert.ok(has(k), k);
  }
});

test('README covers the review items it must state', () => {
  const readme = fs.readFileSync(path.join(PROJECT_DIR, 'README.md'), 'utf8');
  assert.match(readme, /attribution, not authentication/i);
  assert.match(readme, /SupplementaryGroups=nanoclaw-unifi/);
  assert.match(readme, /read -rsp 'Paste the API key, then press Enter: ' KEY/);
  assert.match(readme, /clipboard history/i);
  assert.match(readme, /still count against the daily limit/i);
  assert.match(readme, /rebuild the chain/i);
  assert.match(readme, /journald/);
  assert.ok(!/edited or deleted lines are detected/.test(readme), 'no overclaim about the hash chain');
});

test('socket group is set before the socket mode', () => {
  const text = fs.readFileSync(path.join(PROJECT_DIR, 'src', 'server.mjs'), 'utf8');
  const chown = text.indexOf('fs.chownSync(config.socket_path');
  const chmod = text.indexOf('fs.chmodSync(config.socket_path');
  assert.ok(chown > 0 && chmod > 0 && chown < chmod);
});
