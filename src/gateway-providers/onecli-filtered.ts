/**
 * Fork (FORK-README "Egress filter in front of OneCLI"): OneCLI stays the
 * credential gateway, and NanoClaw's egress front sits before it.
 *
 *   agent → front (TLS interception, per-agent site list via this host)
 *         → OneCLI gateway as the upstream proxy → internet
 *
 * This provider wraps the installed `onecli` provider instead of changing it:
 * OneCLI still registers the agent, grants its model credential, stages its
 * login stand-ins, reports its own health and sends its own approval cards.
 * What changes for a session:
 *   - its proxy variables name the front, with a front-issued identity
 *     (`iw1` HMAC of the runtime identity) instead of the OneCLI agent token;
 *   - it trusts the front's CA instead of OneCLI's;
 *   - the OneCLI token never enters the container. It is kept here, in memory,
 *     against the session's runtime identity, and the bridge hands it to the
 *     front with each approved request (see `iron-proxy-approval.ts`). The
 *     entry is dropped when the session's lease ends.
 *   - beside it sits the token of the agent's browser identity, a companion
 *     OneCLI agent with no credentials (`onecli-browser-identity.ts`). The
 *     front sends a browser's requests upstream with that one, so OneCLI never
 *     injects a stored secret into a web page's requests.
 *
 * The bridge runs egress-only: it decides network access (per-agent site list,
 * cards for unlisted sites, research mode) and nothing about credentials.
 *
 * Agents must not be able to reach OneCLI: 1.45 serves a request with no token
 * as a raw, uninspected tunnel. So this provider refuses to start a session
 * unless egress lockdown is on, which puts agents on an internal network that
 * holds the front and not OneCLI.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DATA_DIR, EGRESS_LOCKDOWN, EGRESS_NETWORK } from '../config.js';
import { CONTAINER_RUNTIME_BIN } from '../container-runtime.js';
import { LABELS } from '../drivers/types.js';
import { readEnvFile } from '../env.js';
import { getInstallSlug } from '../install-slug.js';
import { log } from '../log.js';
import { providerModelAllowedHosts } from '../provider-contracts/index.js';

import {
  getGatewayProviderRegistration,
  registerGatewayProvider,
  type GatewayContribution,
  type GatewayProviderDefinition,
  type GatewaySessionInput,
  type GatewaySessionLease,
} from './gateway-provider-registry.js';
import { IronProxyApprovalBridge, type IronApprovalIdentity } from './iron-proxy-approval.js';
import { signedWorkloadToken } from './iron-proxy.js';
import { ONECLI_APP_HOSTS, ONECLI_APP_HOST_SUFFIXES, ONECLI_APP_IDS } from './onecli-filtered-app-hosts.js';
import {
  browserAgentIdentifier,
  emptinessProblem,
  ensureBrowserIdentity,
  onecliBrowserIdentityClient,
  proxyAuthorizationFromUrl,
} from './onecli-browser-identity.js';
import { combinedCaBundle, stageOnecliFile } from './onecli-files.js';

export const ONECLI_FILTERED_KIND = 'onecli-filtered';
/** The front's name on the agents' network. Its own alias: `host.docker.internal` there belongs to the test-env forwarder. */
export const FRONT_HOST = 'nanoclaw-egress-front';
const FRONT_DIR = '/etc/nanoclaw-front';
const APPROVAL_DIR = '/run/nanoclaw-gateway';

const SETTINGS = [
  'NANOCLAW_ONECLI_FILTER_CONTAINER',
  'NANOCLAW_ONECLI_FILTER_PORT',
  'NANOCLAW_ONECLI_FILTER_UPSTREAM',
  'NANOCLAW_ONECLI_FILTER_APPROVAL_TIMEOUT_MS',
  'NANOCLAW_ONECLI_FILTER_MAX_PENDING',
  'ONECLI_URL',
  'ONECLI_API_KEY',
  'ONECLI_GATEWAY_CONTAINER',
] as const;

export interface OnecliFilterSettings {
  /** Host directory holding the front's CA, identity key, configuration and approval socket. */
  root: string;
  caCert: string;
  caKey: string;
  identityKey: string;
  /** OneCLI's CA as the front trusts it; written by the fork setup script. */
  upstreamCa: string;
  frontConfig: string;
  /** Names exempt from the front's private-address refusal (the LAN relay's). */
  localHostsFile: string;
  approvalDir: string;
  approvalSocket: string;
  containerName: string;
  port: number;
  /** The OneCLI gateway as the front reaches it: http://host:port, no credentials. */
  upstreamProxy: string;
  approvalTimeoutMs: number;
  maxPending: number;
  /** OneCLI's gateway container (`ONECLI_GATEWAY_CONTAINER`, default `onecli`): never on the agents' network. */
  onecliContainer: string;
  installSlug: string;
}

export function readOnecliFilterSettings(
  env: NodeJS.ProcessEnv = process.env,
  projectRoot = process.cwd(),
  file: Record<string, string> = readEnvFile([...SETTINGS]),
): OnecliFilterSettings {
  const value = (key: (typeof SETTINGS)[number]): string => env[key]?.trim() || file[key]?.trim() || '';
  const slug = getInstallSlug(projectRoot);
  const root = path.join(projectRoot, 'data', 'session-materials', 'onecli-filter');
  const port = Number(value('NANOCLAW_ONECLI_FILTER_PORT') || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Egress front port must be 1–65535');
  const upstreamProxy = value('NANOCLAW_ONECLI_FILTER_UPSTREAM') || 'http://onecli:10255';
  const upstream = new URL(upstreamProxy);
  if (upstream.protocol !== 'http:' || !upstream.port || upstream.username || upstream.password)
    throw new Error('NANOCLAW_ONECLI_FILTER_UPSTREAM must be http://host:port without credentials');
  return {
    root,
    caCert: path.join(root, 'ca.crt'),
    caKey: path.join(root, 'ca.key'),
    identityKey: path.join(root, 'workload-identity.key'),
    upstreamCa: path.join(root, 'upstream-ca.pem'),
    frontConfig: path.join(root, 'front.json'),
    localHostsFile: path.join(root, 'local-hosts.json'),
    approvalDir: path.join(root, 'approval'),
    // Unix socket paths are short; the install path may not be.
    approvalSocket: path.join(os.tmpdir(), `nanoclaw-egress-front-socket-${slug}`, 'approval.sock'),
    containerName: value('NANOCLAW_ONECLI_FILTER_CONTAINER') || `nanoclaw-egress-front-${slug}`,
    port,
    upstreamProxy: `http://${upstream.host}`,
    approvalTimeoutMs: Number(value('NANOCLAW_ONECLI_FILTER_APPROVAL_TIMEOUT_MS')) || 120_000,
    maxPending: Number(value('NANOCLAW_ONECLI_FILTER_MAX_PENDING')) || 32,
    onecliContainer: value('ONECLI_GATEWAY_CONTAINER') || 'onecli',
    installSlug: slug,
  };
}

const LOCAL_HOST =
  /^((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?::([0-9]{1,5}))?$/;

/**
 * Reads `local-hosts.json`: a JSON array of exact names, each `host` or
 * `host:port`. A wildcard, IP literal, URL or bad port is refused, and so is the
 * whole file: a wildcard would exempt a zone from the private-address check.
 * The front checks the same rules again when it starts.
 */
export function readLocalHostsFile(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    value = undefined;
  }
  if (!Array.isArray(value)) throw new Error(`Egress front local-hosts file must be a JSON array of names: ${file}`);
  const hosts = new Set<string>();
  for (const entry of value) {
    const host = typeof entry === 'string' ? entry.trim().toLowerCase() : '';
    const match = LOCAL_HOST.exec(host);
    const port = match?.[2] === undefined ? 443 : Number(match[2]);
    if (!match || /^[\d.]+$/.test(match[1]) || port < 1 || port > 65535)
      throw new Error(
        `Egress front local-hosts entry ${JSON.stringify(entry)} in ${file} is not an exact name (host or host:port; no wildcard)`,
      );
    hosts.add(host);
  }
  return [...hosts].sort();
}

/**
 * The front's configuration. Neither list decides anything about access: every
 * host is still put to this host. `allowed_hosts` (model hosts) are the names
 * the front never resolves; `local_hosts` (the LAN relay's names, which resolve
 * to Docker addresses on purpose) are exempt from the private-address check, on
 * 443 unless an entry names its port.
 */
export function onecliFrontConfig(settings: OnecliFilterSettings) {
  return {
    listen: `:${settings.port}`,
    ca_cert: `${FRONT_DIR}/ca.crt`,
    ca_key: `${FRONT_DIR}/ca.key`,
    identity_key: `${FRONT_DIR}/workload-identity.key`,
    allowed_hosts: [...new Set(providerModelAllowedHosts())].sort(),
    local_hosts: readLocalHostsFile(settings.localHostsFile),
    approval_target: `unix://${APPROVAL_DIR}/approval.sock`,
    timeout_ms: settings.approvalTimeoutMs,
    upstream: { proxy: settings.upstreamProxy, ca_cert: `${FRONT_DIR}/upstream-ca.pem` },
  };
}

const PROXY_VARIABLE = /^(?:https?|all)_proxy$/i;
export const LOCAL_NO_PROXY = 'localhost,127.0.0.1,::1';

/**
 * Reads the upstream credential out of a OneCLI contribution and returns the
 * contribution an agent behind the front gets instead. Pure apart from staging
 * the front's CA files. Throws rather than let the OneCLI token, or OneCLI's
 * address, reach the container.
 */
export function filteredContribution(
  base: GatewayContribution,
  input: Pick<GatewaySessionInput, 'runtimeIdentity' | 'key'>,
  material: { frontCa: string; upstreamCa: string; identityKey: Buffer; frontHost: string; port: number },
  dataDir = DATA_DIR,
): { contribution: Omit<GatewayContribution, 'networkAccess'>; upstreamProxyAuthorization: string } {
  const env = { ...(base.env ?? {}) };
  const upstream = env.HTTPS_PROXY ?? env.https_proxy;
  if (!upstream) throw new Error('OneCLI gave this session no HTTPS proxy; refusing to run it unfiltered');
  // What any HTTP client would send for that proxy URL; the token's own format is not looked at.
  const { header: upstreamProxyAuthorization, username, password } = proxyAuthorizationFromUrl(upstream);
  const parsed = new URL(upstream);

  const token = signedWorkloadToken(input.runtimeIdentity, material.identityKey);
  const front = `http://workload:${encodeURIComponent(token)}@${material.frontHost}:${material.port}`;
  for (const [key, entry] of Object.entries(env)) {
    if (!PROXY_VARIABLE.test(key)) continue;
    // No parse error is passed on: its text would carry the value, token included.
    if (!URL.canParse(entry)) throw new Error(`OneCLI set ${key} to something that is not a proxy URL`);
    if (new URL(entry).host !== parsed.host) throw new Error(`OneCLI set ${key} to a second proxy; refusing to guess`);
    env[key] = front;
  }
  env.HTTPS_PROXY = front;
  env.https_proxy = front;
  // Loopback never goes to the front (as under Iron): local dev servers and
  // test runners in the container talk to themselves directly.
  env.NO_PROXY = LOCAL_NO_PROXY;
  env.no_proxy = LOCAL_NO_PROXY;

  // Nothing left in the container may still carry the credential or OneCLI's address.
  // (A long user name counts too: a later OneCLI may carry the token there.)
  const secrets = [parsed.password, password, ...(username.length >= 16 ? [parsed.username, username] : [])].filter(
    (secret) => secret.length >= 8,
  );
  const leaks = (text: string) => secrets.some((secret) => text.includes(secret));
  for (const [key, entry] of Object.entries(env)) {
    if (leaks(entry)) throw new Error(`OneCLI credential would reach the container in ${key}`);
  }

  const trim = (pem: string) => pem.replace(/\r\n/g, '\n').trim();
  const upstreamCa = trim(material.upstreamCa);
  const combinedUpstream = combinedCaBundle(material.upstreamCa);
  let swapped = 0;
  const mounts = (base.mounts ?? []).map((mount) => {
    const content = fs.readFileSync(mount.hostPath, 'utf8');
    if (leaks(content)) throw new Error(`OneCLI credential would reach the container in ${mount.containerPath}`);
    if (trim(content) === upstreamCa) {
      swapped++;
      return { ...mount, hostPath: stageOnecliFile(dataDir, 'ca', material.frontCa) };
    }
    if (combinedUpstream !== undefined && trim(content) === trim(combinedUpstream)) {
      return { ...mount, hostPath: stageOnecliFile(dataDir, 'combined', combinedCaBundle(material.frontCa)!) };
    }
    if (content.includes(upstreamCa)) throw new Error(`Unrecognized OneCLI trust file at ${mount.containerPath}`);
    return mount;
  });
  // The front trusts exactly the CA setup recorded. If OneCLI now hands out
  // another one, the front could not verify OneCLI, and the agent would be told
  // to trust a CA it never meets: stop here with the fix.
  if (swapped === 0) {
    throw new Error(
      "OneCLI's CA is not the one the egress front trusts; run `pnpm exec tsx scripts/fork-onecli-filter-setup.ts` to refresh it",
    );
  }
  return {
    contribution: { ...base, env, mounts } as Omit<GatewayContribution, 'networkAccess'>,
    upstreamProxyAuthorization,
  };
}

/** The test-env forwarder (FORK-README "Test-env forwarder for egress lockdown"). */
export const TESTENV_FORWARDER = 'nanoclaw-testenv-forwarder';

export interface EgressMember {
  name: string;
  /** `nanoclaw-install` and `nanoclaw-role` labels, '' when absent. */
  install: string;
  role: string;
}

/**
 * H1: what may sit on the agents' network is the front, the test-env forwarder
 * and this install's agent containers. Anything else could be a way around the
 * front; OneCLI's gateway there would be a raw, uninspected tunnel for any
 * agent (1.45 serves a tokenless request that way). Returns why the network is
 * unsafe, or '' when it is fine. Nothing is disconnected: that is a human's call.
 */
export function egressMembershipProblem(
  members: EgressMember[],
  expected: { network: string; front: string; installSlug: string; onecliContainer: string; upstreamHost: string },
): string {
  const onecli = members.filter((m) => m.name === expected.onecliContainer || m.name === expected.upstreamHost);
  if (onecli.length > 0)
    return `OneCLI's gateway container ${onecli.map((m) => `"${m.name}"`).join(', ')} is attached to the agents' network ${expected.network}: agents could reach it without the front. Disconnect it (docker network disconnect ${expected.network} ${onecli[0].name}); egress-filtered sessions are refused until then`;
  const foreign = members.filter(
    (m) =>
      m.name !== expected.front &&
      m.name !== TESTENV_FORWARDER &&
      !(m.install === expected.installSlug && m.role === 'agent'),
  );
  if (foreign.length > 0)
    return `Unexpected container(s) on the agents' network ${expected.network}: ${foreign.map((m) => m.name).join(', ')}. Only the egress front, ${TESTENV_FORWARDER} and this install's agent containers may be there; egress-filtered sessions are refused until they are disconnected`;
  return '';
}

function docker(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(CONTAINER_RUNTIME_BIN, args, { encoding: 'utf8', timeout: 10_000 }, (err, stdout, stderr) =>
      err ? reject(Object.assign(new Error(String(stderr || err.message)), { stderr })) : resolve(stdout),
    );
  });
}

/** Members of a Docker network with their install and role labels; [] when the network does not exist yet. */
export async function listEgressMembers(network: string): Promise<EgressMember[]> {
  let raw: string;
  try {
    raw = await docker(['network', 'inspect', network, '--format', '{{json .Containers}}']);
  } catch (err) {
    if (/no such network|not found/i.test((err as Error).message)) return [];
    throw new Error(`Could not inspect the agents' network ${network}`);
  }
  const ids = Object.keys((JSON.parse(raw.trim() || 'null') as Record<string, unknown> | null) ?? {});
  if (ids.length === 0) return [];
  const out = await docker([
    'inspect',
    '--format',
    `{{.Name}}\t{{index .Config.Labels "${LABELS.install}"}}\t{{index .Config.Labels "${LABELS.role}"}}`,
    ...ids,
  ]);
  return out
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const [name = '', install = '', role = ''] = line.split('\t');
      const clean = (v: string) => (v === '<no value>' ? '' : v.trim());
      return { name: name.trim().replace(/^\//, ''), install: clean(install), role: clean(role) };
    });
}

interface LiveLease extends IronApprovalIdentity {
  upstreamProxyAuthorization: string;
  /** The browser identity's credential; absent when it could not be verified empty. */
  upstreamBrowserProxyAuthorization?: string;
  unavailable?: string;
  notify?: (reason: string) => void;
}

/** Asynchronous on purpose, and `execFile` is dereferenced here: see `iron-proxy.ts`. */
function containerRunning(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      CONTAINER_RUNTIME_BIN,
      ['inspect', '-f', '{{.State.Running}}', name],
      { encoding: 'utf8', timeout: 5_000 },
      (err, stdout) => resolve(!err && stdout.trim() === 'true'),
    );
  });
}

/** A pattern shape `hostMatches` knows: host-name characters and at most one `*`. */
const KNOWN_PATTERN = /^[a-z0-9._-]*\*?[a-z0-9._-]*$/i;

/**
 * OneCLI 1.45's `connect.rs::host_matches`, exactly: split on the first `*`
 * anywhere; the host must start with the prefix and end with the suffix
 * (case-insensitive); the `*` may stand for nothing, but prefix and suffix may
 * not overlap. No `*` means an exact, case-insensitive match. Any other
 * pattern shape (a second `*`, spaces, a port, a scheme, empty) is read as `*`:
 * this answer guards research mode, so an unknown shape counts as everywhere.
 */
export function hostMatches(host: string, pattern: string): boolean {
  if (!pattern || !KNOWN_PATTERN.test(pattern)) return true;
  const star = pattern.indexOf('*');
  if (star < 0) return host.toLowerCase() === pattern.toLowerCase();
  const prefix = pattern.slice(0, star).toLowerCase();
  const suffix = pattern.slice(star + 1).toLowerCase();
  const lower = host.toLowerCase();
  return lower.length >= prefix.length + suffix.length && lower.startsWith(prefix) && lower.endsWith(suffix);
}

/**
 * OneCLI 1.45's `secret_inject.rs::secret_host_patterns`: the patterns a secret
 * of this type injects on. `openai` adds its other hosts; `anthropic` and
 * `generic` are their stored pattern. A type 1.45 does not have (or none) is `*`.
 */
export function secretHostPatterns(type: unknown, hostPattern: unknown): string[] {
  const stored = typeof hostPattern === 'string' ? hostPattern : '';
  if (type === 'generic' || type === 'anthropic') return [stored];
  if (type === 'openai')
    return [...new Set([stored, 'api.openai.com', 'chatgpt.com', '*.chatgpt.com', '*.openai.com'])];
  return ['*'];
}

/**
 * Could OneCLI attach a stored credential to a request for this host? Used by
 * research mode, which must keep credentialed hosts closed. Over-reports on
 * purpose: every host an app of the pinned OneCLI can inject on counts, whether
 * or not that app is connected, and so does every stored secret's host pattern.
 * An app this list does not know (a newer OneCLI), or a connected password
 * vault, makes every host count.
 * Throws when OneCLI cannot be asked; callers treat that as "credential".
 */
export function onecliCredentialScope(
  fetchJson: (path: string) => Promise<unknown>,
  now: () => number = Date.now,
): NonNullable<GatewayProviderDefinition['approvals']['credentialScope']> {
  let cached: { at: number; patterns: string[]; unknownApp: boolean } | undefined;
  const load = async () => {
    if (cached && now() - cached.at < 30_000) return cached;
    const [secrets, apps, vaults] = await Promise.all([
      fetchJson('/v1/secrets'),
      fetchJson('/v1/apps'),
      fetchJson('/v1/vaults'),
    ]);
    const rows = (value: unknown): Array<Record<string, unknown>> => {
      const list = Array.isArray(value) ? value : (value as { data?: unknown } | null)?.data;
      if (!Array.isArray(list)) throw new Error('OneCLI did not return a list');
      return list as Array<Record<string, unknown>>;
    };
    const patterns: string[] = [];
    // Exactly the patterns OneCLI injects on; an empty or odd pattern reads as `*`.
    for (const secret of rows(secrets)) patterns.push(...secretHostPatterns(secret.type, secret.hostPattern));
    // A connected password vault is asked for any host OneCLI has no secret for.
    if (rows(vaults).length > 0) patterns.push('*');
    // /v1/apps is OneCLI's whole catalog; only apps with a connection can inject.
    const connected = rows(apps).filter((app) => {
      const list = app.connections;
      return app.connection != null || !Array.isArray(list) || list.length > 0;
    });
    const unknownApp = connected.some((app) => typeof app.id !== 'string' || !ONECLI_APP_IDS.includes(app.id));
    cached = { at: now(), patterns, unknownApp };
    return cached;
  };
  return async ({ host: raw }) => {
    const host = raw.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.+$/, '');
    if (ONECLI_APP_HOSTS.includes(host) || ONECLI_APP_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix)))
      return 'credential';
    const { patterns, unknownApp } = await load();
    return unknownApp || patterns.some((pattern) => hostMatches(host, pattern)) ? 'credential' : 'none';
  };
}

export interface OnecliFilteredDeps {
  settings?: OnecliFilterSettings;
  /** The wrapped provider; by default the registered `onecli`. */
  base?: () => GatewayProviderDefinition;
  lockdown?: () => boolean;
  frontRunning?: (containerName: string) => Promise<boolean>;
  bridge?: (
    settings: OnecliFilterSettings,
    resolve: (runtimeIdentity: string) => IronApprovalIdentity | undefined,
  ) => Pick<IronProxyApprovalBridge, 'ready' | 'subscribe' | 'cancelIdentity' | 'running'>;
  dataDir?: string;
  /** The agents' network (`NANOCLAW_EGRESS_NETWORK`). */
  egressNetwork?: string;
  egressMembers?: (network: string) => Promise<EgressMember[]>;
  /**
   * The agent's browser identity (FORK-README "Browser identity"): its
   * Proxy-Authorization value, or a throw when it cannot be had or is not
   * provably empty. By default the companion OneCLI agent.
   */
  browserIdentity?: (agent: { identifier: string; name: string }) => Promise<string>;
  /**
   * Re-checks a live browser identity (review M1): '' while the companion is
   * still provably empty, else why not (a throw counts as not empty). By
   * default `emptinessProblem` on the companion OneCLI agent.
   */
  browserRecheck?: (agent: { identifier: string }) => Promise<string>;
  /** How often live browser identities are re-checked; default 60 s. */
  browserRecheckMs?: number;
}

/**
 * L3: the approval socket is bound through a short link under the temp
 * directory. The link must be ours and point at the material directory, every
 * time the bridge starts: a link someone else placed would move the socket.
 */
export function verifySocketAlias(configured: Pick<OnecliFilterSettings, 'approvalDir' | 'approvalSocket'>): void {
  fs.mkdirSync(configured.approvalDir, { recursive: true, mode: 0o700 });
  const alias = path.dirname(configured.approvalSocket);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(alias);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    fs.symlinkSync(configured.approvalDir, alias, 'dir');
    stat = fs.lstatSync(alias);
  }
  if (
    !stat.isSymbolicLink() ||
    (process.getuid !== undefined && stat.uid !== process.getuid()) ||
    fs.realpathSync(alias) !== fs.realpathSync(configured.approvalDir)
  )
    throw new Error(`Egress front approval socket link ${alias} is not this install's link to its material directory`);
}

export function defineOnecliFilteredProvider(deps: OnecliFilteredDeps = {}): GatewayProviderDefinition {
  let settings = deps.settings;
  const leases = new Map<string, LiveLease>();
  let monitor: NodeJS.Timeout | null = null;
  let probing = false;
  let bridge: ReturnType<NonNullable<OnecliFilteredDeps['bridge']>> | null = null;

  const current = (): OnecliFilterSettings => (settings ??= readOnecliFilterSettings());
  const installed = (): GatewayProviderDefinition | undefined =>
    deps.base ? deps.base() : getGatewayProviderRegistration('onecli');
  const base = (): GatewayProviderDefinition => {
    const found = installed();
    if (!found) throw new Error('onecli-filtered needs the OneCLI gateway provider installed (/add-onecli)');
    return found;
  };
  const lockdown = deps.lockdown ?? (() => EGRESS_LOCKDOWN);
  const frontRunning = deps.frontRunning ?? containerRunning;
  const egressNetwork = deps.egressNetwork ?? EGRESS_NETWORK;
  const egressMembers = deps.egressMembers ?? listEgressMembers;
  let browserClient: ReturnType<typeof onecliBrowserIdentityClient> | undefined;
  const browserIdentity =
    deps.browserIdentity ??
    ((agent: { identifier: string; name: string }) =>
      ensureBrowserIdentity((browserClient ??= onecliBrowserIdentityClient()), agent));
  const browserRecheck =
    deps.browserRecheck ??
    ((agent: { identifier: string }) => {
      const client = (browserClient ??= onecliBrowserIdentityClient());
      return emptinessProblem((apiPath) => client.fetchJson(apiPath), browserAgentIdentifier(agent.identifier));
    });
  let browserMonitor: NodeJS.Timeout | null = null;
  let rechecking = false;
  /**
   * Review M1: a credential attached to a companion after its session started
   * must not reach that session's browsers. Once per interval, every agent
   * group with a live browser identity is checked again (one OneCLI check per
   * group, not per session); any problem, or a failed check, drops the browser
   * identity from that group's leases, so its browser requests get 403.
   */
  const recheckBrowsers = async (): Promise<void> => {
    if (rechecking) return;
    rechecking = true;
    try {
      const groups = new Set(
        [...leases.values()].filter((l) => l.upstreamBrowserProxyAuthorization).map((l) => l.agentGroupId),
      );
      for (const agentGroupId of groups) {
        let problem: string;
        try {
          problem = await browserRecheck({ identifier: agentGroupId });
        } catch (error) {
          problem = `could not re-check it (${error instanceof Error ? error.message : 'unknown'})`;
        }
        if (!problem) continue;
        log.error('Egress filter: dropping the browser identity; browser requests will be refused', {
          agentGroupId,
          reason: problem,
        });
        for (const lease of leases.values())
          if (lease.agentGroupId === agentGroupId) delete lease.upstreamBrowserProxyAuthorization;
      }
    } finally {
      rechecking = false;
    }
  };
  /** '' when the agents' network holds only what it may; a failed inspection is a problem too. */
  const membershipProblem = async (configured: OnecliFilterSettings): Promise<string> => {
    let members: EgressMember[];
    try {
      members = await egressMembers(egressNetwork);
    } catch {
      return `Could not list the containers on the agents' network ${egressNetwork}; egress-filtered sessions are refused until it can be checked`;
    }
    return egressMembershipProblem(members, {
      network: egressNetwork,
      front: configured.containerName,
      installSlug: configured.installSlug,
      onecliContainer: configured.onecliContainer,
      upstreamHost: new URL(configured.upstreamProxy).hostname,
    });
  };

  const currentBridge = () => {
    if (bridge) return bridge;
    const configured = current();
    const resolve = (runtimeIdentity: string) => leases.get(runtimeIdentity);
    if (deps.bridge) return (bridge = deps.bridge(configured, resolve));
    // The socket lives in the material directory (the front mounts it); the
    // short path under the temp directory is a link to it, checked again
    // before every bridge start (subscribe).
    verifySocketAlias(configured);
    return (bridge = new IronProxyApprovalBridge(
      {
        socketPath: configured.approvalSocket,
        timeoutMs: configured.approvalTimeoutMs,
        maxPending: configured.maxPending,
        egressOnly: true,
      },
      resolve,
    ));
  };

  const material = (configured: OnecliFilterSettings) => {
    for (const file of [configured.caCert, configured.caKey, configured.identityKey, configured.upstreamCa]) {
      if (!fs.existsSync(file)) throw new Error(`Egress front prerequisite is missing: ${file}`);
    }
    return {
      frontCa: fs.readFileSync(configured.caCert, 'utf8'),
      upstreamCa: fs.readFileSync(configured.upstreamCa, 'utf8'),
      identityKey: fs.readFileSync(configured.identityKey),
      frontHost: FRONT_HOST,
      port: configured.port,
    };
  };

  const stopMonitor = () => {
    if (monitor) clearInterval(monitor);
    monitor = null;
  };
  const probe = async (): Promise<void> => {
    if (probing || !monitor) return;
    probing = true;
    try {
      const reason = !currentBridge().running
        ? 'Egress front approval bridge unavailable'
        : !(await frontRunning(current().containerName))
          ? 'Egress front container unavailable'
          : await membershipProblem(current());
      if (!reason || !monitor) return;
      log.error('Egress filter: stopping egress-filtered sessions', { reason });
      stopMonitor();
      for (const lease of leases.values()) {
        lease.unavailable = reason;
        lease.notify?.(reason);
      }
    } catch (err) {
      log.error('Egress front availability probe failed', { err });
    } finally {
      probing = false;
    }
  };

  const ensure = async (input: GatewaySessionInput, signal: AbortSignal): Promise<GatewaySessionLease> => {
    if (!lockdown()) {
      throw new Error(
        'onecli-filtered requires NANOCLAW_EGRESS_LOCKDOWN=true: without the internal network an agent could reach OneCLI and the internet directly',
      );
    }
    const configured = current();
    await currentBridge().ready();
    const files = material(configured);
    if (!(await frontRunning(configured.containerName)))
      throw new Error(`Egress front container is unavailable: ${configured.containerName}`);
    const problem = await membershipProblem(configured);
    if (problem) {
      log.error("Egress filter refused a session: the agents' network is not safe", { problem });
      throw new Error(problem);
    }

    const inner = await base().sessions.ensure(input, signal);
    let filtered: ReturnType<typeof filteredContribution>;
    try {
      filtered = filteredContribution(inner.contribution, input, files, deps.dataDir);
    } catch (error) {
      await inner.release?.({ kind: 'session-ended', reason: 'egress-filter-refused' });
      throw error;
    }

    // Fail closed for browsers alone: without a verified-empty browser
    // identity the session runs, and the front refuses its browser requests
    // rather than send them as the agent.
    let upstreamBrowserProxyAuthorization: string | undefined;
    try {
      upstreamBrowserProxyAuthorization = await browserIdentity({
        identifier: input.key.agentGroupId,
        name: input.groupName,
      });
      if (upstreamBrowserProxyAuthorization === filtered.upstreamProxyAuthorization)
        throw new Error("the browser identity is the agent's own OneCLI identity");
    } catch (error) {
      upstreamBrowserProxyAuthorization = undefined;
      log.error('Egress filter: no browser identity for this session; its browser requests will be refused', {
        agentGroupId: input.key.agentGroupId,
        sessionId: input.key.sessionId,
        reason: error instanceof Error ? error.message : 'unknown',
      });
    }
    const lease: LiveLease = {
      runtimeIdentity: input.runtimeIdentity,
      sessionId: input.key.sessionId,
      agentGroupId: input.key.agentGroupId,
      groupName: input.groupName,
      upstreamProxyAuthorization: filtered.upstreamProxyAuthorization,
      ...(upstreamBrowserProxyAuthorization ? { upstreamBrowserProxyAuthorization } : {}),
    };
    leases.set(input.runtimeIdentity, lease);
    if (!monitor) {
      monitor = setInterval(() => void probe(), 2_000);
      monitor.unref();
    }
    if (!browserMonitor) {
      browserMonitor = setInterval(() => void recheckBrowsers(), deps.browserRecheckMs ?? 60_000);
      browserMonitor.unref();
    }
    // Revocation: the mapping goes with the lease, and so does any open card.
    const close = () => {
      if (leases.get(input.runtimeIdentity) !== lease) return;
      leases.delete(input.runtimeIdentity);
      currentBridge().cancelIdentity(input.runtimeIdentity);
      if (leases.size === 0) {
        stopMonitor();
        if (browserMonitor) clearInterval(browserMonitor);
        browserMonitor = null;
      }
    };
    if (signal.aborted) close();
    else signal.addEventListener('abort', close, { once: true });
    log.info('Egress filter applied', { agentGroupId: input.key.agentGroupId, sessionId: input.key.sessionId });
    return {
      contribution: {
        ...filtered.contribution,
        networkAccess: { endpoint: FRONT_HOST, target: { kind: 'runtime', identity: configured.containerName } },
      },
      async release(event) {
        close();
        await inner.release?.(event);
      },
      onUnavailable(report) {
        lease.notify = report;
        if (lease.unavailable) report(lease.unavailable);
        inner.onUnavailable?.(report);
      },
    };
  };

  const scope = onecliCredentialScope(async (apiPath) => {
    const file = readEnvFile(['ONECLI_URL', 'ONECLI_API_KEY']);
    const url = (process.env.ONECLI_URL || file.ONECLI_URL || 'https://api.onecli.sh').replace(/\/+$/, '');
    const apiKey = process.env.ONECLI_API_KEY || file.ONECLI_API_KEY;
    const response = await fetch(`${url}${apiPath}`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) throw new Error(`OneCLI ${apiPath} returned ${response.status}`);
    return response.json();
  });

  return {
    kind: ONECLI_FILTERED_KIND,
    // Getters: registrations are enumerated at startup whichever gateway is
    // selected, so these must not throw when OneCLI is not installed.
    get connections() {
      return installed()?.connections;
    },
    get agentSkills() {
      return [...(installed()?.agentSkills ?? []), 'onecli-filter-gateway'];
    },
    sessions: {
      ensure,
      reapOrphans: () => base().sessions.reapOrphans?.(),
    },
    approvals: {
      get legacyActions() {
        return installed()?.approvals.legacyActions;
      },
      /**
       * Two sources into the one core flow: OneCLI's own credential holds
       * (unchanged, `policy`) and the front's network holds (`default`). Either
       * ending ends both, so the coordinator fails closed and resubscribes.
       */
      async subscribe(decide, signal, resolved, approvalScope) {
        if (signal.aborted) return;
        const linked = new AbortController();
        const stop = () => linked.abort();
        signal.addEventListener('abort', stop, { once: true });
        // L3: the socket link is checked again on every bridge start.
        if (!deps.bridge) verifySocketAlias(current());
        const runs = [
          base().approvals.subscribe(decide, linked.signal, resolved, approvalScope),
          currentBridge().subscribe(decide, linked.signal),
        ];
        try {
          await Promise.race(runs);
        } finally {
          signal.removeEventListener('abort', stop);
          linked.abort();
          await Promise.allSettled(runs);
        }
      },
      credentialScope: scope,
    },
  };
}

registerGatewayProvider(defineOnecliFilteredProvider());
