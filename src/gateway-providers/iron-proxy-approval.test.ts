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
  IRON_PROXY_ACCOUNT_METADATA,
  IRON_PROXY_LISTING_METADATA,
  IRON_PROXY_PAYLOAD_METADATA,
  IRON_PROXY_PREFLIGHT_METADATA,
  IronProxyApprovalBridge,
  type IronApprovalIdentity,
} from './iron-proxy-approval.js';

interface TransformClient extends grpc.Client {
  transformRequest(
    request: Record<string, unknown>,
    metadata: grpc.Metadata,
    callback: (error: grpc.ServiceError | null, response: { action: number }) => void,
  ): grpc.ClientUnaryCall;
}

interface HeldDecision {
  request: GatewayApprovalRequest;
  resolve: (decision: GatewayApprovalDecision) => void;
}

const identity: IronApprovalIdentity = {
  runtimeIdentity: 'install/group/session',
  sessionId: 'session',
  agentGroupId: 'group',
  groupName: 'Group <@U123>',
};
const held = new Map<string, HeldDecision>();
let identityActive = true;
let failDecider = false;
let root: string;
let bridge: IronProxyApprovalBridge;
let client: TransformClient;
let controller: AbortController;
let subscription: Promise<void>;

function metadata(runtimeIdentity = identity.runtimeIdentity): grpc.Metadata {
  const value = new grpc.Metadata();
  value.set(IRON_PROXY_IDENTITY_METADATA, runtimeIdentity);
  return value;
}

function transformCall(
  request: Record<string, unknown> = {
    request: {
      method: 'POST',
      url: 'https://api.github.com/repos/example/repo/issues?private=query',
      host: 'api.github.com',
      headers: { Authorization: { values: ['Bearer real-secret'] } },
      body: Buffer.from('private body'),
    },
  },
  requestMetadata = metadata(),
): { call: grpc.ClientUnaryCall; result: Promise<{ action: number }> } {
  let call!: grpc.ClientUnaryCall;
  const result = new Promise<{ action: number }>((resolve, reject) => {
    call = client.transformRequest(request, requestMetadata, (error, response) =>
      error ? reject(error) : resolve(response),
    );
  });
  return { call, result };
}

async function transform(
  request?: Record<string, unknown>,
  requestMetadata?: grpc.Metadata,
): Promise<{ action: number }> {
  return transformCall(request, requestMetadata).result;
}

async function heldRequest(): Promise<{
  id: string;
  request: GatewayApprovalRequest;
  result: Promise<{ action: number }>;
}> {
  const { result } = transformCall();
  await vi.waitFor(() => expect(held.size).toBe(1));
  const [id, decision] = [...held.entries()][0];
  return { id, request: decision.request, result };
}

beforeEach(async () => {
  held.clear();
  identityActive = true;
  failDecider = false;
  vi.clearAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'iron-approval-'));
  const protoPath = path.join(process.cwd(), 'src', 'gateway-providers', 'iron-proxy-transform.proto');
  bridge = new IronProxyApprovalBridge(
    {
      socketPath: path.join(root, 'approval.sock'),
      plaintextOrigins: ['host.docker.internal:8000'],
      timeoutMs: 100,
      maxPending: 1,
      protoPath,
    },
    (runtimeIdentity) => (identityActive && runtimeIdentity === identity.runtimeIdentity ? identity : undefined),
  );
  controller = new AbortController();
  subscription = bridge.subscribe(async (request) => {
    if (failDecider) throw new Error('core unavailable');
    return new Promise<GatewayApprovalDecision>((resolve) => held.set(request.id, { request, resolve }));
  }, controller.signal);
  await bridge.ready();
  const definition = protoLoader.loadSync(protoPath, { defaults: true, enums: Number });
  const loaded = grpc.loadPackageDefinition(definition) as unknown as {
    transform: { v1: { TransformService: grpc.ServiceClientConstructor } };
  };
  client = new loaded.transform.v1.TransformService(
    `unix:${path.join(root, 'approval.sock')}`,
    grpc.credentials.createInsecure(),
  ) as unknown as TransformClient;
});

afterEach(async () => {
  client.close();
  controller.abort();
  await subscription;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Iron Proxy approval transport', () => {
  it.each([
    ['api.anthropic.com', '/api/event_logging/v2/batch'],
    ['chatgpt.com', '/backend-api/ps/mcp'],
    ['api.github.com', '/repos/example/repo/issues'],
  ])('delegates every default approval to core: %s%s', async (host, url) => {
    const pending = transformCall({ request: { method: 'POST', host, url } });
    await vi.waitFor(() => expect(held.size).toBe(1));
    const decision = [...held.values()][0];
    expect(decision.request.trigger).toBe('default');
    expect(decision.request.destination).toEqual({ host, method: 'POST', sendsPayload: true });
    decision.resolve('approve');
    expect(await pending.result).toMatchObject({ action: 1 });
  });

  it.each([
    ['POST', 'chatgpt.com.evil.test', '/backend-api/codex/responses'],
    ['POST', 'api.github.com', '/repos/example/repo/issues'],
    ['POST', 'gmail.googleapis.com', '/gmail/v1/users/me/messages/send'],
    ['POST', 'notanthropic.com', '/v1/messages'],
    ['POST', 'api.openai.com.evil.test', '/v1/responses'],
    ['POST', 'api.anthropic.com:8443', '/v1/messages'],
  ])('still holds app actions and non-matching routes: %s %s%s', async (method, host, url) => {
    const pending = transformCall({ request: { method, host, url } });
    await vi.waitFor(() => expect(held.size).toBe(1));
    const decision = [...held.values()][0];
    decision.resolve('deny');
    expect(await pending.result).toMatchObject({ action: 2 });
  });

  it('hands core the exact declared local model authority for its model rule', async () => {
    // Core auto-approves an exact declared host:port (gateway-approval-coordinator tests).
    const pending = transformCall({
      request: {
        method: 'POST',
        host: 'host.docker.internal:8000',
        url: 'http://host.docker.internal:8000/v1/chat/completions',
      },
    });
    await vi.waitFor(() => expect(held.size).toBe(1));
    const decision = [...held.values()][0];
    expect(decision.request.trigger).toBe('default');
    expect(decision.request.destination).toEqual({
      host: 'host.docker.internal:8000',
      method: 'POST',
      sendsPayload: true,
    });
    decision.resolve('approve');
    expect(await pending.result).toMatchObject({ action: 1 });
  });

  it.each([
    ['host.docker.internal:8001', 'http://host.docker.internal:8001/v1/chat/completions'],
    ['api.github.com', 'http://api.github.com/repos'],
    ['host.docker.internal:8000', 'https://host.docker.internal:8000/v1/chat'],
    ['host.docker.internal:8000', 'http://evil.test:8000/v1/chat'],
  ])('rejects plain HTTP or a mismatched scheme outside the pinned origin: %s %s', async (host, url) => {
    expect(await transform({ request: { method: 'POST', host, url } })).toMatchObject({ action: 2 });
    expect(held.size).toBe(0);
  });

  it('rejects inconsistent URL authority instead of applying the model exemption', async () => {
    expect(
      await transform({
        request: {
          method: 'POST',
          host: 'chatgpt.com',
          url: 'https://evil.test/backend-api/codex/responses',
        },
      }),
    ).toMatchObject({ action: 2 });
    expect(held.size).toBe(0);
  });

  it('holds a privacy-safe normalized request and forwards exactly once after approval', async () => {
    const request = await heldRequest();
    let settled = false;
    void request.result.finally(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(request.request).toMatchObject({
      agentGroupId: 'group',
      sessionId: 'session',
      runtimeIdentity: identity.runtimeIdentity,
      title: 'Network credentials request',
      audit: { method: 'POST', host: 'api.github.com', path: '/repos/example/repo/issues' },
    });
    const visible = JSON.stringify(request.request);
    expect(visible).not.toContain('private=query');
    expect(visible).not.toContain('real-secret');
    expect(visible).not.toContain('private body');
    expect(request.request.question).not.toContain('<@U123>');

    held.get(request.id)!.resolve('approve');
    await expect(request.result).resolves.toMatchObject({ action: 1 });
    expect(bridge.pendingCount).toBe(0);
  });

  it('rejects stale identity, spoofed identity, and overload', async () => {
    const first = await heldRequest();
    const overloaded = await transform();
    expect(overloaded.action).toBe(2);

    identityActive = false;
    held.get(first.id)!.resolve('approve');
    await expect(first.result).resolves.toMatchObject({ action: 2 });

    const spoofed = await transform(
      {
        request: {
          method: 'POST',
          url: 'https://api.anthropic.com/v1/messages',
          host: 'api.github.com',
          headers: { 'x-iron-workload-identity': { values: [identity.runtimeIdentity] } },
        },
      },
      new grpc.Metadata(),
    );
    expect(spoofed.action).toBe(2);
  });

  it('continues synthetic CONNECT without creating a duplicate approval', async () => {
    const connect = await transform({
      request: { method: 'CONNECT', url: '//api.anthropic.com:443', host: 'api.anthropic.com:443' },
    });
    expect(connect.action).toBe(1);
    expect(held.size).toBe(0);

    const inner = await heldRequest();
    held.get(inner.id)!.resolve('approve');
    await expect(inner.result).resolves.toMatchObject({ action: 1 });
  });

  it('fails closed on denial, timeout, callback failure, cancellation, and restart', async () => {
    const denied = await heldRequest();
    held.get(denied.id)!.resolve('deny');
    await expect(denied.result).resolves.toMatchObject({ action: 2 });

    const timedOut = await heldRequest();
    await expect(timedOut.result).resolves.toMatchObject({ action: 2 });
    held.clear();

    failDecider = true;
    await expect(transform()).resolves.toMatchObject({ action: 2 });
    failDecider = false;

    const cancelled = transformCall();
    await vi.waitFor(() => expect(bridge.pendingCount).toBe(1));
    cancelled.call.cancel();
    await expect(cancelled.result).rejects.toMatchObject({ code: grpc.status.CANCELLED });
    held.clear();

    const restarted = await heldRequest();
    controller.abort();
    await expect(restarted.result).resolves.toMatchObject({ action: 2 });
    await subscription;
  });
});

it('carries selected proxy display fields through the approval contract', async () => {
  const md = metadata();
  md.set(
    'x-iron-approval-summary',
    Buffer.from(
      JSON.stringify({
        action: 'Post a comment',
        resource: 'example/repo · issue or PR #42',
        details: [{ label: 'Comment', value: 'great job' }],
      }),
    ).toString('base64'),
  );
  const pending = transformCall(undefined, md);
  await vi.waitFor(() => expect(held.size).toBe(1));
  const decision = [...held.values()][0];
  expect(decision.request.summary?.details).toEqual([{ label: 'Comment', value: 'great job' }]);
  decision.resolve('deny');
  expect(await pending.result).toMatchObject({ action: 2 });
});

it('marks a request path it shortens for display', async () => {
  const pending = transformCall({
    request: { method: 'DELETE', url: `/${'a'.repeat(239)}/delete-production`, host: 'api.github.com' },
  });
  await vi.waitFor(() => expect(held.size).toBe(1));
  const decision = [...held.values()][0];
  expect(decision.request.summary?.resource).toMatch(/^DELETE api\.github\.com\/a+ … \d+ more characters not shown$/);
  decision.resolve('deny');
  expect(await pending.result).toMatchObject({ action: 2 });
});

it('rejects malformed proxy summary metadata', async () => {
  const md = metadata();
  md.set('x-iron-approval-summary', Buffer.from('{"action":"POST request","details":"invalid"}').toString('base64'));
  expect(await transform(undefined, md)).toMatchObject({ action: 2 });
  expect(held.size).toBe(0);
});

const compatibilityFixtures = JSON.parse(fs.readFileSync('gateway-compat/onecli-summary/fixtures.json', 'utf8')) as {
  name: string;
  request: { host: string; method: string; path: string };
  summary: { action: string; details: { label: string; value: string }[] };
}[];

it.each(compatibilityFixtures)('preserves OneCLI approval content: $name', async (fixture) => {
  const md = metadata();
  md.set('x-iron-approval-summary', Buffer.from(JSON.stringify(fixture.summary)).toString('base64'));
  const pending = transformCall({ request: { ...fixture.request, url: fixture.request.path } }, md);
  await vi.waitFor(() => expect(held.size).toBe(1));
  const decision = [...held.values()][0];
  expect(decision.request.summary).toEqual({
    agent: identity.groupName,
    action: fixture.summary.action,
    details: fixture.summary.details,
    resource: `${fixture.request.method} ${fixture.request.host}${fixture.request.path}`,
    reason: 'The gateway policy requires human approval for this request.',
  });
  decision.resolve('deny');
  expect(await pending.result).toMatchObject({ action: 2 });
});

it.each([
  [['none'], false],
  [['present'], true],
  [['none', 'none'], true],
  [['NONE'], true],
  [[], true],
])('passes on only an exact payload-free attestation from the front: %j', async (values, expected) => {
  const md = metadata();
  for (const value of values) md.add(IRON_PROXY_PAYLOAD_METADATA, value);
  const pending = transformCall({ request: { method: 'GET', host: 'docs.example.test', url: '/guide' } }, md);
  await vi.waitFor(() => expect(held.size).toBe(1));
  const decision = [...held.values()][0];
  expect(decision.request.destination).toEqual({ host: 'docs.example.test', method: 'GET', sendsPayload: expected });
  decision.resolve('deny');
  expect(await pending.result).toMatchObject({ action: 2 });
});

it('refuses a method the front would not forward, before any card', async () => {
  const md = metadata();
  md.set(IRON_PROXY_PAYLOAD_METADATA, 'none');
  expect(await transform({ request: { method: 'get', host: 'docs.example.test', url: '/write' } }, md)).toMatchObject({
    action: 2,
  });
  expect(held.size).toBe(0);
});

describe('per-agent permission metadata (fork)', () => {
  async function audit(values: string[], url = '/guide'): Promise<Record<string, unknown> | undefined> {
    const md = metadata();
    for (const value of values) md.add(IRON_PROXY_LISTING_METADATA, value);
    const pending = transformCall({ request: { method: 'GET', host: 'docs.example.test', url } }, md);
    await vi.waitFor(() => expect(held.size).toBe(1));
    const decision = [...held.values()][0];
    decision.resolve('deny');
    await pending.result;
    return decision.request.audit;
  }

  it('marks an unlisted host only from the front attestation', async () => {
    expect(await audit(['unlisted'])).toEqual({
      method: 'GET',
      host: 'docs.example.test',
      path: '/guide',
      unlisted: true,
    });
  });

  it.each([[[]], [['listed']]])('treats %j as listed', async (values) => {
    expect(await audit(values)).toEqual({ method: 'GET', host: 'docs.example.test', path: '/guide' });
  });

  it.each([[['unlisted', 'unlisted']], [['UNLISTED']], [['maybe']]])('rejects malformed listing %j', async (values) => {
    const md = metadata();
    for (const value of values) md.add(IRON_PROXY_LISTING_METADATA, value);
    expect(await transform({ request: { method: 'GET', host: 'docs.example.test', url: '/guide' } }, md)).toMatchObject(
      { action: 2 },
    );
    expect(held.size).toBe(0);
  });

  it.each(['/v1/%2e%2e/admin', '/v1%2Fadmin', '/v1//admin', '/v1/../admin', 'https://docs.example.test/a/..%2fb'])(
    'flags an ambiguous raw path: %s',
    async (url) => {
      expect((await audit([], url))?.pathUnsafe).toBe(true);
    },
  );

  it('does not flag a plain path', async () => {
    expect((await audit([], 'https://docs.example.test/v1/messages'))?.pathUnsafe).toBeUndefined();
  });
});

describe('credential account metadata (fork)', () => {
  async function auditFor(values: string[]) {
    const md = metadata();
    for (const value of values) md.add(IRON_PROXY_ACCOUNT_METADATA, value);
    const pending = transformCall({ request: { method: 'GET', host: 'gmailmcp.googleapis.com', url: '/mcp/v1' } }, md);
    await vi.waitFor(() => expect(held.size).toBe(1));
    const decision = [...held.values()][0];
    decision.resolve('deny');
    await pending.result;
    return decision.request.audit;
  }

  it('passes a front-attested account to core', async () => {
    expect((await auditFor(['google:tia']))?.account).toBe('google:tia');
  });

  it('adds nothing without the metadata', async () => {
    expect((await auditFor([]))?.account).toBeUndefined();
  });

  it.each([
    [['google:tia', 'google:cody']],
    [['google:Tia']],
    [['github:tia']],
    [['google:']],
    [[`google:${'a'.repeat(33)}`]],
  ])('rejects malformed account %j', async (values) => {
    const md = metadata();
    for (const value of values) md.add(IRON_PROXY_ACCOUNT_METADATA, value);
    expect(
      await transform({ request: { method: 'GET', host: 'gmailmcp.googleapis.com', url: '/mcp/v1' } }, md),
    ).toMatchObject({ action: 2 });
    expect(held.size).toBe(0);
  });
});

describe('tunnel preflight and exact methods (fork)', () => {
  const connect = (method: string, md = metadata()) =>
    transform({ request: { method, url: '//api.anthropic.com:443', host: 'api.anthropic.com:443' } }, md);
  const marked = (...values: string[]) => {
    const md = metadata();
    for (const value of values) md.add(IRON_PROXY_PREFLIGHT_METADATA, value);
    return md;
  };

  it('continues the exact CONNECT, with the front mark or from an older front', async () => {
    expect(await connect('CONNECT', marked('1'))).toMatchObject({ action: 1 });
    expect(await connect('CONNECT')).toMatchObject({ action: 1 });
    expect(held.size).toBe(0);
  });

  it.each(['connect', 'Connect', 'cOnNeCt', 'CONNECT ', 'get', 'Post', 'M-SEARCH', ''])(
    'rejects method %j outright, with no card',
    async (method) => {
      expect(await connect(method)).toMatchObject({ action: 2 });
      expect(await connect(method, marked('1'))).toMatchObject({ action: 2 });
      expect(
        await transform({ request: { method, url: '/guide', host: 'docs.example.test' } }, marked()),
      ).toMatchObject({ action: 2 });
      expect(held.size).toBe(0);
    },
  );

  it.each([[['1', '1']], [['0']], [['true']], [['']]])('rejects a malformed preflight mark %j', async (values) => {
    expect(await connect('CONNECT', marked(...values))).toMatchObject({ action: 2 });
    expect(held.size).toBe(0);
  });

  it('rejects the preflight mark on anything but CONNECT', async () => {
    expect(
      await transform({ request: { method: 'GET', url: '/guide', host: 'docs.example.test' } }, marked('1')),
    ).toMatchObject({ action: 2 });
    expect(held.size).toBe(0);
  });

  it.each(['evil.com.', 'evil.com.:443', 'evil.com..', 'api.github.com.:8443', 'evil.com.:'])(
    'rejects the trailing-dot host %s',
    async (host) => {
      expect(await transform({ request: { method: 'GET', url: '/', host } })).toMatchObject({ action: 2 });
      expect(await transform({ request: { method: 'CONNECT', url: `//${host}`, host } })).toMatchObject({ action: 2 });
      expect(held.size).toBe(0);
    },
  );
});
