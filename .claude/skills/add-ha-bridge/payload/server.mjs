// Home Assistant websocket bridge.
//
// Agents can only reach Home Assistant through the OneCLI gateway, which injects the HA token as an
// `Authorization: Bearer` header. HA's websocket API ignores that header and wants the token inside
// an `auth` message instead, so registry/repair/dashboard commands are out of reach. This bridge
// turns one HTTP request into one websocket command:
//
//   POST http://<bridge-host>:8080/ws/<command type>   body: the command's other fields (JSON)
//   e.g. POST /ws/config/entity_registry/remove   {"entity_id": "sensor.old_thing"}
//
// It stores no token: it forwards the token OneCLI injected into the request. Safety comes from
// which hostname the agent used (OneCLI only injects a token for hosts the agent is granted):
//   - ha-bridge-read  : read-only command types only
//   - ha-bridge-admin : any command type except BLOCKED (credential/user management)
// Every admin call is written to an audit log (never the token).

import http from 'node:http';
import fs from 'node:fs';

const HA_URL = (process.env.HA_URL || '').replace(/\/+$/, '');
const PORT = Number(process.env.PORT || 8080);
const READ_HOST = process.env.READ_HOST || 'ha-bridge-read';
const ADMIN_HOST = process.env.ADMIN_HOST || 'ha-bridge-admin';
const AUDIT_LOG = process.env.AUDIT_LOG || '/data/audit.log';
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 30000);
const MAX_BODY = 1024 * 1024;

if (!/^https?:\/\//.test(HA_URL)) {
  console.error('HA_URL must be set, e.g. http://192.168.0.115:8123');
  process.exit(1);
}
const WS_URL = HA_URL.replace(/^http/, 'ws') + '/api/websocket';

const TYPE_RE = /^[a-z0-9_]+(\/[a-z0-9_]+)*$/;

/** Read-only command types: `get_*`, and anything whose last segment lists, gets, searches or reports. */
export const isReadType = (type) =>
  /^get_[a-z_]+$/.test(type) ||
  /(^|\/)(list|get|info|search|related|list_[a-z_]+|get_[a-z_]+)$/.test(type) ||
  ['ping', 'system_health/info', 'repairs/list_issues', 'lovelace/config', 'lovelace/resources'].includes(type);

/** Never allowed, even on the admin host: minting tokens, managing users and auth, cloud/app credentials. */
export const isBlockedType = (type) =>
  /^(auth|config\/auth|config\/auth_provider|application_credentials|cloud)(\/|$)/.test(type) ||
  /^subscribe|(^|\/)subscribe/.test(type);

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const audit = (entry) => {
  const line = JSON.stringify({ at: new Date().toISOString(), ...entry });
  console.log(line);
  try {
    fs.appendFileSync(AUDIT_LOG, line + '\n');
  } catch {
    /* stdout copy above is enough if the volume is missing */
  }
};

/** Opens a websocket, authenticates with `token`, runs one command, and resolves with HA's result message. */
const runCommand = (token, command) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('timed out waiting for Home Assistant'));
    }, TIMEOUT_MS);
    const finish = (fn, value) => {
      clearTimeout(timer);
      ws.close();
      fn(value);
    };
    ws.onerror = () => finish(reject, new Error('could not reach Home Assistant websocket'));
    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: token }));
      else if (msg.type === 'auth_invalid') finish(reject, Object.assign(new Error('auth_invalid'), { status: 401 }));
      else if (msg.type === 'auth_ok') ws.send(JSON.stringify({ ...command, id: 1 }));
      else if (msg.type === 'result' && msg.id === 1) finish(resolve, msg);
    };
  });

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

const server = http.createServer(async (req, res) => {
  const host = (req.headers.host || '').split(':')[0].toLowerCase();
  const mode = host === ADMIN_HOST ? 'admin' : host === READ_HOST ? 'read' : null;
  const url = new URL(req.url, 'http://x');

  if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
  if (!mode) return send(res, 404, { error: `unknown host ${host}; use ${READ_HOST} or ${ADMIN_HOST}` });
  if (req.method !== 'POST' || !url.pathname.startsWith('/ws/'))
    return send(res, 404, { error: 'use POST /ws/<command type>' });

  const type = url.pathname.slice('/ws/'.length);
  if (!TYPE_RE.test(type)) return send(res, 400, { error: 'invalid command type' });
  if (isBlockedType(type)) return send(res, 403, { error: `command type ${type} is blocked on this bridge` });
  if (mode === 'read' && !isReadType(type))
    return send(res, 403, { error: `${type} is not read-only; ${READ_HOST} only runs read commands` });

  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return send(res, 401, { error: 'no token; is this agent granted the OneCLI secret for this host?' });

  let fields = {};
  try {
    const raw = await readBody(req);
    fields = raw.trim() ? JSON.parse(raw) : {};
    if (typeof fields !== 'object' || Array.isArray(fields) || fields === null) throw new Error('not an object');
  } catch (err) {
    return send(res, err.status || 400, { error: err.status ? err.message : 'body must be a JSON object' });
  }
  delete fields.id;
  delete fields.type;

  try {
    const result = await runCommand(token, { type, ...fields });
    if (mode === 'admin') audit({ type, fields, success: result.success, error: result.error?.code });
    return send(res, result.success ? 200 : 422, { success: result.success, result: result.result, error: result.error });
  } catch (err) {
    if (mode === 'admin') audit({ type, fields, success: false, error: err.message });
    return send(res, err.status || 502, { error: err.message });
  }
});

server.listen(PORT, () => console.log(`ha-ws-bridge on :${PORT} -> ${WS_URL}`));
