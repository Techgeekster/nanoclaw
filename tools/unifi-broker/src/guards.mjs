// Pure validation helpers: caller, MAC, reason, never-touch list, dry-run.

import fs from 'node:fs/promises';
import { BrokerError } from './errors.mjs';

// The complete action vocabulary. There is nothing else, on purpose.
export const ACTIONS = Object.freeze(['status', 'audit', 'quarantine']);
const HOST_ACTIONS = Object.freeze(['status', 'audit']);

const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

export function checkCaller(action, caller, allowedFolder) {
  if (!caller || typeof caller !== 'object' || Array.isArray(caller)) {
    throw new BrokerError('caller_not_allowed');
  }
  if (caller.kind === 'host') {
    if (HOST_ACTIONS.includes(action)) return 'host';
    throw new BrokerError('caller_not_allowed', 'The host may call status and audit only, not quarantine.');
  }
  if (caller.kind === 'agent' && typeof caller.folder === 'string' && caller.folder === allowedFolder) {
    return caller.folder;
  }
  throw new BrokerError('caller_not_allowed');
}

// Label a caller for the audit log without trusting its contents. The kind is
// always part of the label, so an agent folder named "host" is recorded as
// "agent:host", never as "host".
export function callerLabel(caller) {
  if (!caller || typeof caller !== 'object' || Array.isArray(caller)) return 'invalid';
  if (caller.kind === 'host') return 'host';
  if (caller.kind === 'agent' && typeof caller.folder === 'string' && caller.folder.length > 0) {
    return `agent:${sanitize(caller.folder, 64)}`;
  }
  return 'invalid';
}

// Comparison key for a MAC from any source: lowercase hex with separators
// stripped. Returns null unless exactly 12 hex digits remain.
export function macKey(raw) {
  if (typeof raw !== 'string') return null;
  const k = raw.toLowerCase().replace(/[:\-.\s]/g, '');
  return /^[0-9a-f]{12}$/.test(k) ? k : null;
}

export function sanitize(value, max) {
  if (typeof value !== 'string') return null;
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?').slice(0, max);
}

export function normalizeMac(raw) {
  if (typeof raw !== 'string') throw new BrokerError('invalid_mac');
  const mac = raw.toLowerCase();
  if (!MAC_RE.test(mac)) throw new BrokerError('invalid_mac');
  if (mac === '00:00:00:00:00:00') throw new BrokerError('invalid_mac');
  if (mac === 'ff:ff:ff:ff:ff:ff') throw new BrokerError('invalid_mac');
  if (parseInt(mac.slice(0, 2), 16) & 1) throw new BrokerError('invalid_mac');
  return mac;
}

export function isValidMac(raw) {
  try {
    normalizeMac(raw);
    return true;
  } catch {
    return false;
  }
}

export function validateReason(reason) {
  if (reason === null) return null;
  if (typeof reason !== 'string') throw new BrokerError('invalid_args', 'The reason must be a string or null.');
  if (reason.length > 200) throw new BrokerError('invalid_args', 'The reason must be at most 200 characters.');
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(reason)) {
    throw new BrokerError('invalid_args', 'The reason must be one line with no control characters.');
  }
  return reason;
}

export function validateQuarantineArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new BrokerError('invalid_args');
  for (const k of Object.keys(args)) {
    if (!['mac', 'reason', 'dry_run'].includes(k)) throw new BrokerError('invalid_args', 'The quarantine arguments contain an unknown field.');
  }
  const mac = normalizeMac(args.mac);
  const reason = validateReason(Object.hasOwn(args, 'reason') ? args.reason : null);
  if (typeof args.dry_run !== 'boolean') throw new BrokerError('invalid_args', 'The dry_run argument must be true or false.');
  return { mac, reason, callerDryRun: args.dry_run };
}

export function validateAuditArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new BrokerError('invalid_args');
  const limit = Object.hasOwn(args, 'limit') ? args.limit : 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new BrokerError('invalid_args', 'The audit limit must be a whole number from 1 to 200.');
  }
  return { limit };
}

// The caller can only add caution: dry-run if either side says so.
export function effectiveDryRun(configDryRun, callerDryRun) {
  if (configDryRun !== false) return { dryRun: true, source: 'broker_config' };
  if (callerDryRun !== false) return { dryRun: true, source: 'caller' };
  return { dryRun: false, source: null };
}

// Lines of "<mac>  # name". Blank lines and comment lines are ignored. Any
// malformed line makes the whole file invalid (fail closed). A file with no
// MAC at all is treated as a mistake (fail closed): it always holds at least
// the agent machine.
export function parseNeverTouch(text) {
  const macs = new Set();
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (line === '') continue;
    const token = line.split(/\s+/)[0].toLowerCase();
    if (!MAC_RE.test(token) || line.split(/\s+/).length !== 1) {
      throw new BrokerError('config_error', 'The never-touch file has a malformed line, so all quarantines are refused.');
    }
    macs.add(token);
  }
  if (macs.size === 0) {
    throw new BrokerError('config_error', 'The never-touch file lists no MAC addresses, so all quarantines are refused.');
  }
  return macs;
}

export async function loadNeverTouch(path) {
  let text;
  try {
    text = await fs.readFile(path, 'utf8');
  } catch {
    throw new BrokerError('config_error', 'The never-touch file could not be read, so all quarantines are refused.');
  }
  return parseNeverTouch(text);
}

const pad = (n) => String(n).padStart(2, '0');

// Q-<mac with dashes>-<YYYYMMDDTHHMM local>
export function quarantineObjectName(mac, date) {
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}T${pad(date.getHours())}${pad(date.getMinutes())}`;
  return `Q-${mac.replace(/:/g, '-')}-${stamp}`;
}

export function isoLocal(date) {
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${ms}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
