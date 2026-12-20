// Request handling and the Unix socket server.

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { BrokerError, errorResponse, okResponse } from './errors.mjs';
import {
  ACTIONS,
  checkCaller,
  callerLabel,
  sanitize,
  validateQuarantineArgs,
  validateAuditArgs,
  effectiveDryRun,
  loadNeverTouch,
  quarantineObjectName,
  isValidMac,
  macKey,
} from './guards.mjs';
import { AuditLog, AuditIntegrityError, newTxn, NOT_SENT_DETAIL } from './audit.mjs';
import { createUdmClient, UdmError, SITES_PATH, OBJECTS_PATH, POLICIES_PATH, clientsPath, devicesPath } from './udm-client.mjs';
import { checkApiKeyFilePerms, ConfigError } from './config.mjs';
import { logLine, describeError, rateLimitedLogger } from './log.mjs';

export const VERSION = '1.0.0';
export const MAX_REQUEST_BYTES = 8 * 1024;
export const MAX_CONNECTIONS = 16;
export const STALE_MS = 20_000; // a request older than this never reaches the intent line. Measured from arrival, and the UDM lookups before the check are several slow HTTPS calls, so it must be well above a few seconds. NanoClaw waits 90 s.
export const MAX_WAITING_QUARANTINES = 5;
export const MAX_CLIENT_PAGES = 25; // 5000 clients
export const REPLY_LINGER_MS = 2000; // after the reply is flushed, the socket is destroyed this much later
export const MAX_CONNECTION_MS = 70_000; // hard lifetime of any connection
export const MAX_REFUSALS_PER_WINDOW = 20; // audited refusal lines per window; the rest are summarised
export const REFUSAL_WINDOW_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const listOf = (body) => (Array.isArray(body) ? body : body && Array.isArray(body.data) ? body.data : null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Failures before a request is a valid envelope (bad JSON, oversized, too
// slow, empty) are not audited, only logged to stderr, rate limited, so a
// noisy client cannot grow the audit log.
const logPreParse = rateLimitedLogger(10, 60_000);
const logAuditFailure = rateLimitedLogger(10, 60_000);

function isEnvelope(req) {
  return !!req && typeof req === 'object' && !Array.isArray(req) && req.v === 1 && typeof req.action === 'string' &&
    !!req.args && typeof req.args === 'object' && !Array.isArray(req.args) &&
    !!req.caller && typeof req.caller === 'object' && !Array.isArray(req.caller);
}

export function createHandler({
  config, udm, audit, verifyDelayMs = 1000, verifyAttempts = 3, now = () => new Date(),
  staleMs = STALE_MS, maxWaiting = MAX_WAITING_QUARANTINES, clock = () => performance.now(),
  maxRefusals = MAX_REFUSALS_PER_WINDOW, refusalWindowMs = REFUSAL_WINDOW_MS,
}) {
  let siteId = null;
  let reachCache = { at: 0, value: false };
  let mutex = Promise.resolve();
  let waiting = 0;

  // One quarantine at a time; at most maxWaiting queued behind it.
  const withMutex = (fn) => {
    if (waiting >= maxWaiting) throw new BrokerError('busy');
    waiting += 1;
    const run = () => {
      waiting -= 1;
      return fn();
    };
    const p = mutex.then(run, run);
    mutex = p.catch(() => {});
    return p;
  };

  async function auditSafe(fields) {
    try {
      return await audit.append(fields, now());
    } catch (err) {
      logAuditFailure(`audit append failed: ${describeError(err)}`);
      return null;
    }
  }

  // Refusal lines are coalesced: at most maxRefusals per window are written;
  // further ones are counted and written as one summary line when the window
  // ends (on the next refusal, or by a timer), so a flood of refused requests
  // cannot grow the log without bound.
  const refusals = { start: -Infinity, used: 0, suppressed: 0, firstAt: null, timer: null };

  async function flushRefusalSummary(force) {
    const w = refusals;
    if (w.suppressed === 0) return;
    if (!force && now().getTime() - w.start < refusalWindowMs) return;
    const n = w.suppressed;
    const from = w.firstAt;
    w.suppressed = 0;
    w.firstAt = null;
    if (w.timer) {
      clearTimeout(w.timer);
      w.timer = null;
    }
    await auditSafe({
      txn: newTxn(), phase: 'request', action: null, caller: null, mac: null, reason: null, result: 'refused',
      detail: `${n} more refused requests since ${from} were not logged one by one (limit ${maxRefusals} per ${Math.round(refusalWindowMs / 1000)}s)`,
    });
  }

  async function auditRefusal(fields) {
    await flushRefusalSummary(false);
    const w = refusals;
    const t = now().getTime();
    if (t - w.start >= refusalWindowMs) {
      w.start = t;
      w.used = 0;
    }
    if (w.used < maxRefusals) {
      w.used += 1;
      return auditSafe(fields);
    }
    if (w.suppressed === 0) w.firstAt = now().toISOString();
    w.suppressed += 1;
    if (!w.timer) {
      w.timer = setTimeout(() => {
        w.timer = null;
        flushRefusalSummary(true).catch(() => {});
      }, Math.max(0, w.start + refusalWindowMs - t));
      w.timer.unref();
    }
    return null;
  }

  async function getSiteId() {
    if (siteId) return siteId;
    const sites = listOf(await udm.get(SITES_PATH));
    if (!sites || sites.length === 0) throw new UdmError('udm_unreachable');
    const pick = sites.find((s) => s && s.internalReference === 'default') ?? (sites.length === 1 ? sites[0] : null);
    if (!pick || typeof pick.id !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(pick.id)) throw new UdmError('udm_unreachable');
    siteId = pick.id;
    return siteId;
  }

  async function gatewayReachable() {
    const t = Date.now();
    if (t - reachCache.at < 10_000) return reachCache.value;
    let value = false;
    try {
      await udm.get(SITES_PATH);
      value = true;
    } catch {
      value = false;
    }
    reachCache = { at: Date.now(), value };
    return value;
  }

  async function knownClientKeys(site) {
    const keys = new Set();
    let offset = 0;
    for (let page = 0; page < MAX_CLIENT_PAGES; page++) {
      const body = await udm.get(clientsPath(site, offset));
      const data = listOf(body);
      if (!data) throw new UdmError('udm_unreachable');
      for (const c of data) {
        const k = c && macKey(c.macAddress);
        if (k) keys.add(k);
      }
      offset += data.length;
      const total = Number.isInteger(body.totalCount) ? body.totalCount : offset;
      if (data.length === 0 || offset >= total) return keys;
    }
    throw new BrokerError('internal_error', 'The UDM client list was too long to check completely.');
  }

  // MACs of UniFi gear. Fails closed: an empty list (the UDM itself is always
  // in it) or any entry without a valid MAC means the check cannot be trusted.
  async function deviceKeys(site) {
    const body = await udm.get(devicesPath(site));
    const data = listOf(body);
    if (!data) throw new UdmError('udm_unreachable');
    if (Number.isInteger(body.totalCount) && body.totalCount > data.length) {
      throw new BrokerError('internal_error', 'The UDM device list is longer than one page, so the broker cannot confirm the device is not network gear.');
    }
    if (data.length === 0) {
      throw new BrokerError('internal_error', 'The UDM device list was empty, so the broker cannot confirm the device is not network gear.');
    }
    const keys = new Set();
    for (const d of data) {
      const k = d && typeof d === 'object' ? macKey(d.macAddress) : null;
      if (!k) throw new BrokerError('internal_error', 'A UDM device entry had no valid MAC address, so the broker cannot confirm the device is not network gear.');
      keys.add(k);
    }
    return keys;
  }

  const targetsInclude = (obj, key) => Array.isArray(obj.targets) && obj.targets.some((t) => t && macKey(t.value) === key);

  function isActiveQuarantine(obj, key) {
    return (
      obj && obj.enabled === true && obj.secure && obj.secure.enabled === true &&
      obj.secure.internet && obj.secure.internet.mode === 'TURN_OFF_INTERNET' && targetsInclude(obj, key)
    );
  }

  async function verifyOnce(id, key) {
    const objs = listOf(await udm.get(OBJECTS_PATH));
    const obj = objs && objs.find((o) => o && (o.id === id || o._id === id));
    if (!obj || obj.enabled !== true || !targetsInclude(obj, key)) return false;
    const policies = listOf(await udm.get(POLICIES_PATH));
    if (!policies) return false;
    for (const n of [1, 2, 3]) {
      const p = policies.find((x) => x && x._id === `obj_${id}_${n}`);
      if (!p || p.enabled !== true || p.action !== 'BLOCK') return false;
      const macs = p.source && Array.isArray(p.source.client_macs) ? p.source.client_macs.map(macKey) : [];
      if (!macs.includes(key)) return false;
    }
    return true;
  }

  async function verify(id, key) {
    for (let i = 0; i < verifyAttempts; i++) {
      if (i > 0) await sleep(verifyDelayMs);
      try {
        if (await verifyOnce(id, key)) return true;
      } catch {
        // counts as a failed attempt; never retry the write
      }
    }
    return false;
  }

  function rateLimited() {
    const t = now().getTime();
    const times = audit.realWriteTimes();
    const inDay = times.filter((x) => t - x < DAY_MS).length;
    if (inDay >= config.max_real_writes_per_day) return true;
    const last = times.length ? Math.max(...times) : null;
    return last !== null && t - last < config.min_seconds_between_writes * 1000;
  }

  // Refuse if the caller has gone or the request is too old: NanoClaw gives up
  // after its own timeout (90 s for a quarantine) and tells the agent the write
  // may or may not have happened, so a write that starts after that point would
  // surprise everyone. staleMs stays well below that, and isGone() catches a
  // caller that already left.
  function assertFresh(meta) {
    if (meta.isGone()) throw new BrokerError('request_stale', 'The caller went away before the write started, so nothing was changed.');
    if (clock() - meta.arrivedAt > staleMs) throw new BrokerError('request_stale');
  }

  async function doQuarantine(base, args, meta) {
    // 2. args
    const { mac, reason, callerDryRun } = validateQuarantineArgs(args);
    const key = macKey(mac);
    base.mac = mac;
    base.reason = reason;
    // 3. never-touch (file, fail closed; then UniFi gear by device list)
    const never = await loadNeverTouch(config.never_touch_file);
    if (never.has(mac)) throw new BrokerError('never_touch');
    const site = await getSiteId();
    if ((await deviceKeys(site)).has(key)) throw new BrokerError('never_touch', 'That MAC belongs to UniFi network gear, so the broker will not quarantine it.');
    // 4. known client
    if (!(await knownClientKeys(site)).has(key)) throw new BrokerError('unknown_device');
    // 5. already quarantined
    const objs = listOf(await udm.get(OBJECTS_PATH));
    if (!objs) throw new UdmError('udm_unreachable');
    const existing = objs.find((o) => isActiveQuarantine(o, key));
    const { dryRun, source } = effectiveDryRun(config.dry_run, callerDryRun);
    if (existing) {
      const entry = await auditSafe({ ...base, phase: 'request', result: 'already_quarantined', detail: sanitize(String(existing.name ?? ''), 100) });
      return okResponse({
        dry_run: dryRun, mac, created_id: null, object_name: typeof existing.name === 'string' ? sanitize(existing.name, 100) : null,
        already_quarantined: true, audit_entry: entry ? entry.txn : null,
      });
    }
    // 6. object cap
    const ours = objs.filter((o) => o && typeof o.name === 'string' && o.name.startsWith('Q-')).length;
    if (ours >= config.max_objects) throw new BrokerError('object_cap_reached');
    const name = quarantineObjectName(mac, now());
    // 7. dry run, decided before the rate limit (which counts real writes
    //    only), so a dry run is never refused as rate_limited. It works with a
    //    broken chain, but not if its own audit line could not be written.
    if (dryRun) {
      const entry = await auditSafe({ ...base, phase: 'request', result: 'dry_run', detail: `would create ${name} (dry run set by ${source})` });
      if (!entry) return errorResponse('internal_error', 'The broker could not write its audit log, so the dry run was not recorded; nothing was changed.');
      return okResponse({
        dry_run: true, dry_run_source: source, mac, created_id: null, object_name: name,
        already_quarantined: false, audit_entry: entry.txn,
      });
    }
    // 7b. rate limit (real writes only)
    if (rateLimited()) throw new BrokerError('rate_limited');
    // 8. real write: freshness, key perms, audit integrity, intent (fsync)
    //    BEFORE the request, then outcome.
    assertFresh(meta);
    try {
      checkApiKeyFilePerms(config.api_key_file);
    } catch {
      throw new BrokerError('config_error', 'The API key file permissions are too open, so the broker refused to write.');
    }
    if (audit.problem) throw new BrokerError('config_error', auditRefusalMessage());
    try {
      await audit.append({ ...base, phase: 'intent', result: 'pending', detail: name }, now(), { requireIntact: true });
    } catch (err) {
      if (err instanceof AuditIntegrityError) {
        throw new BrokerError('config_error', auditRefusalMessage());
      }
      logLine(`audit intent append failed: ${describeError(err)}`);
      // If the line reached the file before sync/close failed, close the txn
      // so the audit does not report it as unknown. This exact detail also
      // keeps the attempt out of the rate limit: nothing was sent.
      if (audit.entries.some((e) => e.txn === base.txn && e.phase === 'intent')) {
        await writeOutcome(base, 'failed', NOT_SENT_DETAIL);
      }
      return errorResponse('internal_error', 'The broker could not write its audit log, so nothing was changed.');
    }
    let created;
    try {
      created = await udm.createQuarantineObject(mac, name);
    } catch (err) {
      const code = err instanceof UdmError ? err.code : 'internal_error';
      const ambiguous = err instanceof UdmError && err.maybeSent;
      await writeOutcome(base, ambiguous ? 'unknown' : 'failed', ambiguous ? `${code}; the object may or may not exist` : `${code}; nothing was created`);
      if (ambiguous) {
        return errorResponse(code, 'The UDM did not confirm the create request, so the block may or may not exist; check the audit log and ask the owner to look in the UniFi app before retrying.');
      }
      return errorResponse(code);
    }
    const verified = await verify(created.id, key);
    await writeOutcome(base, verified ? 'created' : 'unverified', `id ${sanitize(created.id, 128)} name ${name}`);
    const data = {
      dry_run: false, mac, created_id: created.id, object_name: name,
      already_quarantined: false, verified, audit_entry: base.txn,
    };
    if (!verified) data.message = 'The block object was created but could not be verified; ask the owner to check it in the UniFi app.';
    return okResponse(data);
  }

  function auditRefusalMessage() {
    return audit.halted
      ? 'The audit log was changed, replaced or removed while the broker was running, so it refuses writes and dry runs until it is restarted.'
      : 'The audit log is damaged or was changed, so the broker refused to write; dry runs still work.';
  }

  async function writeOutcome(base, result, detail) {
    try {
      await audit.append({ ...base, phase: 'outcome', result, detail }, now());
    } catch (err) {
      logLine(`audit outcome append failed after the write (txn ${base.txn}): ${describeError(err)}`);
    }
  }

  async function doStatus() {
    const problem = await audit.integrity();
    const data = {
      dry_run: config.dry_run !== false,
      config_loaded: true,
      gateway_reachable: await gatewayReachable(),
      last_write_at: audit.lastWriteAt(),
      audit_entries: audit.count,
      audit_chain_ok: audit.chainOk,
      version: VERSION,
    };
    if (problem) {
      data.real_writes_refused = true;
      data.warning = audit.halted
        ? `AUDIT LOG FILE CHANGED, REPLACED OR REMOVED: ${problem} Nothing more is written to it and dry runs fail until restart; tell the owner.`
        : `AUDIT LOG HASH CHAIN IS BROKEN OR THE FILE CHANGED: ${problem} Dry runs still work; tell the owner.`;
    }
    const torn = audit.tornLine;
    if (torn) {
      data.audit_torn_line_ignored = true;
      data.audit_note = `One incomplete audit line (line ${torn.line}, ${torn.bytes} bytes) was ignored at startup, probably from a crash mid-write; tell the owner.`;
    }
    return okResponse(data);
  }

  function toError(err) {
    if (err instanceof BrokerError || err instanceof UdmError) return errorResponse(err.code, err instanceof BrokerError ? err.message : undefined);
    if (err instanceof ConfigError) return errorResponse('config_error');
    logLine(`internal error: ${describeError(err)}`);
    return errorResponse('internal_error');
  }

  const normMeta = (meta) => ({
    arrivedAt: meta && Number.isFinite(meta.arrivedAt) ? meta.arrivedAt : clock(),
    isGone: meta && typeof meta.isGone === 'function' ? meta.isGone : () => false,
  });

  // Never throws. meta: { arrivedAt (clock() units), isGone() } from the socket.
  async function handle(req, meta) {
    const m = normMeta(meta);
    const base = { txn: newTxn(), action: null, caller: null, mac: null, reason: null };
    try {
      if (!isEnvelope(req)) {
        logPreParse('refused a request that is not a valid envelope (bad_request)');
        return errorResponse('bad_request');
      }
      base.action = sanitize(req.action, 32);
      base.caller = callerLabel(req.caller);
      if (req.action === 'quarantine') {
        base.mac = isValidMac(req.args.mac) ? req.args.mac.toLowerCase() : sanitize(req.args.mac, 32);
        base.reason = sanitize(req.args.reason, 200);
      }
      if (!ACTIONS.includes(req.action)) {
        await auditRefusal({ ...base, phase: 'request', result: 'refused', detail: 'unknown_action' });
        return errorResponse('unknown_action');
      }
      // 1. caller
      checkCaller(req.action, req.caller, config.allowed_caller_folder);
      if (req.action === 'status') return await doStatus();
      if (req.action === 'audit') {
        const { limit } = validateAuditArgs(req.args);
        return okResponse({ entries: audit.summarize(limit) });
      }
      return await withMutex(async () => {
        try {
          return await doQuarantine(base, req.args, m);
        } catch (err) {
          const res = toError(err);
          await auditRefusal({ ...base, phase: 'request', result: 'refused', detail: res.error.code });
          return res;
        }
      });
    } catch (err) {
      const res = toError(err);
      await auditRefusal({ ...base, phase: 'request', result: 'refused', detail: res.error.code });
      return res;
    }
  }

  async function handleLine(line, meta) {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      logPreParse('refused a request that is not valid JSON (bad_request)');
      return errorResponse('bad_request');
    }
    try {
      return await handle(req, meta);
    } catch {
      return errorResponse('internal_error');
    }
  }

  return { handle, handleLine, drain: () => mutex };
}

function resolveGid(groupName, groupFile) {
  const text = fs.readFileSync(groupFile, 'utf8');
  for (const line of text.split('\n')) {
    const parts = line.split(':');
    if (parts.length >= 3 && parts[0] === groupName && /^\d+$/.test(parts[2])) return Number(parts[2]);
  }
  throw new Error(`Group "${groupName}" was not found in ${groupFile}.`);
}

const SHARED_TMP_DIRS = ['/tmp', '/var/tmp', '/dev/shm'];

// The socket's directory must belong to this user (or root) and must not be
// writable by group or others, sticky (a shared drop box) or under a shared
// tmp directory: otherwise someone else could swap the socket file.
export function checkSocketDir(socketPath) {
  const dir = path.dirname(socketPath);
  let real;
  let st;
  try {
    real = fs.realpathSync(dir);
    st = fs.statSync(real);
  } catch (err) {
    throw new Error(`The socket directory ${dir} cannot be used (${(err && err.code) || 'error'}).`);
  }
  if (!st.isDirectory()) throw new Error(`The socket directory ${dir} is not a directory.`);
  if (SHARED_TMP_DIRS.some((t) => real === t || real.startsWith(`${t}/`))) {
    throw new Error(`The socket directory ${dir} is a shared temporary directory; use a private one such as /run/unifi-broker.`);
  }
  if (st.mode & 0o1000) throw new Error(`The socket directory ${dir} is sticky (shared); use a private one such as /run/unifi-broker.`);
  if (st.mode & 0o022) throw new Error(`The socket directory ${dir} is group- or world-writable; refusing to listen there.`);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  if (st.uid !== uid && st.uid !== 0) throw new Error(`The socket directory ${dir} belongs to another user; refusing to listen there.`);
}

async function clearStaleSocket(p) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  if (!st.isSocket()) throw new Error(`${p} exists and is not a socket; refusing to replace it.`);
  const live = await new Promise((resolve) => {
    const c = net.connect(p);
    c.once('connect', () => { c.destroy(); resolve(true); });
    c.once('error', () => resolve(false));
  });
  if (live) throw new Error(`Another process is already listening on ${p}.`);
  fs.unlinkSync(p);
}

export async function listen({
  handler, config, groupFile = '/etc/group', readTimeoutMs = 5000, maxConnections = MAX_CONNECTIONS, clock = () => performance.now(),
  lingerMs = REPLY_LINGER_MS, maxLifetimeMs = MAX_CONNECTION_MS,
}) {
  checkSocketDir(config.socket_path);
  const gid = resolveGid(config.socket_group, groupFile);
  const mode = parseInt(config.socket_mode, 8);
  await clearStaleSocket(config.socket_path);

  const server = net.createServer({ allowHalfOpen: true }, (sock) => {
    const arrivedAt = clock();
    const chunks = [];
    let size = 0;
    let extra = 0;
    let done = false;
    let ended = false;
    let closed = false;
    let overflow = false;
    // The client's side is gone if the socket closed or we saw its FIN after
    // the request (NanoClaw keeps its side open until it reads the reply and
    // only closes on give-up), or it kept sending past the request.
    const isGone = () => sock.destroyed || closed || ended || overflow;
    sock.on('error', (err) => {
      if (err && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) return;
      logLine(`socket error: ${describeError(err)}`);
    });
    // Hard lifetime: no connection outlives this, whatever the peer does.
    const lifetime = setTimeout(() => sock.destroy(), maxLifetimeMs);
    lifetime.unref();
    let linger = null;
    sock.on('close', () => {
      closed = true;
      clearTimeout(lifetime);
      if (linger) clearTimeout(linger);
    });
    // Once the reply is flushed, give the peer a short while to read it and
    // close, then destroy the socket, so an idle peer cannot hold a slot.
    const respond = (obj) => {
      if (sock.destroyed || sock.writableEnded) return;
      try {
        sock.end(JSON.stringify(obj) + '\n', () => {
          if (sock.destroyed) return;
          linger = setTimeout(() => sock.destroy(), lingerMs);
          linger.unref();
        });
      } catch {
        // client vanished
      }
    };
    const refuseUnparsed = (why, message) => {
      done = true;
      clearTimeout(deadline);
      logPreParse(`refused a request before parsing (${why})`);
      respond(errorResponse('bad_request', message));
    };
    // Total deadline from connect, not an idle timer: a slow trickle of bytes
    // cannot hold the connection open.
    const deadline = setTimeout(() => {
      if (done) return;
      refuseUnparsed('read deadline', 'The request was not received in time.');
      setTimeout(() => sock.destroy(), 100).unref();
    }, readTimeoutMs);
    deadline.unref();
    const run = (line) => {
      done = true;
      clearTimeout(deadline);
      handler.handleLine(line, { arrivedAt, isGone }).then(respond, () => respond(errorResponse('internal_error')));
    };
    sock.on('data', (chunk) => {
      if (done) {
        // Keep reading so a client FIN is noticed, but bounded.
        extra += chunk.length;
        if (extra > MAX_REQUEST_BYTES && !overflow) {
          overflow = true;
          sock.pause();
        }
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
      const buf = Buffer.concat(chunks);
      const nl = buf.indexOf(0x0a);
      if ((nl === -1 && size > MAX_REQUEST_BYTES) || nl > MAX_REQUEST_BYTES) {
        refuseUnparsed('oversized', 'The request was larger than 8 KiB.');
        return;
      }
      if (nl !== -1) run(buf.subarray(0, nl).toString('utf8'));
    });
    sock.on('end', () => {
      ended = true;
      if (done) return;
      const buf = Buffer.concat(chunks);
      if (buf.length === 0) {
        refuseUnparsed('empty', undefined);
        return;
      }
      run(buf.toString('utf8'));
    });
  });
  server.maxConnections = maxConnections;
  server.on('error', (err) => logLine(`server error: ${describeError(err)}`));

  // Create the socket with no group/world bits until chmod sets the final mode.
  const oldMask = process.umask(0o177);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.socket_path, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } finally {
    process.umask(oldMask);
  }
  try {
    // Group first, then the mode: the socket is never group-accessible while
    // it still has the broker's own primary group.
    fs.chownSync(config.socket_path, -1, gid);
    fs.chmodSync(config.socket_path, mode);
  } catch (err) {
    server.close();
    throw new Error(`Could not set socket mode or group (${err.code || 'error'}); the broker user must be in group "${config.socket_group}".`);
  }

  const close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
      try {
        if (fs.lstatSync(config.socket_path).isSocket()) fs.unlinkSync(config.socket_path);
      } catch {
        // already gone
      }
    });
  return { server, close };
}

// Build everything from a validated config. Tests inject udm/audit/options.
export async function startBroker({ config, apiKey, udm, audit, groupFile, readTimeoutMs, verifyDelayMs, udmTimeoutMs, staleMs, maxWaiting, maxConnections, lingerMs, maxLifetimeMs }) {
  const udmClient = udm ?? createUdmClient({ baseUrl: config.udm_base_url, certSha256: config.udm_cert_sha256, apiKey, timeoutMs: udmTimeoutMs ?? 8000 });
  const auditLog = audit ?? (await AuditLog.open(config.audit_log));
  const handler = createHandler({ config, udm: udmClient, audit: auditLog, verifyDelayMs, staleMs, maxWaiting });
  const { server, close } = await listen({ handler, config, groupFile, readTimeoutMs, maxConnections, lingerMs, maxLifetimeMs });
  return { server, close, handler, audit: auditLog, drain: () => handler.drain() };
}
