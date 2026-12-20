// UDM HTTP client. It can do exactly two things:
//   get(path)                        read-only, path must match the allowlist
//   createQuarantineObject(mac,name) one create request to the object path,
//                                    body is a fixed template
// There is no generic request function and no other verb.
//
// TLS: the UDM uses a self-signed cert, so we pin the SHA-256 fingerprint of
// the leaf certificate. Node does not call checkServerIdentity when the chain
// itself fails verification (as a self-signed chain always does), so the pin
// is enforced on 'secureConnect', before a single byte of the HTTP request
// (and therefore the API key) is written to the socket. checkServerIdentity is
// also set to the same pin check as a second layer.

import tls from 'node:tls';
import http from 'node:http';
import net from 'node:net';

// The only two methods this client can ever send, keyed by operation. A
// null-prototype object, looked up with Object.hasOwn, so no inherited key
// (constructor, __proto__, toString...) can ever be a method.
const METHOD = Object.freeze(Object.assign(Object.create(null), { read: 'GET', create: 'POST' }));

export const OBJECT_CREATE_PATH = '/proxy/network/v2/api/site/default/object-oriented-network-config';

export const SITES_PATH = '/proxy/network/integration/v1/sites';
export const OBJECTS_PATH = '/proxy/network/v2/api/site/default/object-oriented-network-configs';
export const POLICIES_PATH = '/proxy/network/v2/api/site/default/firewall-policies';
export const clientsPath = (siteId, offset) => `/proxy/network/integration/v1/sites/${siteId}/clients?limit=200&offset=${offset}`;
export const devicesPath = (siteId) => `/proxy/network/integration/v1/sites/${siteId}/devices?limit=200`;

const SITE_ID = '[A-Za-z0-9-]{1,64}';
export const READ_PATH_PATTERNS = Object.freeze([
  /^\/proxy\/network\/integration\/v1\/sites$/,
  new RegExp(`^/proxy/network/integration/v1/sites/${SITE_ID}/clients\\?limit=200&offset=(0|[1-9][0-9]{0,5})$`),
  new RegExp(`^/proxy/network/integration/v1/sites/${SITE_ID}/devices\\?limit=200$`),
  /^\/proxy\/network\/v2\/api\/site\/default\/object-oriented-network-configs$/,
  /^\/proxy\/network\/v2\/api\/site\/default\/firewall-policies$/,
]);

export function isAllowedReadPath(path) {
  return typeof path === 'string' && READ_PATH_PATTERNS.some((re) => re.test(path));
}

const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const NAME_RE = /^Q-([0-9a-f]{2}-){5}[0-9a-f]{2}-\d{8}T\d{4}$/;

// Fixed body template (verified on UniFi Network 11.2.51). Only `name` and the
// single target MAC vary. `enabled` is always true.
const TEMPLATE_JSON = JSON.stringify({
  enabled: true,
  name: '__NAME__',
  qos: {
    all_traffic: true,
    apps: { enabled: false, values: [] },
    domains: { enabled: false, values: [] },
    download_limit: { burst: 'DISABLED', enabled: false, limit: 10000 },
    enabled: false,
    ip_addresses: { enabled: false, values: [] },
    mode: 'LIMIT',
    regions: { enabled: false, values: [] },
    upload_limit: { burst: 'DISABLED', enabled: false, limit: 10000 },
  },
  route: {
    apps: { enabled: false, values: [] },
    domains: { enabled: false, values: [] },
    enabled: false,
    ip_addresses: { enabled: false, values: [] },
    regions: { enabled: false, values: [] },
  },
  secure: { enabled: true, internet: { mode: 'TURN_OFF_INTERNET', schedule: { mode: 'ALWAYS' } } },
  target_type: 'CLIENTS',
  targets: [{ type: 'MAC', value: '__MAC__' }],
});

export function buildQuarantineBody(mac, name) {
  if (typeof mac !== 'string' || !MAC_RE.test(mac)) throw new UdmError('internal_error');
  if (typeof name !== 'string' || !NAME_RE.test(name)) throw new UdmError('internal_error');
  const body = JSON.parse(TEMPLATE_JSON);
  body.name = name;
  body.targets[0].value = mac;
  body.enabled = true;
  return body;
}

export class UdmError extends Error {
  // code: udm_unreachable | udm_auth_failed | udm_cert_changed | write_failed | internal_error
  // maybeSent: true when a create request may have reached the UDM.
  constructor(code, { maybeSent = false, status = null } = {}) {
    super(`UDM request failed: ${code}`);
    this.name = 'UdmError';
    this.code = code;
    this.maybeSent = maybeSent;
    this.status = status;
  }
}

const normFp = (s) => String(s || '').toUpperCase().replace(/[^0-9A-F]/g, '');

export function createUdmClient({ baseUrl, certSha256, apiKey, timeoutMs = 8000, maxBodyBytes = 8 * 1024 * 1024, maxAuthFailures = 3 }) {
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:') throw new UdmError('internal_error');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port ? Number(url.port) : 443;
  const pin = normFp(certSha256);
  if (pin.length !== 64) throw new UdmError('internal_error');
  if (typeof apiKey !== 'string' || apiKey.length === 0) throw new UdmError('internal_error');

  let authFailures = 0;

  const pinMatches = (cert) => !!cert && normFp(cert.fingerprint256) === pin;

  function openPinnedSocket(deadline) {
    return new Promise((resolve, reject) => {
      const opts = {
        host,
        port,
        // Allowed only because the pin check below is mandatory.
        rejectUnauthorized: false,
        checkServerIdentity: (_h, cert) => (pinMatches(cert) ? undefined : new UdmError('udm_cert_changed')),
      };
      if (!net.isIP(host)) opts.servername = host;
      const sock = tls.connect(opts);
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        sock.destroy();
        reject(err);
      };
      const timer = setTimeout(() => fail(new UdmError('udm_unreachable')), Math.max(1, deadline - Date.now()));
      sock.once('secureConnect', () => {
        clearTimeout(timer);
        if (settled) return;
        if (!pinMatches(sock.getPeerCertificate())) {
          fail(new UdmError('udm_cert_changed'));
          return;
        }
        settled = true;
        resolve(sock);
      });
      sock.once('error', () => {
        clearTimeout(timer);
        fail(new UdmError('udm_unreachable'));
      });
    });
  }

  // op is 'read' or 'create'; the method comes only from the frozen METHOD map.
  async function send(op, path, bodyObj) {
    const method = typeof op === 'string' && Object.hasOwn(METHOD, op) ? METHOD[op] : null;
    if (method === null) throw new UdmError('internal_error');
    if (authFailures >= maxAuthFailures) throw new UdmError('udm_auth_failed');
    const deadline = Date.now() + timeoutMs;
    const sock = await openPinnedSocket(deadline);
    const payload = bodyObj === undefined ? null : Buffer.from(JSON.stringify(bodyObj));
    const headers = { 'X-API-KEY': apiKey, Accept: 'application/json', Host: url.host };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    return await new Promise((resolve, reject) => {
      let settled = false;
      let written = false;
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(val);
      };
      const failNet = () => {
        req.destroy();
        sock.destroy();
        finish(reject, new UdmError('udm_unreachable', { maybeSent: op === 'create' && written }));
      };
      const req = http.request(
        { host, port, method, path, headers, createConnection: () => sock },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (c) => {
            size += c.length;
            if (size > maxBodyBytes) {
              res.destroy();
              failNet();
              return;
            }
            chunks.push(c);
          });
          res.on('error', failNet);
          res.on('end', () => {
            sock.destroy();
            const status = res.statusCode;
            if (status === 401 || status === 403) {
              authFailures += 1;
              finish(reject, new UdmError('udm_auth_failed', { status }));
              return;
            }
            if (status < 200 || status > 299) {
              const code = op === 'create' ? 'write_failed' : 'udm_unreachable';
              // A clear 4xx means the UDM refused the request. Anything else
              // (5xx, gateway timeout, odd 1xx/3xx) after the request was sent
              // may still have created the object.
              const refused = status >= 400 && status <= 499;
              finish(reject, new UdmError(code, { status, maybeSent: op === 'create' && !refused }));
              return;
            }
            authFailures = 0;
            let parsed;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              const code = op === 'create' ? 'write_failed' : 'udm_unreachable';
              finish(reject, new UdmError(code, { status, maybeSent: op === 'create' }));
              return;
            }
            finish(resolve, { status, body: parsed });
          });
        },
      );
      const timer = setTimeout(failNet, Math.max(1, deadline - Date.now()));
      req.on('error', failNet);
      written = true;
      req.end(payload ?? undefined);
    });
  }

  async function get(path) {
    if (!isAllowedReadPath(path)) throw new UdmError('internal_error');
    const { body } = await send('read', path);
    return body;
  }

  async function createQuarantineObject(mac, name) {
    const body = buildQuarantineBody(mac, name);
    const res = await send('create', OBJECT_CREATE_PATH, body);
    const id = res.body && typeof res.body === 'object' ? (res.body.id ?? res.body._id) : undefined;
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      throw new UdmError('write_failed', { status: res.status, maybeSent: true });
    }
    return { id, status: res.status };
  }

  return Object.freeze({ get, createQuarantineObject });
}
