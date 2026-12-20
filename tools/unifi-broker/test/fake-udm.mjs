// Fake UDM for tests: an HTTPS server with a throwaway self-signed cert.
// Not a test file itself (no tests are declared here).

import https from 'node:https';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function hasOpenssl() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function makeCert(dir, cn = 'unifi.local') {
  const keyPath = path.join(dir, 'udm-key.pem');
  const certPath = path.join(dir, 'udm-cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', `/CN=${cn}`], { stdio: 'ignore' });
  const key = fs.readFileSync(keyPath);
  const cert = fs.readFileSync(certPath);
  const fingerprint = new crypto.X509Certificate(cert).fingerprint256;
  return { key, cert, fingerprint };
}

// The UDM itself is always in its own device list.
export const UDM_DEVICE = Object.freeze({ macAddress: "74:AC:B9:00:00:01", name: "UDM SE", model: "UDMPROSE" });

export const SITE_ID = '88f7af54-98f8-306a-a1c7-c9349722b1f6';

export async function startFakeUdm({ key, cert, apiKey }) {
  const state = {
    sites: [{ id: SITE_ID, internalReference: 'default', name: 'Default' }],
    clients: [],
    devices: [{ ...UDM_DEVICE }],
    configs: [],
    policies: [],
    authFail: false,
    hang: false,
    postStatus: 201,
    postDelayMs: 0,
    readDelayMs: 0,
    createPolicies: true,
    onPost: null, // async (body, req, res) => boolean handled
  };
  const requests = [];
  const leakyBody = (status) => JSON.stringify({ error: status, debug: `expected key ${apiKey}`, trace: 'at Object.<anonymous> (/srv/udm.js:1:1)' });

  const server = https.createServer({ key, cert }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const entry = { method: req.method, url: req.url, headers: req.headers, body: raw };
      requests.push(entry);
      if (state.hang) return; // never answer
      const send = (status, obj) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(typeof obj === 'string' ? obj : JSON.stringify(obj));
      };
      if (req.headers['x-api-key'] !== apiKey || state.authFail) return send(401, leakyBody(401));
      const u = new URL(req.url, 'https://udm');
      const p = u.pathname;
      if (req.method === 'GET') {
        if (state.readDelayMs) await new Promise((r) => setTimeout(r, state.readDelayMs));
        if (p === '/proxy/network/integration/v1/sites') {
          return send(200, { offset: 0, limit: 25, count: state.sites.length, totalCount: state.sites.length, data: state.sites });
        }
        if (p === `/proxy/network/integration/v1/sites/${SITE_ID}/clients`) {
          const limit = Number(u.searchParams.get('limit') ?? 25);
          const offset = Number(u.searchParams.get('offset') ?? 0);
          const data = state.clients.slice(offset, offset + limit);
          return send(200, { offset, limit, count: data.length, totalCount: state.clients.length, data });
        }
        if (p === `/proxy/network/integration/v1/sites/${SITE_ID}/devices`) {
          return send(200, { offset: 0, limit: 200, count: state.devices.length, totalCount: state.devices.length, data: state.devices });
        }
        if (p === '/proxy/network/v2/api/site/default/object-oriented-network-configs') return send(200, state.configs);
        if (p === '/proxy/network/v2/api/site/default/firewall-policies') return send(200, state.policies);
        return send(404, { error: 'not found' });
      }
      if (req.method === 'POST' && p === '/proxy/network/v2/api/site/default/object-oriented-network-config') {
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          return send(400, { error: 'bad json' });
        }
        entry.json = body;
        if (state.onPost) {
          const handled = await state.onPost(body, req, res);
          if (handled) return;
        }
        if (state.postDelayMs) await new Promise((r) => setTimeout(r, state.postDelayMs));
        if (state.postStatus !== 201) return send(state.postStatus, leakyBody(state.postStatus));
        const id = crypto.randomBytes(12).toString('hex');
        const obj = { id, ...body };
        state.configs.push(obj);
        if (state.createPolicies) {
          const mac = body.targets[0].value;
          for (const n of [1, 2, 3]) state.policies.push({ _id: `obj_${id}_${n}`, enabled: true, action: 'BLOCK', source: { client_macs: [mac] } });
        }
        return send(201, obj);
      }
      // Anything else (other verbs, other paths) is recorded and refused.
      return send(405, { error: 'method not allowed' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    url: `https://127.0.0.1:${port}`,
    port,
    state,
    requests,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}
