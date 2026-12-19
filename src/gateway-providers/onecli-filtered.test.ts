/** Fork: the `onecli-filtered` gateway provider (FORK-README "Egress filter in front of OneCLI"). */
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import type {
  GatewayContribution,
  GatewayProviderDefinition,
  GatewaySessionInput,
  GatewaySessionLease,
} from './gateway-provider-registry.js';
import { getGatewayProviderRegistration } from './gateway-provider-registry.js';
import type { IronApprovalIdentity } from './iron-proxy-approval.js';
import { log } from '../log.js';
import { combinedCaBundle, stageOnecliFile } from './onecli-files.js';
import {
  defineOnecliFilteredProvider,
  egressMembershipProblem,
  filteredContribution,
  FRONT_HOST,
  hostMatches,
  LOCAL_NO_PROXY,
  onecliCredentialScope,
  onecliFrontConfig,
  readLocalHostsFile,
  readOnecliFilterSettings,
  secretHostPatterns,
  TESTENV_FORWARDER,
  verifySocketAlias,
  type EgressMember,
  type OnecliFilterSettings,
} from './onecli-filtered.js';

const TOKEN = 'aoc_0123456789abcdef0123456789abcdef';
const ONECLI_PROXY = `http://x:${TOKEN}@host.docker.internal:10255`;
const ONECLI_CA = '-----BEGIN CERTIFICATE-----\nT05FQ0xJ\n-----END CERTIFICATE-----';
const FRONT_CA = '-----BEGIN CERTIFICATE-----\nRlJPTlQ=\n-----END CERTIFICATE-----\n';
const KEY = Buffer.alloc(32, 7);
const BROWSER_AUTH = `Basic ${Buffer.from('x:aoc_browser-companion-token').toString('base64')}`;

let root: string;
let dataDir: string;
let settings: OnecliFilterSettings;

function input(session = 's1'): GatewaySessionInput {
  return {
    key: { installSlug: 'slug', agentGroupId: 'ag-1', sessionId: session },
    runtimeIdentity: `slug/ag-1/${session}`,
    groupName: 'Robert',
    provider: 'claude',
    containerName: `ncl-${session}`,
    capabilities: {} as GatewaySessionInput['capabilities'],
  };
}

/** What the real OneCLI provider contributes for one agent (1.45 container config). */
function onecliContribution(proxy = ONECLI_PROXY, ca = ONECLI_CA): GatewayContribution {
  const mount = (kind: 'ca' | 'combined' | 'stub', content: string, containerPath: string) => ({
    class: 'allowlisted-extra' as const,
    hostPath: stageOnecliFile(dataDir, kind, content),
    containerPath,
    mode: 'ro' as const,
    groupScope: 'ag-1',
  });
  const combined = combinedCaBundle(ca);
  return {
    env: {
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      https_proxy: proxy,
      http_proxy: proxy,
      NODE_EXTRA_CA_CERTS: '/tmp/onecli-gateway-ca.pem',
      NODE_USE_ENV_PROXY: '1',
      GIT_HTTP_PROXY_AUTHMETHOD: 'basic',
      ANTHROPIC_API_KEY: 'placeholder',
      ...(combined ? { SSL_CERT_FILE: '/tmp/onecli-combined-ca.pem' } : {}),
    },
    mounts: [
      mount('ca', ca, '/tmp/onecli-gateway-ca.pem'),
      ...(combined ? [mount('combined', combined, '/tmp/onecli-combined-ca.pem')] : []),
      mount('stub', '{"auth_mode":"chatgpt","tokens":{"access_token":"stand-in"}}', '/home/node/.codex/auth.json'),
    ],
    networkAccess: { endpoint: 'host.docker.internal', target: { kind: 'runtime', identity: 'onecli' } },
  };
}

const material = () => ({
  frontCa: FRONT_CA,
  upstreamCa: ONECLI_CA,
  identityKey: KEY,
  frontHost: FRONT_HOST,
  port: 8080,
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'onecli-filtered-'));
  dataDir = path.join(root, 'data');
  settings = readOnecliFilterSettings({}, root, {});
  fs.mkdirSync(settings.root, { recursive: true });
  fs.writeFileSync(settings.caCert, FRONT_CA);
  fs.writeFileSync(settings.caKey, 'front private key');
  fs.writeFileSync(settings.identityKey, KEY);
  fs.writeFileSync(settings.upstreamCa, ONECLI_CA);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('filteredContribution', () => {
  it('points the agent at the front with a front-issued identity and keeps the OneCLI token out of the container', () => {
    const { contribution, upstreamProxyAuthorization } = filteredContribution(
      onecliContribution(),
      input(),
      material(),
      dataDir,
    );
    // What a client would send OneCLI for the original proxy URL.
    expect(upstreamProxyAuthorization).toBe(`Basic ${Buffer.from(`x:${TOKEN}`).toString('base64')}`);

    const unsigned = `iw1.${Buffer.from('slug/ag-1/s1').toString('base64url')}`;
    const identity = `${unsigned}.${createHmac('sha256', KEY).update(unsigned).digest('base64url')}`;
    const front = `http://workload:${identity}@${FRONT_HOST}:8080`;
    for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'])
      expect(contribution.env?.[key]).toBe(front);
    // Everything OneCLI set besides the proxy stays as it was.
    expect(contribution.env).toMatchObject({
      NODE_EXTRA_CA_CERTS: '/tmp/onecli-gateway-ca.pem',
      NODE_USE_ENV_PROXY: '1',
      GIT_HTTP_PROXY_AUTHMETHOD: 'basic',
      ANTHROPIC_API_KEY: 'placeholder',
    });

    const everything =
      JSON.stringify(contribution.env) + contribution.mounts!.map((m) => fs.readFileSync(m.hostPath, 'utf8')).join('');
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain('host.docker.internal');
    expect(everything).not.toContain(Buffer.from(`x:${TOKEN}`).toString('base64'));
  });

  it('keeps loopback off the proxy, as under Iron, so local dev servers and test runners work', () => {
    const base = onecliContribution();
    base.env!.NO_PROXY = 'host.docker.internal,.internal';
    const { contribution } = filteredContribution(base, input(), material(), dataDir);
    expect(LOCAL_NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(contribution.env?.NO_PROXY).toBe(LOCAL_NO_PROXY);
    expect(contribution.env?.no_proxy).toBe(LOCAL_NO_PROXY);
  });

  it('makes the agent trust the front’s CA where OneCLI’s was, at the same paths', () => {
    const { contribution } = filteredContribution(onecliContribution(), input(), material(), dataDir);
    const byPath = Object.fromEntries(
      contribution.mounts!.map((m) => [m.containerPath, fs.readFileSync(m.hostPath, 'utf8')]),
    );
    expect(byPath['/tmp/onecli-gateway-ca.pem']).toBe(FRONT_CA);
    expect(byPath['/tmp/onecli-gateway-ca.pem']).not.toContain('T05FQ0xJ');
    if (byPath['/tmp/onecli-combined-ca.pem'] !== undefined) {
      expect(byPath['/tmp/onecli-combined-ca.pem']).toBe(combinedCaBundle(FRONT_CA));
      expect(byPath['/tmp/onecli-combined-ca.pem']).not.toContain('T05FQ0xJ');
    }
    // The login stand-in is OneCLI's, untouched.
    expect(byPath['/home/node/.codex/auth.json']).toContain('stand-in');
    expect(contribution.mounts!.every((m) => m.mode === 'ro' && m.class === 'allowlisted-extra')).toBe(true);
  });

  it('does not depend on the token’s format', () => {
    for (const proxy of [
      'http://x:oc3.eyJhZ2VudCI6IjEifQ.c2lnbmF0dXJl@gateway.internal:8443',
      'http://agent-0123456789abcdef:p%40ss%3Aword-long-enough@host.docker.internal:10255',
      `http://${'t'.repeat(40)}@host.docker.internal:10255`,
    ]) {
      const url = new URL(proxy);
      const { upstreamProxyAuthorization, contribution } = filteredContribution(
        onecliContribution(proxy),
        input(),
        material(),
        dataDir,
      );
      expect(Buffer.from(upstreamProxyAuthorization.slice(6), 'base64').toString()).toBe(
        `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`,
      );
      expect(JSON.stringify(contribution.env)).not.toContain(url.password || url.username);
    }
  });

  it.each([
    ['no HTTPS proxy', (c: GatewayContribution) => (delete c.env!.HTTPS_PROXY, delete c.env!.https_proxy)],
    [
      'a proxy without a credential',
      (c: GatewayContribution) => (c.env!.HTTPS_PROXY = 'http://host.docker.internal:10255'),
    ],
    ['a second proxy', (c: GatewayContribution) => (c.env!.ALL_PROXY = `http://x:${TOKEN}@elsewhere:1`)],
    ['the token in another variable', (c: GatewayContribution) => (c.env!.ONECLI_AGENT_TOKEN = TOKEN)],
    [
      'the token in a mounted file',
      (c: GatewayContribution) =>
        c.mounts!.push({
          ...c.mounts![0],
          hostPath: stageOnecliFile(dataDir, 'stub', `token=${TOKEN}`),
          containerPath: '/x',
        }),
    ],
  ])('refuses %s', (_name, change) => {
    const base = onecliContribution();
    change(base);
    expect(() => filteredContribution(base, input(), material(), dataDir)).toThrow();
  });

  it('refuses when OneCLI’s CA is not the one the front trusts, naming the fix', () => {
    const other = ONECLI_CA.replace('T05FQ0xJ', 'Uk9UQVRFRA==');
    expect(() => filteredContribution(onecliContribution(ONECLI_PROXY, other), input(), material(), dataDir)).toThrow(
      /fork-onecli-filter-setup/,
    );
  });
});

type Subscribe = (decide: unknown, signal: AbortSignal, resolved?: unknown, scope?: unknown) => Promise<void>;
const untilAborted: Subscribe = (_decide, signal) =>
  new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));

interface FakeBridge {
  running: boolean;
  ready: () => Promise<void>;
  subscribe: ReturnType<typeof vi.fn<Subscribe>>;
  cancelIdentity: ReturnType<typeof vi.fn<(runtimeIdentity: string) => void>>;
  resolve: (runtimeIdentity: string) => IronApprovalIdentity | undefined;
}

const agentMember = (name: string, install = settings.installSlug): EgressMember => ({ name, install, role: 'agent' });

function harness(
  options: {
    lockdown?: boolean;
    frontRunning?: boolean;
    base?: Partial<GatewayProviderDefinition>;
    members?: () => Promise<EgressMember[]>;
    browserIdentity?: (agent: { identifier: string; name: string }) => Promise<string>;
    browserRecheck?: (agent: { identifier: string }) => Promise<string>;
    browserRecheckMs?: number;
  } = {},
) {
  const released: unknown[] = [];
  const unavailable: Array<(reason: string) => void> = [];
  const baseEnsure = vi.fn(async (): Promise<GatewaySessionLease> => ({
    contribution: onecliContribution(),
    release: async (event) => void released.push(event),
    onUnavailable: (report) => void unavailable.push(report),
  }));
  const baseSubscribe = vi.fn<Subscribe>(untilAborted);
  const base: GatewayProviderDefinition = {
    kind: 'onecli',
    agentSkills: ['onecli-gateway'],
    sessions: { ensure: baseEnsure },
    approvals: { legacyActions: ['onecli_credential'], subscribe: baseSubscribe },
    ...options.base,
  };
  const bridge: FakeBridge = {
    running: true,
    ready: async () => {},
    subscribe: vi.fn<Subscribe>(untilAborted),
    cancelIdentity: vi.fn<(runtimeIdentity: string) => void>(),
    resolve: () => undefined,
  };
  let frontRunning = options.frontRunning ?? true;
  let members: () => Promise<EgressMember[]> =
    options.members ??
    (async () => [
      { name: settings.containerName, install: settings.installSlug, role: 'gateway' },
      { name: TESTENV_FORWARDER, install: '', role: '' },
      agentMember('ncl-s0'),
    ]);
  const provider = defineOnecliFilteredProvider({
    settings,
    dataDir,
    egressNetwork: 'nanoclaw-egress-test',
    egressMembers: () => members(),
    base: () => base,
    lockdown: () => options.lockdown ?? true,
    frontRunning: async () => frontRunning,
    browserIdentity: options.browserIdentity ?? (async () => BROWSER_AUTH),
    browserRecheck: options.browserRecheck ?? (async () => ''),
    browserRecheckMs: options.browserRecheckMs,
    bridge: (_settings, resolve) => {
      bridge.resolve = resolve;
      return bridge;
    },
  });
  return {
    provider,
    bridge,
    base,
    baseEnsure,
    baseSubscribe,
    released,
    unavailable,
    stopFront: () => (frontRunning = false),
    setMembers: (next: () => Promise<EgressMember[]>) => (members = next),
  };
}

describe('onecli-filtered provider', () => {
  it('registers beside onecli without replacing it', () => {
    expect(getGatewayProviderRegistration('onecli-filtered')?.kind).toBe('onecli-filtered');
    expect(getGatewayProviderRegistration('onecli')?.kind).toBe('onecli');
    expect(getGatewayProviderRegistration('onecli-filtered')?.agentSkills).toEqual([
      'onecli-gateway',
      'onecli-filter-gateway',
    ]);
  });

  it('refuses to start a session without egress lockdown, before OneCLI is asked for anything', async () => {
    const { provider, baseEnsure } = harness({ lockdown: false });
    await expect(provider.sessions.ensure(input(), new AbortController().signal)).rejects.toThrow(
      /NANOCLAW_EGRESS_LOCKDOWN/,
    );
    expect(baseEnsure).not.toHaveBeenCalled();
  });

  it('refuses when the front is not running or its material is missing', async () => {
    const down = harness({ frontRunning: false });
    await expect(down.provider.sessions.ensure(input(), new AbortController().signal)).rejects.toThrow(/unavailable/);
    expect(down.baseEnsure).not.toHaveBeenCalled();
    fs.rmSync(settings.upstreamCa);
    const missing = harness();
    await expect(missing.provider.sessions.ensure(input(), new AbortController().signal)).rejects.toThrow(
      /prerequisite is missing/,
    );
  });

  it('wires the session to the front on its own alias, as the only network destination', async () => {
    const { provider } = harness();
    const lease = await provider.sessions.ensure(input(), new AbortController().signal);
    expect(lease.contribution.networkAccess).toEqual({
      endpoint: FRONT_HOST,
      target: { kind: 'runtime', identity: settings.containerName },
    });
    expect(FRONT_HOST).not.toBe('host.docker.internal');
    expect(lease.contribution.env?.HTTPS_PROXY).toContain(`@${FRONT_HOST}:8080`);
    expect(JSON.stringify(lease.contribution)).not.toContain(TOKEN);
  });

  it('registers the session’s token mapping for the bridge and revokes it when the session ends', async () => {
    const { provider, bridge, released } = harness();
    const first = new AbortController();
    const lease = await provider.sessions.ensure(input('s1'), first.signal);
    await provider.sessions.ensure(input('s2'), new AbortController().signal);

    expect(bridge.resolve('slug/ag-1/s1')).toMatchObject({
      sessionId: 's1',
      agentGroupId: 'ag-1',
      upstreamProxyAuthorization: `Basic ${Buffer.from(`x:${TOKEN}`).toString('base64')}`,
    });
    expect(bridge.resolve('slug/ag-1/unknown')).toBeUndefined();

    await lease.release!({ kind: 'session-ended', reason: 'exit' });
    expect(bridge.resolve('slug/ag-1/s1')).toBeUndefined();
    expect(bridge.cancelIdentity).toHaveBeenCalledWith('slug/ag-1/s1');
    expect(released).toEqual([{ kind: 'session-ended', reason: 'exit' }]);
    // The other session is untouched.
    expect(bridge.resolve('slug/ag-1/s2')).toBeDefined();
  });

  it('holds the browser identity beside the agent’s own, for the agent group, and drops both with the lease', async () => {
    const browserIdentity = vi.fn(async () => BROWSER_AUTH);
    const { provider, bridge } = harness({ browserIdentity });
    const signal = new AbortController();
    const lease = await provider.sessions.ensure(input('s1'), signal.signal);
    expect(browserIdentity).toHaveBeenCalledWith({ identifier: 'ag-1', name: 'Robert' });
    expect(bridge.resolve('slug/ag-1/s1')).toMatchObject({
      upstreamProxyAuthorization: `Basic ${Buffer.from(`x:${TOKEN}`).toString('base64')}`,
      upstreamBrowserProxyAuthorization: BROWSER_AUTH,
    });
    // Never in the container.
    expect(JSON.stringify(lease.contribution)).not.toContain('browser-companion-token');
    expect(JSON.stringify(lease.contribution)).not.toContain(BROWSER_AUTH);
    await lease.release!({ kind: 'session-ended', reason: 'exit' });
    expect(bridge.resolve('slug/ag-1/s1')).toBeUndefined();

    const viaSignal = new AbortController();
    await provider.sessions.ensure(input('s2'), viaSignal.signal);
    expect(bridge.resolve('slug/ag-1/s2')?.upstreamBrowserProxyAuthorization).toBe(BROWSER_AUTH);
    viaSignal.abort();
    expect(bridge.resolve('slug/ag-1/s2')).toBeUndefined();
  });

  it('fails closed for browsers alone when the browser identity is not provably empty or cannot be had', async () => {
    const error = vi.mocked(log.error);
    error.mockClear();
    const { provider, bridge, released } = harness({
      browserIdentity: async () => {
        throw new Error('OneCLI agent ag-1-browser has credentials attached (grants is not empty)');
      },
    });
    await provider.sessions.ensure(input('s1'), new AbortController().signal);
    const mapped = bridge.resolve('slug/ag-1/s1');
    // The session runs as the agent; its browser requests have no identity, so the front refuses them.
    expect(mapped?.upstreamProxyAuthorization).toBe(`Basic ${Buffer.from(`x:${TOKEN}`).toString('base64')}`);
    expect(mapped?.upstreamBrowserProxyAuthorization).toBeUndefined();
    expect(mapped && 'upstreamBrowserProxyAuthorization' in mapped).toBe(false);
    expect(released).toEqual([]);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('no browser identity'),
      expect.objectContaining({ reason: expect.stringContaining('grants is not empty') }),
    );
  });

  it('re-checks live browser identities per agent group and drops them, fail closed, once one is not empty (M1)', async () => {
    vi.useFakeTimers();
    try {
      const error = vi.mocked(log.error);
      error.mockClear();
      const answers: Record<string, string | Error> = { 'ag-1': '', 'ag-2': '' };
      const browserRecheck = vi.fn(async ({ identifier }: { identifier: string }) => {
        const answer = answers[identifier];
        if (answer instanceof Error) throw answer;
        return answer;
      });
      const { provider, bridge } = harness({ browserRecheck, browserRecheckMs: 1_000 });
      const other = (session: string): GatewaySessionInput => ({
        ...input(session),
        key: { installSlug: 'slug', agentGroupId: 'ag-2', sessionId: session },
        runtimeIdentity: `slug/ag-2/${session}`,
      });
      await provider.sessions.ensure(input('s1'), new AbortController().signal);
      await provider.sessions.ensure(input('s2'), new AbortController().signal);
      await provider.sessions.ensure(other('t1'), new AbortController().signal);

      await vi.advanceTimersByTimeAsync(1_000);
      // One check per agent group, not per session; still empty, so nothing changes.
      expect(browserRecheck.mock.calls.map(([agent]) => agent.identifier).sort()).toEqual(['ag-1', 'ag-2']);
      expect(bridge.resolve('slug/ag-1/s1')?.upstreamBrowserProxyAuthorization).toBe(BROWSER_AUTH);

      answers['ag-1'] = 'OneCLI agent ag-1-browser has credentials attached (grants is not empty)';
      await vi.advanceTimersByTimeAsync(1_000);
      for (const session of ['s1', 's2']) {
        const lease = bridge.resolve(`slug/ag-1/${session}`);
        expect(lease?.upstreamBrowserProxyAuthorization).toBeUndefined();
        // The agent's own identity stays.
        expect(lease?.upstreamProxyAuthorization).toBeDefined();
      }
      expect(bridge.resolve('slug/ag-2/t1')?.upstreamBrowserProxyAuthorization).toBe(BROWSER_AUTH);
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('dropping the browser identity'),
        expect.objectContaining({ agentGroupId: 'ag-1', reason: expect.stringContaining('grants') }),
      );

      // A check that cannot be made counts as not empty.
      answers['ag-2'] = new Error('OneCLI /v1/vaults returned 500');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(bridge.resolve('slug/ag-2/t1')?.upstreamBrowserProxyAuthorization).toBeUndefined();

      // Groups without a browser identity are not asked again.
      browserRecheck.mockClear();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(browserRecheck).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never uses the agent’s own token as its browser identity', async () => {
    const own = `Basic ${Buffer.from(`x:${TOKEN}`).toString('base64')}`;
    const { provider, bridge } = harness({ browserIdentity: async () => own });
    await provider.sessions.ensure(input('s1'), new AbortController().signal);
    expect(bridge.resolve('slug/ag-1/s1')?.upstreamBrowserProxyAuthorization).toBeUndefined();
  });

  it('also revokes on the lease signal, and a newer lease for the same session is not removed by the old one', async () => {
    const { provider, bridge } = harness();
    const old = new AbortController();
    await provider.sessions.ensure(input(), old.signal);
    await provider.sessions.ensure(input(), new AbortController().signal);
    old.abort();
    expect(bridge.resolve('slug/ag-1/s1')).toBeDefined();

    const only = new AbortController();
    await provider.sessions.ensure(input('s9'), only.signal);
    only.abort();
    expect(bridge.resolve('slug/ag-1/s9')).toBeUndefined();
  });

  it('releases OneCLI’s lease and registers nothing when the contribution cannot be filtered', async () => {
    const h = harness();
    h.baseEnsure.mockResolvedValueOnce({
      contribution: { ...onecliContribution(), env: { ANTHROPIC_API_KEY: 'placeholder' } },
      release: async (event) => void h.released.push(event),
    });
    await expect(h.provider.sessions.ensure(input(), new AbortController().signal)).rejects.toThrow(/HTTPS proxy/);
    expect(h.bridge.resolve('slug/ag-1/s1')).toBeUndefined();
    expect(h.released).toEqual([{ kind: 'session-ended', reason: 'egress-filter-refused' }]);
  });

  it('reports the session unavailable when the front stops, and passes on OneCLI’s own outage', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      const lease = await h.provider.sessions.ensure(input(), new AbortController().signal);
      const reasons: string[] = [];
      lease.onUnavailable!((reason) => reasons.push(reason));
      h.unavailable[0]('OneCLI gateway unavailable');
      h.stopFront();
      await vi.advanceTimersByTimeAsync(2_100);
      expect(reasons).toEqual(['OneCLI gateway unavailable', 'Egress front container unavailable']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses sessions while OneCLI’s gateway, or anything foreign, is on the agents’ network', async () => {
    const cases: Array<[EgressMember[] | Error, RegExp]> = [
      [[{ name: 'onecli', install: '', role: '' }], /OneCLI's gateway container "onecli".*docker network disconnect/],
      [[{ name: 'some-other', install: '', role: '' }], /Unexpected container\(s\).*some-other/],
      [[agentMember('ncl-elsewhere', 'other-install')], /Unexpected container\(s\).*ncl-elsewhere/],
      [[{ name: 'ncl-gw', install: settings.installSlug, role: 'gateway' }], /Unexpected container\(s\).*ncl-gw/],
      [new Error('daemon down'), /Could not list the containers/],
    ];
    for (const [members, message] of cases) {
      const h = harness({
        members: async () => {
          if (members instanceof Error) throw members;
          return members;
        },
      });
      await expect(h.provider.sessions.ensure(input(), new AbortController().signal)).rejects.toThrow(message);
      expect(h.baseEnsure).not.toHaveBeenCalled();
      expect(h.bridge.resolve('slug/ag-1/s1')).toBeUndefined();
    }
  });

  it('honors ONECLI_GATEWAY_CONTAINER and the upstream host name', async () => {
    settings = { ...settings, onecliContainer: 'gw-1' };
    for (const name of ['gw-1', 'onecli']) {
      const h = harness({ members: async () => [{ name, install: '', role: '' }] });
      await expect(h.provider.sessions.ensure(input(), new AbortController().signal)).rejects.toThrow(
        new RegExp(`OneCLI's gateway container "${name}"`),
      );
    }
  });

  it('stops running sessions when the network check fails later, without disconnecting anything', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      const lease = await h.provider.sessions.ensure(input(), new AbortController().signal);
      const reasons: string[] = [];
      lease.onUnavailable!((reason) => reasons.push(reason));
      h.setMembers(async () => [{ name: 'onecli', install: '', role: '' }]);
      await vi.advanceTimersByTimeAsync(2_100);
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toMatch(/OneCLI's gateway container "onecli" is attached/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('subscribes OneCLI’s credential approvals and the front’s network approvals to the same decider', async () => {
    const { provider, bridge, baseSubscribe } = harness();
    const controller = new AbortController();
    const decide = vi.fn();
    const scope = { ownsAgentGroup: async () => true };
    const running = provider.approvals.subscribe(decide, controller.signal, undefined, scope);
    await vi.waitFor(() => expect(bridge.subscribe).toHaveBeenCalled());
    expect(baseSubscribe.mock.calls[0][0]).toBe(decide);
    expect(baseSubscribe.mock.calls[0][3]).toBe(scope);
    expect(bridge.subscribe.mock.calls[0][0]).toBe(decide);
    controller.abort();
    await running;
  });

  it('ends both subscriptions when either ends, so the coordinator fails closed', async () => {
    const { provider, bridge, baseSubscribe } = harness();
    baseSubscribe.mockImplementationOnce(async () => {
      throw new Error('OneCLI approval stream closed');
    });
    await expect(provider.approvals.subscribe(vi.fn(), new AbortController().signal)).rejects.toThrow(/stream closed/);
    const bridgeSignal = bridge.subscribe.mock.calls[0][1] as AbortSignal;
    expect(bridgeSignal.aborted).toBe(true);
  });

  it('keeps OneCLI’s approval ownership and connection handoff', () => {
    const connect = vi.fn();
    const { provider } = harness({ base: { connections: { connect } } });
    expect(provider.approvals.legacyActions).toEqual(['onecli_credential']);
    expect(provider.connections?.connect).toBe(connect);
    expect(provider.approvals.durable).toBeUndefined();
  });
});

describe('egressMembershipProblem', () => {
  const expected = {
    network: 'nanoclaw-egress-x',
    front: 'nanoclaw-egress-front-x',
    installSlug: 'x',
    onecliContainer: 'onecli',
    upstreamHost: 'onecli',
  };
  it('accepts only the front, the test-env forwarder and this install’s agents', () => {
    expect(
      egressMembershipProblem(
        [
          { name: 'nanoclaw-egress-front-x', install: 'x', role: 'gateway' },
          { name: TESTENV_FORWARDER, install: '', role: '' },
          { name: 'ncl-x-sess-1', install: 'x', role: 'agent' },
        ],
        expected,
      ),
    ).toBe('');
    expect(egressMembershipProblem([], expected)).toBe('');
    expect(egressMembershipProblem([{ name: 'onecli', install: '', role: '' }], expected)).toMatch(/OneCLI/);
    expect(egressMembershipProblem([{ name: 'ncl-y', install: 'y', role: 'agent' }], expected)).toMatch(/ncl-y/);
  });
});

describe('approval socket link (L3)', () => {
  it('creates the link, accepts it again, and refuses a link or directory someone else put there', () => {
    const configured = {
      approvalDir: path.join(root, 'material', 'approval'),
      approvalSocket: path.join(root, 'link', 'approval.sock'),
    };
    verifySocketAlias(configured);
    verifySocketAlias(configured);
    const alias = path.dirname(configured.approvalSocket);
    expect(fs.realpathSync(alias)).toBe(fs.realpathSync(configured.approvalDir));

    fs.rmSync(alias);
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.symlinkSync(path.join(root, 'elsewhere'), alias, 'dir');
    expect(() => verifySocketAlias(configured)).toThrow(/not this install's link/);

    fs.rmSync(alias);
    fs.mkdirSync(alias);
    expect(() => verifySocketAlias(configured)).toThrow(/not this install's link/);
  });

  it('is checked again on every bridge start, not only the first', async () => {
    const configured = {
      ...settings,
      approvalDir: path.join(root, 'material', 'approval'),
      approvalSocket: path.join(root, 'link', 'approval.sock'),
    };
    const provider = defineOnecliFilteredProvider({
      settings: configured,
      dataDir,
      base: () => ({
        kind: 'onecli',
        agentSkills: [],
        sessions: { ensure: vi.fn() },
        approvals: { subscribe: untilAborted },
      }),
      lockdown: () => true,
      frontRunning: async () => true,
      egressMembers: async () => [],
    });
    const first = new AbortController();
    const running = provider.approvals.subscribe(vi.fn(), first.signal);
    await vi.waitFor(() => expect(fs.existsSync(configured.approvalSocket)).toBe(true));
    first.abort();
    await running;

    // Between two starts, someone repoints the link.
    const alias = path.dirname(configured.approvalSocket);
    fs.rmSync(alias);
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.symlinkSync(path.join(root, 'elsewhere'), alias, 'dir');
    await expect(provider.approvals.subscribe(vi.fn(), new AbortController().signal)).rejects.toThrow(
      /not this install's link/,
    );
    expect(fs.readdirSync(path.join(root, 'elsewhere'))).toEqual([]);
  });
});

describe('local hosts (L2)', () => {
  it('accepts exact names, with or without a port, and refuses wildcards and anything else', () => {
    fs.writeFileSync(settings.localHostsFile, JSON.stringify(['Unifi.home.lan', 'ha.home.lan:8123']));
    expect(readLocalHostsFile(settings.localHostsFile)).toEqual(['ha.home.lan:8123', 'unifi.home.lan']);
    for (const bad of [
      '*.home.lan',
      '*',
      'ha.*.lan',
      'https://ha.home.lan/',
      '192.168.1.5',
      'ha.home.lan:0',
      'intranet',
      7,
    ]) {
      fs.writeFileSync(settings.localHostsFile, JSON.stringify(['ok.home.lan', bad]));
      expect(() => readLocalHostsFile(settings.localHostsFile)).toThrow(/not an exact name/);
    }
    fs.writeFileSync(settings.localHostsFile, '{"x":1}');
    expect(() => readLocalHostsFile(settings.localHostsFile)).toThrow(/JSON array/);
    fs.rmSync(settings.localHostsFile);
    expect(readLocalHostsFile(settings.localHostsFile)).toEqual([]);
  });
});

describe('front configuration', () => {
  it('names OneCLI as the upstream, holds no credential, and lists only model and local names', () => {
    fs.writeFileSync(settings.localHostsFile, JSON.stringify(['ha.home.lan', 'Unifi.home.lan']));
    const config = onecliFrontConfig(settings);
    expect(config.upstream).toEqual({ proxy: 'http://onecli:10255', ca_cert: '/etc/nanoclaw-front/upstream-ca.pem' });
    expect(config.allowed_hosts).toEqual(expect.arrayContaining(['*.anthropic.com']));
    expect(config.allowed_hosts).not.toContain('ha.home.lan');
    expect(config.local_hosts).toEqual(['ha.home.lan', 'unifi.home.lan']);
    fs.writeFileSync(settings.localHostsFile, JSON.stringify(['*.home.lan']));
    expect(() => onecliFrontConfig(settings)).toThrow(/no wildcard/);
    fs.writeFileSync(settings.localHostsFile, '[]');
    expect(config).not.toHaveProperty('backend');
    expect(config).not.toHaveProperty('summary_command');
    expect(JSON.stringify(config)).not.toMatch(/aoc_|Basic /);
  });

  it('refuses an upstream address that carries a credential or is not plain host:port', () => {
    for (const upstream of ['http://x:tok@onecli:10255', 'https://onecli:10255', 'http://onecli'])
      expect(() => readOnecliFilterSettings({ NANOCLAW_ONECLI_FILTER_UPSTREAM: upstream }, root, {})).toThrow();
    expect(
      readOnecliFilterSettings({ NANOCLAW_ONECLI_FILTER_UPSTREAM: 'http://gw:3128/' }, root, {}).upstreamProxy,
    ).toBe('http://gw:3128');
  });
});

describe('hostMatches (OneCLI 1.45 connect.rs::host_matches)', () => {
  // OneCLI's own test cases, connect.rs `host_matches` tests.
  it('matches exactly what OneCLI matches', () => {
    const yes: Array<[string, string]> = [
      ['api.anthropic.com', 'api.anthropic.com'],
      ['api.example.com', '*.example.com'],
      ['sub.example.com', '*.example.com'],
      ['s3.us-east-1.amazonaws.com', 's3.*.amazonaws.com'],
      ['s3.eu-west-2.amazonaws.com', 's3.*.amazonaws.com'],
      ['iam.amazonaws.com', 'iam.amazonaws.com'],
      ['API.GitHub.com', 'api.github.com'],
      ['Api.Example.com', '*.example.com'],
      ['S3.US-EAST-1.AmazonAWS.com', 's3.*.amazonaws.com'],
      ['anything.at.all', '*'],
      ['api.example.com', 'api.*'],
      ['ab', 'a*b'],
    ];
    const no: Array<[string, string]> = [
      ['api.anthropic.com', 'other.com'],
      ['example.com', '*.example.com'],
      ['api.other.com', '*.example.com'],
      ['notexample.com', '*.example.com'],
      ['s3.amazonaws.com', 's3.*.amazonaws.com'],
      ['s3.amazonaws.com', 'iam.amazonaws.com'],
      ['a', 'a*a'],
      ['example.com', '.example.com'],
    ];
    for (const [host, pattern] of yes) expect(hostMatches(host, pattern), `${host} ~ ${pattern}`).toBe(true);
    for (const [host, pattern] of no) expect(hostMatches(host, pattern), `${host} ~ ${pattern}`).toBe(false);
  });

  it('reads any shape OneCLI would not match as a host pattern as `*`', () => {
    for (const pattern of [
      '',
      '*.*.example.com',
      'api.example.com:443',
      'https://api.example.com',
      ' api.example.com',
      'ex ample.com',
      'bücher.de',
    ])
      expect(hostMatches('en.wikipedia.org', pattern), pattern).toBe(true);
  });

  it('expands secrets by type like secret_host_patterns, and an unknown type to `*`', () => {
    expect(secretHostPatterns('generic', 'internal.example.com')).toEqual(['internal.example.com']);
    expect(secretHostPatterns('anthropic', 'api.anthropic.com')).toEqual(['api.anthropic.com']);
    expect(secretHostPatterns('openai', 'api.openai.com')).toEqual([
      'api.openai.com',
      'chatgpt.com',
      '*.chatgpt.com',
      '*.openai.com',
    ]);
    expect(secretHostPatterns('openai', 'chatgpt.com')).toEqual([
      'chatgpt.com',
      'api.openai.com',
      '*.chatgpt.com',
      '*.openai.com',
    ]);
    expect(secretHostPatterns('a-newer-type', 'x.example.com')).toEqual(['*']);
    expect(secretHostPatterns(undefined, 'x.example.com')).toEqual(['*']);
  });
});

describe('onecliCredentialScope (research mode)', () => {
  const api = (data: Record<string, unknown>) => async (apiPath: string) => {
    if (!(apiPath in data)) throw new Error(`unexpected ${apiPath}`);
    const value = data[apiPath];
    if (value instanceof Error) throw value;
    return value;
  };
  const empty = { '/v1/secrets': [], '/v1/apps': [{ id: 'gmail', connections: [] }], '/v1/vaults': [] };

  it('counts every host a OneCLI app can inject on, connected or not, without asking OneCLI', async () => {
    const scope = onecliCredentialScope(async () => {
      throw new Error('OneCLI is down');
    });
    for (const host of [
      'gmail.googleapis.com',
      'API.GitHub.com:443',
      'www.googleapis.com.',
      's3.eu-west-1.amazonaws.com',
    ])
      expect(await scope({ host })).toBe('credential');
  });

  it('counts stored secrets by host pattern, and says none only for a host nothing covers', async () => {
    const scope = onecliCredentialScope(
      api({
        ...empty,
        '/v1/secrets': [
          { type: 'generic', hostPattern: 'unifi.home.lan' },
          { type: 'generic', hostPattern: '*.internal.example.com' },
          { type: 'generic', hostPattern: 's3.*.amazonaws.example' },
          { type: 'anthropic', hostPattern: 'api.anthropic.com' },
          { type: 'openai', hostPattern: 'api.openai.com' },
        ],
      }),
    );
    expect(await scope({ host: 'unifi.home.lan' })).toBe('credential');
    expect(await scope({ host: 'a.internal.example.com:443' })).toBe('credential');
    expect(await scope({ host: 'internal.example.com' })).toBe('none');
    expect(await scope({ host: 's3.eu-west-1.amazonaws.example' })).toBe('credential');
    expect(await scope({ host: 'api.anthropic.com' })).toBe('credential');
    // An openai secret covers ChatGPT too, as OneCLI injects it there.
    expect(await scope({ host: 'chatgpt.com' })).toBe('credential');
    expect(await scope({ host: 'files.oaiusercontent.chatgpt.com' })).toBe('credential');
    expect(await scope({ host: 'en.wikipedia.org' })).toBe('none');
  });

  it('counts every host when a secret has no pattern, a vault is connected, or an app is unknown', async () => {
    for (const data of [
      { ...empty, '/v1/secrets': [{ name: 'anywhere' }] },
      { ...empty, '/v1/secrets': [{ type: 'generic', hostPattern: '*.*.odd.example' }] },
      { ...empty, '/v1/secrets': [{ type: 'a-newer-type', hostPattern: 'only.example.com' }] },
      { ...empty, '/v1/vaults': [{ id: 'bitwarden' }] },
      { ...empty, '/v1/apps': [{ id: 'gmail' }, { id: 'app-from-a-newer-onecli' }] },
    ])
      expect(await onecliCredentialScope(api(data))({ host: 'en.wikipedia.org' })).toBe('credential');
  });

  it('ignores catalog apps nobody connected, but not a connected unknown app', async () => {
    const catalog = [
      { id: 'gmail', connections: [{ id: 'c1' }], connection: { id: 'c1' } },
      { id: 'notion', connections: [], connection: null },
      { id: 'app-from-a-newer-onecli', connections: [], connection: null },
    ];
    expect(await onecliCredentialScope(api({ ...empty, '/v1/apps': catalog }))({ host: 'en.wikipedia.org' })).toBe(
      'none',
    );
    const connectedUnknown = [...catalog, { id: 'another-new-app', connections: [{ id: 'c2' }], connection: null }];
    expect(
      await onecliCredentialScope(api({ ...empty, '/v1/apps': connectedUnknown }))({ host: 'en.wikipedia.org' }),
    ).toBe('credential');
  });

  it('throws when OneCLI cannot be asked or answers something else, which callers read as credentialed', async () => {
    await expect(
      onecliCredentialScope(api({ ...empty, '/v1/apps': new Error('503') }))({ host: 'en.wikipedia.org' }),
    ).rejects.toThrow();
    await expect(
      onecliCredentialScope(api({ ...empty, '/v1/secrets': { error: 'nope' } }))({ host: 'en.wikipedia.org' }),
    ).rejects.toThrow();
  });

  it('asks OneCLI at most once per half minute', async () => {
    let calls = 0;
    let time = 1_000_000;
    const scope = onecliCredentialScope(
      async (apiPath) => {
        calls++;
        return api(empty)(apiPath);
      },
      () => time,
    );
    await scope({ host: 'a.example.org' });
    await scope({ host: 'b.example.org' });
    expect(calls).toBe(3);
    time += 31_000;
    await scope({ host: 'a.example.org' });
    expect(calls).toBe(6);
  });
});
