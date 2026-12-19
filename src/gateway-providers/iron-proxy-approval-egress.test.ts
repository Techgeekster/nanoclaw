/**
 * Fork: the approval bridge in egress-only mode (FORK-README "Egress filter in
 * front of OneCLI"). It decides network access for the front that sits before
 * OneCLI, and hands the front each agent's upstream credential with an approval.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GatewayApprovalDecision, GatewayApprovalRequest } from './gateway-provider-registry.js';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import {
  IRON_PROXY_IDENTITY_METADATA,
  IRON_PROXY_LISTING_METADATA,
  IRON_PROXY_PREFLIGHT_METADATA,
  IronProxyApprovalBridge,
  UPSTREAM_BROWSER_PROXY_AUTHORIZATION_METADATA,
  UPSTREAM_PROXY_AUTHORIZATION_METADATA,
  type IronApprovalIdentity,
} from './iron-proxy-approval.js';

interface TransformClient extends grpc.Client {
  transformRequest(
    request: Record<string, unknown>,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: { action: number }) => void,
  ): grpc.ClientUnaryCall;
}

const CONTINUE = 1;
const REJECT = 2;
const TOKEN = `Basic ${Buffer.from('x:aoc_agent-token').toString('base64')}`;

let leases: Map<string, IronApprovalIdentity>;
let seen: GatewayApprovalRequest[];
let answer: (request: GatewayApprovalRequest) => Promise<GatewayApprovalDecision>;
let root: string;
let client: TransformClient;
let controller: AbortController;
let subscription: Promise<void>;

function lease(session: string, upstreamProxyAuthorization?: string): IronApprovalIdentity {
  return {
    runtimeIdentity: `install/group/${session}`,
    sessionId: session,
    agentGroupId: 'group',
    groupName: 'Group',
    ...(upstreamProxyAuthorization === undefined ? {} : { upstreamProxyAuthorization }),
  };
}

/** One call to the bridge: the action, and the upstream credential metadata it returned (raw values). */
function ask(
  session: string,
  options: { method?: string; host?: string; extra?: Record<string, string> } = {},
): Promise<{ action: number; upstream: string[]; browser: string[] }> {
  const metadata = new grpc.Metadata();
  metadata.set(IRON_PROXY_IDENTITY_METADATA, `install/group/${session}`);
  for (const [key, value] of Object.entries(options.extra ?? {})) metadata.set(key, value);
  const host = options.host ?? 'example.org';
  return new Promise((resolve, reject) => {
    let upstream: string[] = [];
    let browser: string[] = [];
    const call = client.transformRequest(
      { request: { method: options.method ?? 'GET', url: `https://${host}/page`, host } },
      metadata,
      (error, response) => (error ? reject(error) : resolve({ action: response.action, upstream, browser })),
    );
    call.on('metadata', (reply: grpc.Metadata) => {
      upstream = reply.get(UPSTREAM_PROXY_AUTHORIZATION_METADATA).map(String);
      browser = reply.get(UPSTREAM_BROWSER_PROXY_AUTHORIZATION_METADATA).map(String);
    });
  });
}

const decoded = (values: string[]) => values.map((value) => Buffer.from(value, 'base64').toString('latin1'));

beforeEach(async () => {
  leases = new Map([['install/group/a', lease('a', TOKEN)]]);
  seen = [];
  answer = async () => 'approve';
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'egress-bridge-'));
  const protoPath = path.join(process.cwd(), 'src', 'gateway-providers', 'iron-proxy-transform.proto');
  const bridge = new IronProxyApprovalBridge(
    { socketPath: path.join(root, 'approval.sock'), timeoutMs: 500, maxPending: 4, protoPath, egressOnly: true },
    (runtimeIdentity) => leases.get(runtimeIdentity),
  );
  controller = new AbortController();
  subscription = bridge.subscribe(async (request) => {
    seen.push(request);
    return answer(request);
  }, controller.signal);
  await bridge.ready();
  const loaded = grpc.loadPackageDefinition(
    protoLoader.loadSync(protoPath, { defaults: true, enums: Number, longs: String, oneofs: true }),
  ) as unknown as {
    transform: { v1: { TransformService: new (address: string, creds: grpc.ChannelCredentials) => TransformClient } };
  };
  client = new loaded.transform.v1.TransformService(
    `unix:${path.join(root, 'approval.sock')}`,
    grpc.credentials.createInsecure(),
  );
});

afterEach(async () => {
  client.close();
  controller.abort();
  await subscription;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('egress-only approval bridge', () => {
  it('returns the session’s own upstream credential with an approval, and only then', async () => {
    leases.set('install/group/b', lease('b', 'Basic other-agent'));
    const a = await ask('a');
    const b = await ask('b');
    expect(a.action).toBe(CONTINUE);
    expect(decoded(a.upstream)).toEqual([TOKEN]);
    expect(decoded(b.upstream)).toEqual(['Basic other-agent']);

    answer = async () => 'deny';
    const denied = await ask('a');
    expect(denied.action).toBe(REJECT);
    expect(denied.upstream).toEqual([]);
  });

  it('never names a credential on the tunnel preflight, which nobody decides', async () => {
    const preflight = await ask('a', { method: 'CONNECT', extra: { [IRON_PROXY_PREFLIGHT_METADATA]: '1' } });
    expect(preflight.action).toBe(CONTINUE);
    expect(preflight.upstream).toEqual([]);
    expect(seen).toHaveLength(0);
  });

  it('refuses a session with no usable upstream credential before anyone is asked', async () => {
    for (const [session, value] of [
      ['none', undefined],
      ['empty', ''],
      ['newline', 'Basic abc\r\nX-Injected: 1'],
      ['unicode', 'Basic tökén'],
      ['huge', `Basic ${'a'.repeat(5000)}`],
    ] as const) {
      leases.set(`install/group/${session}`, lease(session, value));
      const result = await ask(session);
      expect(result.action, session).toBe(REJECT);
      expect(result.upstream, session).toEqual([]);
    }
    expect(seen).toHaveLength(0);
    // An identity with no lease at all (ended or never issued) is unknown.
    expect((await ask('gone')).action).toBe(REJECT);
  });

  it('revokes with the lease: a session that ends while a card is open gets neither approval nor credential', async () => {
    let release!: (decision: GatewayApprovalDecision) => void;
    answer = () => new Promise((resolve) => (release = resolve));
    const pending = ask('a');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    leases.delete('install/group/a');
    release('approve');
    const result = await pending;
    expect(result.action).toBe(REJECT);
    expect(result.upstream).toEqual([]);
  });

  it('uses the credential of the lease live at decision time, not the one from when the card opened', async () => {
    let release!: (decision: GatewayApprovalDecision) => void;
    answer = () => new Promise((resolve) => (release = resolve));
    const pending = ask('a');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    leases.set('install/group/a', lease('a', 'Basic rotated'));
    release('approve');
    expect(decoded((await pending).upstream)).toEqual(['Basic rotated']);
  });

  it('holds every host to the agent’s own list, whatever the front’s list says, as a network request', async () => {
    await ask('a', { host: 'ha.home.lan', extra: { [IRON_PROXY_LISTING_METADATA]: 'listed' } });
    await ask('a', { host: 'example.org', extra: { [IRON_PROXY_LISTING_METADATA]: 'unlisted' } });
    await ask('a', { host: 'old-front.example.org' });
    expect(seen.map((request) => request.audit?.unlisted)).toEqual([true, true, true]);
    expect(seen[0]).toMatchObject({
      trigger: 'default',
      title: 'Network access request',
      destination: { host: 'ha.home.lan', method: 'GET' },
      sessionId: 'a',
    });
    expect(seen[0].summary?.reason).toContain('site list');
    // Nothing about credentials or request contents reaches the card.
    expect(JSON.stringify(seen)).not.toContain('aoc_agent-token');
    expect(JSON.stringify(seen)).not.toContain(Buffer.from('x:aoc_agent-token').toString('base64'));
  });

  it('returns the session’s browser identity beside its own, only with an approval, and never another session’s', async () => {
    leases.set('install/group/a', { ...lease('a', TOKEN), upstreamBrowserProxyAuthorization: 'Basic browser-a' });
    leases.set('install/group/b', {
      ...lease('b', 'Basic other-agent'),
      upstreamBrowserProxyAuthorization: 'Basic browser-b',
    });
    const a = await ask('a');
    const b = await ask('b');
    expect(decoded(a.upstream)).toEqual([TOKEN]);
    expect(decoded(a.browser)).toEqual(['Basic browser-a']);
    expect(decoded(b.browser)).toEqual(['Basic browser-b']);

    answer = async () => 'deny';
    const denied = await ask('a');
    expect(denied.action).toBe(REJECT);
    expect(denied.browser).toEqual([]);
    const preflight = await ask('a', { method: 'CONNECT', extra: { [IRON_PROXY_PREFLIGHT_METADATA]: '1' } });
    expect(preflight.browser).toEqual([]);
  });

  it('sends no browser identity when the session has none, or a malformed one, or its own token again', async () => {
    const none = await ask('a');
    expect(none.action).toBe(CONTINUE);
    expect(decoded(none.upstream)).toEqual([TOKEN]);
    expect(none.browser).toEqual([]);
    for (const bad of ['Basic a\r\nX: 1', 'x'.repeat(5000), TOKEN]) {
      leases.set('install/group/a', { ...lease('a', TOKEN), upstreamBrowserProxyAuthorization: bad });
      const result = await ask('a');
      expect(result.action).toBe(CONTINUE);
      expect(result.browser).toEqual([]);
    }
  });

  it('drops the browser identity with the lease, like the agent’s own', async () => {
    leases.set('install/group/a', { ...lease('a', TOKEN), upstreamBrowserProxyAuthorization: 'Basic browser-a' });
    let release!: (decision: GatewayApprovalDecision) => void;
    answer = () => new Promise((resolve) => (release = resolve));
    const pending = ask('a');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    leases.delete('install/group/a');
    release('approve');
    const result = await pending;
    expect(result.action).toBe(REJECT);
    expect(result.browser).toEqual([]);
  });

  it('refuses a body summary: this mode never reads request bodies', async () => {
    const summary = Buffer.from(JSON.stringify({ action: 'Send email' })).toString('base64');
    const result = await ask('a', { extra: { 'x-iron-approval-summary': summary } });
    expect(result.action).toBe(REJECT);
    expect(seen).toHaveLength(0);
  });
});

describe('credential mode is unchanged', () => {
  it('sends no upstream credential and keeps the front’s listing when egressOnly is off', async () => {
    client.close();
    controller.abort();
    await subscription;
    const socketPath = path.join(root, 'iron.sock');
    const protoPath = path.join(process.cwd(), 'src', 'gateway-providers', 'iron-proxy-transform.proto');
    const bridge = new IronProxyApprovalBridge(
      { socketPath, timeoutMs: 500, maxPending: 4, protoPath },
      (runtimeIdentity) => leases.get(runtimeIdentity),
    );
    controller = new AbortController();
    subscription = bridge.subscribe(async (request) => {
      seen.push(request);
      return 'approve';
    }, controller.signal);
    await bridge.ready();
    const loaded = grpc.loadPackageDefinition(
      protoLoader.loadSync(protoPath, { defaults: true, enums: Number, longs: String, oneofs: true }),
    ) as unknown as {
      transform: { v1: { TransformService: new (address: string, creds: grpc.ChannelCredentials) => TransformClient } };
    };
    client = new loaded.transform.v1.TransformService(`unix:${socketPath}`, grpc.credentials.createInsecure());

    const result = await ask('a', { extra: { [IRON_PROXY_LISTING_METADATA]: 'listed' } });
    expect(result.action).toBe(CONTINUE);
    expect(result.upstream).toEqual([]);
    expect(seen[0].audit?.unlisted).toBeUndefined();
    expect(seen[0].title).toBe('Network credentials request');
  });
});
