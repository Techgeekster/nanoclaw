/**
 * Fork e2e: stands in for the NanoClaw host. It runs the real `onecli-filtered`
 * provider (the real OneCLI provider underneath, the real approval bridge in
 * egress-only mode) against a throwaway OneCLI, and replaces only the human:
 * the decision uses the real rule matcher on a fixed two-agent policy, and a
 * "card" is answered from answers.json (no answer = Deny).
 *
 * Started by run.sh, never by hand against a live install: it expects
 * ONECLI_URL, ONECLI_GATEWAY_URL, NANOCLAW_EGRESS_LOCKDOWN=true and the
 * NANOCLAW_ONECLI_FILTER_* names of the throwaway environment.
 */
import fs from 'node:fs';
import path from 'node:path';

import { matchRule, parsePermissions } from '../../../src/agent-permissions.js';
import { getInstallSlug } from '../../../src/install-slug.js';
import '../../../src/gateway-providers/installed.js';
import {
  getGatewayProviderRegistration,
  type GatewayApprovalRequest,
  type GatewaySessionInput,
  type GatewaySessionLease,
} from '../../../src/gateway-providers/gateway-provider-registry.js';

const out = process.argv[2];
if (!out || !process.env.ONECLI_URL?.startsWith('http://127.0.0.1:')) throw new Error('run through run.sh');
const api = process.env.ONECLI_URL;

const policy = parsePermissions({
  version: 1,
  agents: {
    'ag-e2e-a': {
      unlisted: 'ask',
      rules: [
        { host: 'allowed.e2e.example.com', methods: ['*'], level: 'allow' },
        { host: 'relay.home.lan', methods: ['*'], level: 'allow' },
        { host: 'supabase.e2e.example.com', methods: ['*'], level: 'allow' },
      ],
    },
    'ag-e2e-b': { unlisted: 'never', rules: [] },
    // D's browser identity is refused (its companion holds a credential).
    'ag-e2e-d': { unlisted: 'never', rules: [{ host: 'supabase.e2e.example.com', methods: ['*'], level: 'allow' }] },
  },
  research: [],
});

const log = (entry: Record<string, unknown>) =>
  fs.appendFileSync(path.join(out, 'decisions.jsonl'), `${JSON.stringify(entry)}\n`);

async function decide(request: GatewayApprovalRequest): Promise<'approve' | 'deny'> {
  const host = request.destination?.host ?? '';
  const base = {
    trigger: request.trigger,
    agent: request.agentGroupId,
    host,
    method: request.destination?.method,
    title: request.title,
    unlisted: request.audit?.unlisted === true,
  };
  const agent = policy.agents[request.agentGroupId] ?? { unlisted: 'never' as const, rules: [] };
  const rule = matchRule(agent.rules, {
    host,
    method: request.destination?.method,
    path: String(request.audit?.path ?? '/'),
  }).rule;
  if (rule?.level === 'allow') return (log({ ...base, outcome: 'approve', why: 'allow rule' }), 'approve');
  if (rule?.level === 'never' || agent.unlisted === 'never')
    return (log({ ...base, outcome: 'deny', why: 'not on list, agent never asks' }), 'deny');
  const answers = JSON.parse(fs.readFileSync(path.join(out, 'answers.json'), 'utf8')) as Record<string, string>;
  const answer = answers[host] === 'approve' ? 'approve' : 'deny';
  log({
    ...base,
    outcome: answer,
    why: `CARD shown (${request.title}); answered ${answer === 'approve' ? 'Allow once' : 'Deny'}`,
  });
  return answer;
}

function session(name: string): GatewaySessionInput {
  return {
    key: { installSlug: 'e2e', agentGroupId: `ag-e2e-${name}`, sessionId: `sess-${name}` },
    runtimeIdentity: `e2e/ag-e2e-${name}/sess-${name}`,
    groupName: `E2E agent ${name.toUpperCase()}`,
    containerName: `oclf-agent-${name}`,
    capabilities: {} as GatewaySessionInput['capabilities'],
  };
}

async function onecli(method: string, apiPath: string, body?: unknown): Promise<any> {
  const response = await fetch(`${api}${apiPath}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${method} ${apiPath} returned ${response.status}`);
  return response.status === 204 ? null : response.json();
}

const provider = getGatewayProviderRegistration('onecli-filtered');
if (!provider) throw new Error('onecli-filtered is not registered');
const stop = new AbortController();
const subscription = provider.approvals.subscribe(decide, stop.signal, undefined, { ownsAgentGroup: async () => true });
subscription.catch((error: Error) => log({ subscription: 'ended', error: error.message }));

// The fake agents carry this install's agent labels, as real agent containers do:
// the provider refuses sessions while anything else is on the agents' network.
fs.writeFileSync(path.join(out, 'slug'), `${getInstallSlug(process.cwd())}\n`);

// The agents and their dummy credentials exist before any session starts, as
// on a live install: each session's browser identity is checked for emptiness
// while the project holds secrets.
//  - an Authorization secret for the allowed host and the relay name, granted
//    to A and B: B has the credential and still cannot use it, because of its
//    site list;
//  - an `apikey` secret on a Supabase-like host (the case that broke Pawsie's
//    signed-in browser runs), granted to A and D.
for (const name of ['a', 'b', 'd']) {
  const response = await fetch(`${api}/v1/agents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: `E2E agent ${name.toUpperCase()}`, identifier: `ag-e2e-${name}` }),
  });
  if (!response.ok && response.status !== 409) throw new Error(`creating ag-e2e-${name} returned ${response.status}`);
}
// D's companion exists already and holds a credential: its browser identity must be refused.
await onecli('POST', '/v1/agents', { name: 'E2E agent D (browser)', identifier: 'ag-e2e-d-browser' }).catch(() => {});
const byIdentifier = async () =>
  new Map(
    ((await onecli('GET', '/v1/agents')) as Array<{ id: string; identifier: string }>).map((a) => [a.identifier, a.id]),
  );
let ids = await byIdentifier();
const secrets: Array<{ hostPattern: string; headerName: string; valueFormat: string; value: string; to: string[] }> = [
  ...['allowed.e2e.example.com', 'relay.home.lan', 'unlisted.e2e.example.com'].map((hostPattern) => ({
    hostPattern,
    headerName: 'Authorization',
    valueFormat: 'Bearer {value}',
    value: 'dummy-e2e-credential',
    to: ['ag-e2e-a', 'ag-e2e-b'],
  })),
  {
    hostPattern: 'supabase.e2e.example.com',
    headerName: 'apikey',
    valueFormat: '{value}',
    value: 'dummy-e2e-secret-key',
    to: ['ag-e2e-a', 'ag-e2e-d', 'ag-e2e-d-browser'],
  },
];
for (const { hostPattern, headerName, valueFormat, value, to } of secrets) {
  const secret = await onecli('POST', '/v1/secrets', {
    name: `e2e dummy ${hostPattern}`,
    type: 'generic',
    value,
    hostPattern,
    injectionConfig: { headerName, valueFormat },
  });
  for (const identifier of to) await onecli('PUT', `/v1/agents/${ids.get(identifier)}/grants/secrets/${secret.id}`);
}

const leases: Record<string, GatewaySessionLease> = {};
for (const name of ['a', 'b', 'd']) {
  for (let attempt = 0; ; attempt++) {
    try {
      leases[name] = await provider.sessions.ensure(session(name), stop.signal);
      break;
    } catch (error) {
      // The bridge needs a moment to bind its socket.
      if (attempt > 40 || !/not started|unavailable/.test((error as Error).message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  const { env = {}, mounts = [], networkAccess } = leases[name].contribution;
  fs.writeFileSync(
    path.join(out, `${name}.env`),
    Object.entries(env)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(''),
  );
  fs.writeFileSync(
    path.join(out, `${name}.mounts`),
    mounts.map((m) => `${m.hostPath}:${m.containerPath}:ro\n`).join(''),
  );
  fs.writeFileSync(path.join(out, `${name}.network.json`), JSON.stringify(networkAccess));
  leases[name].onUnavailable?.((reason) =>
    fs.appendFileSync(path.join(out, 'unavailable.log'), `${name}: ${reason}\n`),
  );
}

ids = await byIdentifier();
const agents = (await onecli('GET', '/v1/agents')) as Array<{ id: string; identifier: string; accessToken?: string }>;
// For run.sh's browser-identity checks: what OneCLI itself says each companion can use.
fs.writeFileSync(
  path.join(out, 'companions.json'),
  JSON.stringify(
    await Promise.all(
      ['ag-e2e-a-browser', 'ag-e2e-b-browser', 'ag-e2e-d-browser'].map(async (identifier) => ({
        identifier,
        exists: ids.has(identifier),
        effective: ids.has(identifier)
          ? await onecli('GET', `/v1/agents/${ids.get(identifier)}/effective-credentials`)
          : null,
      })),
    ),
  ),
);
// For run.sh's leak checks only: the throwaway tokens the agents must never see.
fs.writeFileSync(path.join(out, 'onecli-tokens.txt'), agents.map((a) => `${a.accessToken ?? ''}\n`).join(''), {
  mode: 0o600,
});
fs.writeFileSync(path.join(out, 'ready'), 'ready\n');

const timer = setInterval(() => {
  if (fs.existsSync(path.join(out, 'release-a')) && leases.a) {
    const lease = leases.a;
    delete leases.a;
    void lease
      .release?.({ kind: 'session-ended', reason: 'e2e' })
      .then(() => fs.writeFileSync(path.join(out, 'released-a'), 'released\n'));
  }
  // run.sh asks for one more session (H1 check): the outcome goes to ensure-c.result.
  if (fs.existsSync(path.join(out, 'ensure-c'))) {
    fs.rmSync(path.join(out, 'ensure-c'));
    provider.sessions.ensure(session('c'), stop.signal).then(
      (lease) => {
        fs.writeFileSync(path.join(out, 'ensure-c.result'), 'admitted\n');
        void lease.release?.({ kind: 'session-ended', reason: 'e2e' });
      },
      (error: Error) => fs.writeFileSync(path.join(out, 'ensure-c.result'), `refused: ${error.message}\n`),
    );
  }
  if (fs.existsSync(path.join(out, 'stop'))) {
    clearInterval(timer);
    stop.abort();
    void subscription.finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 8_000).unref();
  }
}, 250);
