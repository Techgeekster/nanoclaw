// Config loading and validation, plus reading the API key file.
// Errors thrown here are ConfigError with messages that never contain secrets.

import fs from 'node:fs';

export const DEFAULT_CONFIG_PATH = '/etc/unifi-broker/config.json';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0 && v.length <= 4096;
const isAbsPath = (v) => isNonEmptyString(v) && v.startsWith('/') && !v.includes('\0');
const isInt = (min, max) => (v) => Number.isInteger(v) && v >= min && v <= max;
const noPlaceholder = (v) => !String(v).includes('CHANGE_ME');

const FIELDS = Object.freeze({
  socket_path: { required: true, check: (v) => isAbsPath(v) && Buffer.byteLength(v) < 104, hint: 'an absolute path shorter than 104 bytes' },
  socket_mode: { required: false, default: '0660', check: (v) => typeof v === 'string' && /^0?[0-7]{3}$/.test(v) && (parseInt(v, 8) & 0o007) === 0, hint: 'an octal string like "0660" with no world bits' },
  socket_group: { required: true, check: (v) => isNonEmptyString(v) && noPlaceholder(v) && /^[a-z_][a-z0-9_-]*\$?$/i.test(v), hint: 'an existing group name' },
  allowed_caller_folder: { required: true, check: (v) => isNonEmptyString(v) && /^[a-z0-9][a-z0-9_-]*$/i.test(v), hint: 'an agent folder name' },
  dry_run: { required: false, default: true, check: (v) => typeof v === 'boolean', hint: 'true or false' },
  udm_base_url: { required: true, check: checkBaseUrl, hint: 'an https:// URL with no path, user or query' },
  udm_cert_sha256: { required: true, check: (v) => typeof v === 'string' && /^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/.test(v), hint: '32 colon-separated hex pairs' },
  api_key_file: { required: true, check: isAbsPath, hint: 'an absolute path' },
  never_touch_file: { required: true, check: isAbsPath, hint: 'an absolute path' },
  audit_log: { required: true, check: isAbsPath, hint: 'an absolute path' },
  max_objects: { required: false, default: 20, check: isInt(1, 1000), hint: 'a whole number from 1 to 1000' },
  max_real_writes_per_day: { required: false, default: 3, check: isInt(0, 1000), hint: 'a whole number from 0 to 1000' },
  min_seconds_between_writes: { required: false, default: 60, check: isInt(0, 86400), hint: 'a whole number from 0 to 86400' },
});

function checkBaseUrl(v) {
  if (!isNonEmptyString(v)) return false;
  let u;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash && (u.pathname === '/' || u.pathname === '');
}

export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('Config must be a JSON object.');
  }
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(FIELDS, key)) throw new ConfigError(`Config has an unknown key "${safeKey(key)}".`);
  }
  const out = {};
  for (const [key, spec] of Object.entries(FIELDS)) {
    if (!Object.hasOwn(raw, key)) {
      if (spec.required) throw new ConfigError(`Config is missing the required key "${key}".`);
      out[key] = spec.default;
      continue;
    }
    if (!spec.check(raw[key])) throw new ConfigError(`Config key "${key}" must be ${spec.hint}.`);
    out[key] = raw[key];
  }
  out.udm_cert_sha256 = out.udm_cert_sha256.toUpperCase();
  out.udm_base_url = new URL(out.udm_base_url).origin;
  return Object.freeze(out);
}

function safeKey(key) {
  return String(key).replace(/[^\w.-]/g, '?').slice(0, 64);
}

export function loadConfig(path) {
  let text;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch (err) {
    throw new ConfigError(`Could not read the config file (${err && err.code ? err.code : 'error'}).`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError('The config file is not valid JSON.');
  }
  return validateConfig(raw);
}

// Throws ConfigError if the key file is missing, not a regular file, or
// readable by group or others.
export function checkApiKeyFilePerms(path) {
  let st;
  try {
    st = fs.statSync(path);
  } catch (err) {
    throw new ConfigError(`Could not read the API key file (${err && err.code ? err.code : 'error'}).`);
  }
  if (!st.isFile()) throw new ConfigError('The API key file is not a regular file.');
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new ConfigError('The API key file is not owned by the user running the broker.');
  }
  if ((st.mode & 0o077) !== 0) {
    throw new ConfigError('The API key file is readable by group or others; run chmod 600 on it.');
  }
}

export function readApiKey(path) {
  checkApiKeyFilePerms(path);
  let text;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch (err) {
    throw new ConfigError(`Could not read the API key file (${err && err.code ? err.code : 'error'}).`);
  }
  const key = text.replace(/[\r\n]+$/, '').trim();
  if (key.length < 8 || key.length > 512 || !/^[\x21-\x7e]+$/.test(key)) {
    throw new ConfigError('The API key file does not contain a single printable key.');
  }
  return key;
}
