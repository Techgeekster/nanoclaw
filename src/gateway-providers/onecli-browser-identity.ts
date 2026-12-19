/**
 * Fork (FORK-README "Browser identity"): each agent group's OneCLI agent gets a
 * companion OneCLI agent with no credentials at all, `<identifier>-browser`.
 * The egress front sends a browser's requests upstream as that companion, so
 * OneCLI injects nothing into them.
 *
 * Why: OneCLI rewrites a request's credential header with the agent's stored
 * secret. A web app's own page sends its public keys (PawSavvy's Supabase anon
 * `apikey`); OneCLI replaced it with the secret key, and Supabase refused the
 * page ("Forbidden use of secret API key in browser"). Before the filter a
 * browser reached OneCLI with no token, so nothing was injected.
 *
 * The companion is created through the same SDK call the `onecli` provider
 * uses for the main agent (`ensureAgent`), and its proxy credential is read
 * from the same `container-config` answer. Before the credential is used, the
 * companion is checked to be empty (`emptinessProblem`); anything that is not
 * provably empty refuses the browser identity, and the front then refuses
 * browser requests for that session instead of falling back to the main one.
 */
import { createHash } from 'node:crypto';

import { OneCLI } from '@onecli-sh/sdk';

import { readEnvFile } from '../env.js';

/** OneCLI 1.45 agent identifiers: `^[a-z0-9][a-z0-9-]{0,49}$`. */
const IDENTIFIER_MAX = 50;
const SUFFIX = '-browser';

/** The companion's identifier: `<identifier>-browser`, shortened with a hash when that is too long. */
export function browserAgentIdentifier(identifier: string): string {
  const plain = `${identifier}${SUFFIX}`;
  if (plain.length <= IDENTIFIER_MAX) return plain;
  const hash = createHash('sha256').update(identifier).digest('hex').slice(0, 8);
  const head = identifier.slice(0, IDENTIFIER_MAX - SUFFIX.length - hash.length - 1).replace(/-+$/, '');
  return `${head}-${hash}${SUFFIX}`;
}

export function browserAgentName(name: string): string {
  return `${name.slice(0, 240)} (browser)`;
}

/**
 * The Proxy-Authorization value any HTTP client would send for a OneCLI proxy
 * URL. The token's own format is not looked at, so a later OneCLI with another
 * format needs no change. Error messages never carry the value.
 */
export function proxyAuthorizationFromUrl(proxyUrl: string): { header: string; password: string; username: string } {
  if (!URL.canParse(proxyUrl)) throw new Error('OneCLI gave a proxy that is not a URL');
  const parsed = new URL(proxyUrl);
  const username = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  if (!username && !password) throw new Error('OneCLI gave a proxy without a credential');
  const header = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
  if (!/^[\x20-\x7e]+$/.test(header) || header.length > 4096)
    throw new Error('OneCLI proxy credential cannot be presented as a header');
  return { header, password, username };
}

type Row = Record<string, unknown>;

const listOf = (value: unknown, what: string): Row[] => {
  const list = Array.isArray(value) ? value : (value as { data?: unknown } | null)?.data;
  if (!Array.isArray(list)) throw new Error(`OneCLI ${what} did not return a list`);
  return list as Row[];
};

/**
 * Why this OneCLI agent could inject something, or '' when it provably cannot.
 * Every source OneCLI 1.45 injects from is checked, and anything unexpected
 * counts as "not empty":
 *   - the agent exists, is not the project's default agent, and is in
 *     `selective` secret mode (an agent in any other mode gets the project's
 *     whole pool);
 *   - `effective-credentials` (what the gateway resolves: published project and
 *     org rules, rules on users or groups, project- or org-wide targets) lists
 *     no secret and no connection, and says `selective`;
 *   - `grants` (the attached secrets and connections) is empty too;
 *   - no password vault is connected: a vault is the project's, and OneCLI may
 *     ask it for any host it holds no secret for.
 */
export async function emptinessProblem(
  fetchJson: (path: string) => Promise<unknown>,
  identifier: string,
): Promise<string> {
  const agents = listOf(await fetchJson('/v1/agents'), '/v1/agents');
  const matches = agents.filter((agent) => agent.identifier === identifier);
  if (matches.length !== 1 || typeof matches[0].id !== 'string') return `OneCLI agent ${identifier} not found`;
  const agent = matches[0];
  if (agent.isDefault !== false) return `OneCLI agent ${identifier} is (or may be) the project's default agent`;
  if (agent.secretMode !== 'selective')
    return `OneCLI agent ${identifier} is in secret mode ${JSON.stringify(agent.secretMode ?? null)}, not "selective"`;
  const agentPath = `/v1/agents/${encodeURIComponent(agent.id as string)}`;
  const [effective, grants, vaults] = await Promise.all([
    fetchJson(`${agentPath}/effective-credentials`),
    fetchJson(`${agentPath}/grants`),
    fetchJson('/v1/vaults'),
  ]);
  const empty = (value: unknown, key: string) =>
    Array.isArray((value as Row | null)?.[key]) && ((value as Row)[key] as unknown[]).length === 0;
  if (
    (effective as Row | null)?.mode !== 'selective' ||
    !empty(effective, 'secrets') ||
    !empty(effective, 'connections')
  )
    return `OneCLI agent ${identifier} can use credentials (effective-credentials is not empty)`;
  if (!empty(grants, 'secrets') || !empty(grants, 'connections'))
    return `OneCLI agent ${identifier} has credentials attached (grants is not empty)`;
  if (listOf(vaults, '/v1/vaults').length > 0)
    return 'A password vault is connected in OneCLI; it could answer for any agent, so no agent is provably empty';
  return '';
}

export interface BrowserIdentityClient {
  ensureAgent(input: { name: string; identifier: string }): Promise<unknown>;
  /** The companion's proxy URL, from the same container-config answer the main agent's comes from. */
  proxyUrl(identifier: string): Promise<string>;
  fetchJson(path: string): Promise<unknown>;
}

/**
 * Ensures the companion and returns its Proxy-Authorization value. Throws when
 * it cannot be created, is not provably empty, or its proxy URL does not carry
 * that very agent's token (so it is never some other agent, the default one
 * included).
 */
export async function ensureBrowserIdentity(
  client: BrowserIdentityClient,
  agent: { identifier: string; name: string },
): Promise<string> {
  const identifier = browserAgentIdentifier(agent.identifier);
  await client.ensureAgent({ name: browserAgentName(agent.name), identifier });
  const problem = await emptinessProblem((path) => client.fetchJson(path), identifier);
  if (problem) throw new Error(problem);
  const proxy = proxyAuthorizationFromUrl(await client.proxyUrl(identifier));
  const listed = listOf(await client.fetchJson('/v1/agents'), '/v1/agents').find((a) => a.identifier === identifier);
  // 1.45 lists each agent's token; the proxy URL must carry exactly it. A list
  // without the token cannot prove whose token this is, so that refuses too.
  if (typeof listed?.accessToken !== 'string' || !listed.accessToken)
    throw new Error(`OneCLI does not list the token of ${identifier}, so its proxy URL cannot be verified`);
  if (listed.accessToken !== proxy.password)
    throw new Error(`OneCLI's proxy URL for ${identifier} does not carry that agent's token`);
  return proxy.header;
}

/** The live client: the same OneCLI URL and API key the `onecli` provider uses. */
export function onecliBrowserIdentityClient(): BrowserIdentityClient {
  const file = readEnvFile(['ONECLI_URL', 'ONECLI_API_KEY']);
  const url = process.env.ONECLI_URL || file.ONECLI_URL;
  const apiKey = process.env.ONECLI_API_KEY || file.ONECLI_API_KEY;
  const onecli = new OneCLI({ url, apiKey });
  const base = (url || 'https://api.onecli.sh').replace(/\/+$/, '');
  const headers: Record<string, string> = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (process.env.ONECLI_PROJECT_ID) headers['X-Project-Id'] = process.env.ONECLI_PROJECT_ID;
  return {
    ensureAgent: (input) => onecli.ensureAgent(input),
    async proxyUrl(identifier) {
      const config = await onecli.getContainerConfig({ agent: identifier });
      const value = config.env.HTTPS_PROXY ?? config.env.https_proxy;
      if (!value) throw new Error(`OneCLI gave ${identifier} no HTTPS proxy`);
      return value;
    },
    async fetchJson(path) {
      const response = await fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(5_000) });
      // Status only: a body could carry a token.
      if (!response.ok)
        throw new Error(`OneCLI ${path.replace(/\/v1\/agents\/[^/]+/, '/v1/agents/<id>')} returned ${response.status}`);
      return response.json();
    },
  };
}
