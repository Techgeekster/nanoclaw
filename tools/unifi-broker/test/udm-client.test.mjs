import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createUdmClient, buildQuarantineBody, isAllowedReadPath, UdmError, SITES_PATH, OBJECTS_PATH, clientsPath, devicesPath, POLICIES_PATH, OBJECT_CREATE_PATH } from '../src/udm-client.mjs';
import { startFakeUdm, SITE_ID } from './fake-udm.mjs';
import { cert, randomMac, SKIP_TLS } from './helpers.mjs';

const EXPECTED_TEMPLATE = {
  enabled: true,
  name: null,
  qos: { all_traffic: true, apps: { enabled: false, values: [] }, domains: { enabled: false, values: [] }, download_limit: { burst: 'DISABLED', enabled: false, limit: 10000 }, enabled: false, ip_addresses: { enabled: false, values: [] }, mode: 'LIMIT', regions: { enabled: false, values: [] }, upload_limit: { burst: 'DISABLED', enabled: false, limit: 10000 } },
  route: { apps: { enabled: false, values: [] }, domains: { enabled: false, values: [] }, enabled: false, ip_addresses: { enabled: false, values: [] }, regions: { enabled: false, values: [] } },
  secure: { enabled: true, internet: { mode: 'TURN_OFF_INTERNET', schedule: { mode: 'ALWAYS' } } },
  target_type: 'CLIENTS',
  targets: [{ type: 'MAC', value: null }],
};
const expectedBody = (mac, name) => {
  const b = structuredClone(EXPECTED_TEMPLATE);
  b.name = name;
  b.targets[0].value = mac;
  return b;
};
const nameFor = (mac) => `Q-${mac.replace(/:/g, '-')}-20261219T2005`;

test('POST body equals the fixed template for random MACs', () => {
  for (let i = 0; i < 200; i++) {
    const mac = randomMac();
    const body = buildQuarantineBody(mac, nameFor(mac));
    assert.deepEqual(body, expectedBody(mac, nameFor(mac)));
    assert.equal(body.enabled, true);
    assert.equal(body.targets.length, 1);
  }
  // template is not mutable between calls
  const a = buildQuarantineBody('02:00:00:00:00:01', nameFor('02:00:00:00:00:01'));
  a.enabled = false;
  assert.equal(buildQuarantineBody('02:00:00:00:00:02', nameFor('02:00:00:00:00:02')).enabled, true);
  assert.throws(() => buildQuarantineBody('AA:BB:CC:DD:EE:FF', 'Q-x'));
  assert.throws(() => buildQuarantineBody('02:00:00:00:00:01', 'evil name'));
});

test('read allowlist', () => {
  for (const ok of [SITES_PATH, OBJECTS_PATH, POLICIES_PATH, clientsPath(SITE_ID, 0), clientsPath(SITE_ID, 400), devicesPath(SITE_ID)]) assert.ok(isAllowedReadPath(ok), ok);
  for (const bad of [
    OBJECT_CREATE_PATH, '/proxy/network/api/s/default/stat/sta', '/proxy/network/api/s/default/cmd/stamgr',
    `${OBJECTS_PATH}/abc`, `${SITES_PATH}/../x`, `${SITES_PATH}?x=1`, clientsPath('a/b', 0), clientsPath(SITE_ID, -1),
    `/proxy/network/integration/v1/sites/${SITE_ID}/clients?limit=200&offset=0&x=1`, '', null,
  ]) assert.ok(!isAllowedReadPath(bad), String(bad));
});

test('get refuses paths off the allowlist without any network call', async () => {
  const client = createUdmClient({ baseUrl: 'https://127.0.0.1:1', certSha256: Array(32).fill('AB').join(':'), apiKey: 'k'.repeat(16) });
  await assert.rejects(client.get('/proxy/network/api/s/default/cmd/stamgr'), (e) => e instanceof UdmError && e.code === 'internal_error');
  await assert.rejects(client.get(OBJECT_CREATE_PATH), (e) => e.code === 'internal_error');
});

test('unreachable host => udm_unreachable', async () => {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  const client = createUdmClient({ baseUrl: `https://127.0.0.1:${port}`, certSha256: Array(32).fill('AB').join(':'), apiKey: 'k'.repeat(16) });
  await assert.rejects(client.get(SITES_PATH), (e) => e.code === 'udm_unreachable');
});

test('UDM client against the fake UDM', { skip: SKIP_TLS }, async (t) => {
  const c = cert();
  const apiKey = 'UNITKEY-0123456789abcdef';
  const udm = await startFakeUdm({ key: c.key, cert: c.cert, apiKey });
  t.after(() => udm.close());
  const mk = (opts = {}) => createUdmClient({ baseUrl: udm.url, certSha256: c.fingerprint, apiKey, timeoutMs: 1000, ...opts });

  await t.test('pinned read works and sends the key header', async () => {
    const body = await mk().get(SITES_PATH);
    assert.equal(body.data[0].id, SITE_ID);
    assert.equal(udm.requests.at(-1).headers['x-api-key'], apiKey);
    assert.equal(udm.requests.at(-1).method, 'GET');
  });

  await t.test('fingerprint is case-insensitive', async () => {
    await mk({ certSha256: c.fingerprint.toLowerCase() }).get(SITES_PATH);
  });

  await t.test('pin mismatch => udm_cert_changed and no HTTP bytes (no key) sent', async () => {
    const before = udm.requests.length;
    const wrong = c.fingerprint.slice(0, -2) + (c.fingerprint.endsWith('00') ? '11' : '00');
    await assert.rejects(mk({ certSha256: wrong }).get(SITES_PATH), (e) => e.code === 'udm_cert_changed');
    await assert.rejects(mk({ certSha256: wrong }).createQuarantineObject('02:11:22:33:44:55', nameFor('02:11:22:33:44:55')), (e) => e.code === 'udm_cert_changed' && e.maybeSent === false);
    assert.equal(udm.requests.length, before);
  });

  await t.test('create sends one POST with the template body', async () => {
    const mac = randomMac();
    const res = await mk().createQuarantineObject(mac, nameFor(mac));
    assert.match(res.id, /^[0-9a-f]{24}$/);
    const last = udm.requests.at(-1);
    assert.equal(last.method, 'POST');
    assert.equal(last.url, OBJECT_CREATE_PATH);
    assert.deepEqual(JSON.parse(last.body), expectedBody(mac, nameFor(mac)));
    assert.ok(udm.requests.every((r) => r.method === 'GET' || r.method === 'POST'));
  });

  await t.test('non-2xx create => write_failed, raw body not in error', async () => {
    udm.state.postStatus = 500;
    try {
      await assert.rejects(mk().createQuarantineObject('02:11:22:33:44:56', nameFor('02:11:22:33:44:56')), (e) => e.code === 'write_failed' && !e.message.includes(apiKey) && !String(e.stack).includes(apiKey));
    } finally {
      udm.state.postStatus = 201;
    }
  });

  await t.test('timeout => udm_unreachable; create timeout is flagged maybeSent', async () => {
    udm.state.hang = true;
    try {
      await assert.rejects(mk({ timeoutMs: 300 }).get(SITES_PATH), (e) => e.code === 'udm_unreachable');
      await assert.rejects(mk({ timeoutMs: 300 }).createQuarantineObject('02:11:22:33:44:57', nameFor('02:11:22:33:44:57')), (e) => e.code === 'udm_unreachable' && e.maybeSent === true);
    } finally {
      udm.state.hang = false;
    }
  });

  await t.test('3 consecutive auth failures lock the client until restart', async () => {
    const client = mk();
    udm.state.authFail = true;
    for (let i = 0; i < 3; i++) await assert.rejects(client.get(SITES_PATH), (e) => e.code === 'udm_auth_failed' && !e.message.includes(apiKey));
    udm.state.authFail = false;
    const before = udm.requests.length;
    await assert.rejects(client.get(SITES_PATH), (e) => e.code === 'udm_auth_failed');
    await assert.rejects(client.createQuarantineObject('02:11:22:33:44:58', nameFor('02:11:22:33:44:58')), (e) => e.code === 'udm_auth_failed');
    assert.equal(udm.requests.length, before, 'no further calls reach the UDM');
    // a fresh client (restart) works
    await mk().get(SITES_PATH);
  });

  await t.test('a success resets the auth failure count', async () => {
    const client = mk();
    udm.state.authFail = true;
    await assert.rejects(client.get(SITES_PATH));
    await assert.rejects(client.get(SITES_PATH));
    udm.state.authFail = false;
    await client.get(SITES_PATH);
    udm.state.authFail = true;
    await assert.rejects(client.get(SITES_PATH));
    await assert.rejects(client.get(SITES_PATH));
    udm.state.authFail = false;
    await client.get(SITES_PATH);
  });

  await t.test('the fake UDM refuses other verbs (sanity of the fake)', async () => {
    assert.ok(udm.requests.every((r) => ['GET', 'POST'].includes(r.method)));
  });
});
