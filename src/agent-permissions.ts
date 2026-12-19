/**
 * Per-agent network permissions (fork; FORK-README "Per-agent network permissions").
 *
 * Iron Proxy has one principal for the whole install, so which agent may reach
 * which site is decided here. The policy lives in one JSON file,
 * `data/agent-permissions.json`, keyed by agent group folder:
 *
 *   { "version": 1,
 *     "agents": { "robert": { "unlisted": "never", "rules": [
 *        { "host": "gmail.googleapis.com", "methods": ["*"], "level": "allow" } ] } },
 *     "research": [ { "sessionId": "...", "agentFolder": "...", "topic": "...",
 *                     "grantedAt": "...", "expiresAt": "..." } ] }
 *
 * This module is the store and the matcher. The coordinator hook that applies
 * it is `agent-permissions-gate.ts`; `ncl permissions` edits it.
 *
 * Writes are atomic (temp file + rename) and synchronous, so a read-modify-write
 * never interleaves with another one in this process. A file that exists but
 * does not validate is never overwritten and makes the gate ask for everything.
 */
import fs from 'node:fs';
import path from 'node:path';

import { DATA_DIR } from './config.js';

export type PermissionLevel = 'allow' | 'ask' | 'never';
/** ask: a card. never: denied. read: research-style reads to uncredentialed hosts pass, anything else asks. */
export type UnlistedMode = 'ask' | 'never' | 'read';
export const UNLISTED_MODES: readonly UnlistedMode[] = ['ask', 'never', 'read'];

export interface PermissionRule {
  /** Exact host ("api.example.com") or "*.example.com" (subdomains only, like the front's allowlist). */
  host: string;
  /** ["*"] or upper-case methods. */
  methods: string[];
  /** Matches the path itself or anything below it ("/v1" covers "/v1" and "/v1/x", not "/v10"). */
  pathPrefix?: string;
  level: PermissionLevel;
  label?: string;
}

export interface AgentPolicy {
  unlisted: UnlistedMode;
  /**
   * Written by the Iron branch (multi-account Google through Iron). This branch
   * has no account grants: OneCLI owns accounts, and the gate denies every
   * account-marked request. The value is kept as read so that a file written
   * there is not rejected and does not lose the key when this branch saves it.
   */
  accounts?: unknown;
  rules: PermissionRule[];
}

export interface ResearchGrant {
  sessionId: string;
  agentFolder: string;
  topic: string;
  grantedAt: string;
  expiresAt: string;
}

export interface PermissionsFile {
  version: 1;
  agents: Record<string, AgentPolicy>;
  research: ResearchGrant[];
}

export const RESEARCH_DEFAULT_HOURS = 4;
export const RESEARCH_MAX_HOURS = 8;

const HOST = /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const METHOD = /^[A-Z]{1,16}$/;
const FOLDER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const LEVELS: readonly PermissionLevel[] = ['allow', 'ask', 'never'];
const SEVERITY: Record<PermissionLevel, number> = { allow: 0, ask: 1, never: 2 };

export function permissionsFilePath(): string {
  return path.join(DATA_DIR, 'agent-permissions.json');
}

export function emptyPermissions(): PermissionsFile {
  return { version: 1, agents: {}, research: [] };
}

/** Dot segments, encoded dots or slashes, doubled slashes and backslashes make a path ambiguous upstream. */
export function unsafePath(value: string): boolean {
  return /\.\.|%2e|%2f|%5c|\/\/|\\/i.test(value);
}

export function normalizeHost(raw: string): string {
  const host = raw.trim().toLowerCase();
  if (!HOST.test(host))
    throw new Error(`Invalid host "${raw}": use a bare host name such as api.example.com or *.example.com`);
  return host;
}

export function normalizeMethods(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : raw === undefined || raw === null
        ? ['*']
        : null;
  if (!list) throw new Error('methods must be a list such as GET,HEAD or *');
  const methods = [...new Set(list.map((m) => String(m).trim().toUpperCase()).filter(Boolean))];
  if (methods.length === 0) throw new Error('methods must not be empty');
  if (methods.includes('*')) {
    if (methods.length > 1) throw new Error('methods "*" cannot be combined with other methods');
    return ['*'];
  }
  for (const m of methods) if (!METHOD.test(m)) throw new Error(`Invalid method "${m}"`);
  return methods.sort();
}

export function normalizePathPrefix(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.length > 200 || /[\s?#\0]/.test(raw) || unsafePath(raw))
    throw new Error(`Invalid path prefix "${String(raw)}": use a plain path such as /v1/messages`);
  return raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw;
}

export function validateFolder(raw: unknown): string {
  if (typeof raw !== 'string' || !FOLDER.test(raw)) throw new Error(`Invalid agent folder "${String(raw)}"`);
  return raw;
}

function normalizeRule(raw: unknown): PermissionRule {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('rule must be an object');
  const r = raw as Record<string, unknown>;
  if (typeof r.host !== 'string') throw new Error('rule host is required');
  if (!LEVELS.includes(r.level as PermissionLevel)) throw new Error(`rule level must be one of ${LEVELS.join(', ')}`);
  if (r.label !== undefined && (typeof r.label !== 'string' || r.label.length > 200))
    throw new Error('rule label must be a short string');
  const pathPrefix = normalizePathPrefix(r.pathPrefix);
  return {
    host: normalizeHost(r.host),
    methods: normalizeMethods(r.methods),
    ...(pathPrefix ? { pathPrefix } : {}),
    level: r.level as PermissionLevel,
    ...(typeof r.label === 'string' && r.label ? { label: r.label } : {}),
  };
}

/** Validates a parsed file. Throws on anything it cannot read exactly. */
export function parsePermissions(value: unknown): PermissionsFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('policy must be an object');
  const v = value as Record<string, unknown>;
  if (v.version !== 1) throw new Error('policy version must be 1');
  const agentsRaw = v.agents ?? {};
  if (!agentsRaw || typeof agentsRaw !== 'object' || Array.isArray(agentsRaw))
    throw new Error('agents must be an object');
  const agents: Record<string, AgentPolicy> = {};
  for (const [folder, raw] of Object.entries(agentsRaw)) {
    validateFolder(folder);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`agent ${folder} must be an object`);
    const a = raw as Record<string, unknown>;
    const unlisted = a.unlisted ?? 'ask';
    if (!UNLISTED_MODES.includes(unlisted as UnlistedMode))
      throw new Error(`agent ${folder}: unlisted must be one of ${UNLISTED_MODES.join(', ')}`);
    if (a.rules !== undefined && !Array.isArray(a.rules)) throw new Error(`agent ${folder}: rules must be a list`);
    agents[folder] = {
      unlisted: unlisted as UnlistedMode,
      rules: ((a.rules as unknown[]) ?? []).map(normalizeRule),
      ...(a.accounts === undefined ? {} : { accounts: a.accounts }),
    };
  }
  const researchRaw = v.research ?? [];
  if (!Array.isArray(researchRaw)) throw new Error('research must be a list');
  const research = researchRaw.map((raw): ResearchGrant => {
    const g = (raw ?? {}) as Record<string, unknown>;
    if (
      typeof g.sessionId !== 'string' ||
      !g.sessionId ||
      typeof g.topic !== 'string' ||
      typeof g.agentFolder !== 'string' ||
      typeof g.grantedAt !== 'string' ||
      typeof g.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(g.expiresAt)) ||
      !Number.isFinite(Date.parse(g.grantedAt))
    )
      throw new Error('research grant is malformed');
    // A hand-edited grant longer than the maximum is clamped, never trusted.
    const maxEnd = Date.parse(g.grantedAt) + RESEARCH_MAX_HOURS * 3_600_000;
    const expiresAt = Date.parse(g.expiresAt) > maxEnd ? new Date(maxEnd).toISOString() : g.expiresAt;
    return { sessionId: g.sessionId, agentFolder: g.agentFolder, topic: g.topic, grantedAt: g.grantedAt, expiresAt };
  });
  return { version: 1, agents, research };
}

export type LoadedPermissions =
  { status: 'missing' } | { status: 'invalid'; error: string } | { status: 'ok'; file: PermissionsFile };

export function loadPermissions(file = permissionsFilePath()): LoadedPermissions {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid', error: err instanceof Error ? err.message : String(err) };
  }
  try {
    return { status: 'ok', file: parsePermissions(JSON.parse(text)) };
  } catch (err) {
    return { status: 'invalid', error: err instanceof Error ? err.message : String(err) };
  }
}

export function savePermissions(data: PermissionsFile, file = permissionsFilePath()): void {
  const checked = parsePermissions(data);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(checked, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/**
 * Read, change and write the file in one synchronous step. A missing file starts
 * empty; an invalid one is never overwritten. Expired research grants are pruned.
 */
export function updatePermissions<T>(
  change: (data: PermissionsFile) => T,
  file = permissionsFilePath(),
  now = new Date(),
): T {
  const loaded = loadPermissions(file);
  if (loaded.status === 'invalid')
    throw new Error(`${file} is invalid (${loaded.error}); fix or remove it by hand, it is not overwritten`);
  const data = loaded.status === 'ok' ? loaded.file : emptyPermissions();
  data.research = data.research.filter((g) => Date.parse(g.expiresAt) > now.getTime());
  const result = change(data);
  savePermissions(data, file);
  return result;
}

function sameRuleIdentity(a: PermissionRule, b: PermissionRule): boolean {
  return (
    a.host === b.host && (a.pathPrefix ?? '') === (b.pathPrefix ?? '') && a.methods.join(',') === b.methods.join(',')
  );
}

/** Adds the rule, replacing one with the same host, path prefix and methods. */
export function upsertRule(data: PermissionsFile, folder: string, raw: unknown): PermissionRule {
  validateFolder(folder);
  const rule = normalizeRule(raw);
  const agent = (data.agents[folder] ??= { unlisted: 'ask', rules: [] });
  agent.rules = agent.rules.filter((existing) => !sameRuleIdentity(existing, rule));
  agent.rules.push(rule);
  return rule;
}

/** Removes every rule for that host and path prefix (no prefix: the host-wide rules). */
export function removeRules(data: PermissionsFile, folder: string, host: string, pathPrefix?: string): number {
  const agent = data.agents[validateFolder(folder)];
  if (!agent) return 0;
  const h = normalizeHost(host);
  const p = normalizePathPrefix(pathPrefix) ?? '';
  const before = agent.rules.length;
  agent.rules = agent.rules.filter((r) => !(r.host === h && (r.pathPrefix ?? '') === p));
  return before - agent.rules.length;
}

export function activeResearch(
  data: PermissionsFile,
  sessionId: string | undefined,
  now = new Date(),
): ResearchGrant | undefined {
  if (!sessionId) return undefined;
  return data.research.find((g) => g.sessionId === sessionId && Date.parse(g.expiresAt) > now.getTime());
}

/**
 * Request host as rules see it: lower-case, without the default HTTPS port and
 * without trailing dots ("evil.com." is evil.com to DNS, so it is to the rules;
 * the front and the bridge refuse the dotted form before it gets here).
 */
export function requestHost(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/:443$/, '')
    .replace(/\.+(?=$|:\d+$)/, '');
}

function hostScore(pattern: string, host: string): number {
  if (pattern === host) return 1_000;
  if (pattern.startsWith('*.') && host.endsWith(pattern.slice(1)) && host !== pattern.slice(2)) return pattern.length;
  return -1;
}

function pathCovers(prefix: string, requestPath: string): boolean {
  if (prefix === '/') return true;
  return requestPath === prefix || requestPath.startsWith(`${prefix}/`);
}

export interface RuleMatch {
  rule?: PermissionRule;
  /** A path-prefixed rule for this host was skipped because the request path is unsafe or unknown. */
  skippedPathRules: boolean;
}

/**
 * Most specific rule wins: exact host over wildcard (longer suffix first), then
 * longer path prefix, then a method list over "*", then never > ask > allow.
 * `requestPath` undefined or unsafe: path-prefixed rules never match.
 */
export function matchRule(
  rules: readonly PermissionRule[],
  destination: { host: string; method?: string; path?: string; pathUnsafe?: boolean },
): RuleMatch {
  const host = requestHost(destination.host);
  // Exact: methods are case-sensitive upstream, so "get" is not GET.
  const method = destination.method ?? '';
  const pathOk =
    typeof destination.path === 'string' &&
    destination.path.startsWith('/') &&
    !destination.pathUnsafe &&
    !unsafePath(destination.path);
  let best: { rule: PermissionRule; key: number[] } | undefined;
  let skippedPathRules = false;
  for (const rule of rules) {
    const hs = hostScore(rule.host, host);
    if (hs < 0) continue;
    if (!(rule.methods[0] === '*' || rule.methods.includes(method))) continue;
    if (rule.pathPrefix) {
      if (!pathOk) {
        skippedPathRules = true;
        continue;
      }
      if (!pathCovers(rule.pathPrefix, destination.path!)) continue;
    }
    const key = [hs, rule.pathPrefix?.length ?? 0, rule.methods[0] === '*' ? 0 : 1, SEVERITY[rule.level]];
    if (!best || compareKeys(key, best.key) > 0) best = { rule, key };
  }
  return { rule: best?.rule, skippedPathRules };
}

function compareKeys(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** The rule "Always allow for this agent" adds: that host, reads as GET+HEAD, anything else as its own method. */
export function alwaysAllowRule(host: string, method: string): PermissionRule {
  const m = method.toUpperCase();
  return {
    host: normalizeHost(requestHost(host)),
    methods: m === 'GET' || m === 'HEAD' ? ['GET', 'HEAD'] : normalizeMethods([m]),
    level: 'allow',
    label: `Always allow (approval card, ${new Date().toISOString().slice(0, 10)})`,
  };
}
