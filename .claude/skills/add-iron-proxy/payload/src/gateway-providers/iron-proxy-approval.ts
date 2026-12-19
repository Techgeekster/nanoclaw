import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';

import { log } from '../log.js';
import { gatewayApprovalPresentation } from '../gateway-approval-presentation.js';
import { markedCut, normalizeGatewayApprovalSummary } from '../gateway-approval-summary.js';

import type { GatewayApprovalDecision, GatewayApprovalRequest } from './gateway-provider-registry.js';

export const IRON_PROXY_IDENTITY_METADATA = 'x-iron-workload-identity';
/** Set by the trusted front: "none" means no body and no protocol upgrade. */
export const IRON_PROXY_PAYLOAD_METADATA = 'x-iron-request-payload';
/**
 * Fork (FORK-README "Per-agent network permissions"): set by the trusted front
 * to "unlisted" when the host is not on its allowlist, "listed" otherwise. An
 * older front never forwards an unlisted host, so absence means listed.
 */
export const IRON_PROXY_LISTING_METADATA = 'x-iron-host-listing';
/**
 * Fork: set by the trusted front to "google:<slug>" when the request's only
 * Authorization header is the placeholder `Bearer nc-google-<slug>`, which Iron
 * swaps for that Google account's token. Absent means no account placeholder.
 */
export const IRON_PROXY_ACCOUNT_METADATA = 'x-nanoclaw-credential-account';
/**
 * Fork: set by the trusted front to "1" only on the CONNECT that opens a tunnel,
 * never on a request a client wrote. An older front does not send it.
 */
export const IRON_PROXY_PREFLIGHT_METADATA = 'x-nanoclaw-tunnel-preflight';
/**
 * Fork (FORK-README "Egress filter in front of OneCLI"): reply metadata this
 * bridge sets on an approved request in egress-only mode. Base64 of the exact
 * Proxy-Authorization value the front presents to the upstream credential proxy
 * for this agent. It exists only in this host's memory and on the bridge's own
 * socket: never in the agent's environment, and never in a file the front reads.
 */
export const UPSTREAM_PROXY_AUTHORIZATION_METADATA = 'x-nanoclaw-upstream-proxy-authorization';
/**
 * Fork (FORK-README "Browser identity"): the same for the agent's browser
 * identity, a second upstream identity that holds no credentials. Set beside
 * the main one when the session has it; the front sends browser requests with
 * it and refuses them when it is absent.
 */
export const UPSTREAM_BROWSER_PROXY_AUTHORIZATION_METADATA = 'x-nanoclaw-upstream-browser-proxy-authorization';

const CONTINUE = 1;
const REJECT = 2;

interface TransformRequest {
  method?: string;
  url?: string;
  host?: string;
}

interface TransformRequestMessage {
  request?: TransformRequest;
}

interface TransformReply {
  action: number;
  response?: { statusCode: number; body: Buffer };
}

export interface IronApprovalIdentity {
  runtimeIdentity: string;
  sessionId: string;
  agentGroupId: string;
  groupName: string;
  /**
   * Egress-only mode: the Proxy-Authorization value the upstream credential
   * proxy knows this agent by. Printable ASCII; opaque to the bridge.
   */
  upstreamProxyAuthorization?: string;
  /** Egress-only mode: the same for the agent's credential-free browser identity, when it has one. */
  upstreamBrowserProxyAuthorization?: string;
}

export interface IronApprovalBridgeSettings {
  socketPath: string;
  /** Exact host:port pairs the front forwards over plain HTTP (a keyless local model). */
  plaintextOrigins?: readonly string[];
  timeoutMs: number;
  maxPending: number;
  protoPath?: string;
  tls?: { address: string; ca: string; cert: string; key: string };
  /**
   * Fork: the front sits before another credential gateway (OneCLI) that keeps
   * its own credential approvals and cards. This bridge then decides network
   * access only: every host but a model host is held to the agent's own site
   * list (the front's install-wide list only exempts names from its private-
   * address refusal), request bodies are never summarized, and each approval
   * carries the agent's upstream credential back to the front.
   */
  egressOnly?: boolean;
}

interface PendingTransform {
  identity: string;
  settle: (decision: GatewayApprovalDecision) => void;
}

type IdentityResolver = (runtimeIdentity: string) => IronApprovalIdentity | undefined;
type ApprovalDecider = (request: GatewayApprovalRequest) => Promise<GatewayApprovalDecision>;

function rejection(text = 'Request denied by approval policy'): TransformReply {
  return { action: REJECT, response: { statusCode: 403, body: Buffer.from(text) } };
}

function metadataIdentity(metadata: grpc.Metadata): string | undefined {
  const values = metadata.get(IRON_PROXY_IDENTITY_METADATA);
  return values.length === 1 && typeof values[0] === 'string' && values[0].length <= 512 ? values[0] : undefined;
}

function safeRequest(
  request: TransformRequest | undefined,
  plaintextOrigins: readonly string[],
): { method: string; host: string; path: string; pathUnsafe: boolean } | undefined {
  // Exact, never upper-cased: methods are case-sensitive upstream, and "connect"
  // once passed here as the tunnel preflight (fork). The front refuses these too.
  const method = request?.method ?? '';
  if (!/^[A-Z]{1,16}$/.test(method)) return undefined;
  const host = (request?.host ?? '').slice(0, 253);
  if (!host || /[\0\r\n]/.test(host)) return undefined;
  // "evil.com." reaches evil.com but matches no rule written for it (fork).
  if (/\.(?::\d*)?$/.test(host)) return undefined;
  try {
    // HTTP only for an exact pinned origin; anything else must stay HTTPS.
    const scheme = plaintextOrigins.includes(host.toLowerCase()) ? 'http' : 'https';
    const base = new URL(`${scheme}://${host}`);
    const url = new URL(request?.url || '/', base);
    if (url.origin !== base.origin || url.username || url.password || base.username || base.password) return undefined;
    const requestPath = markedCut(url.pathname, 240) || '/';
    // The URL parser resolves dot segments; path rules judge what was sent.
    const rawPath = (request?.url || '/').replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').split(/[?#]/)[0];
    const pathUnsafe = /\.\.|%2e|%2f|%5c|\/\/|\\/i.test(rawPath);
    return { method, host, path: requestPath, pathUnsafe };
  } catch {
    return undefined;
  }
}

/** Exactly one "listed" or "unlisted", or none at all (an older front: listed). Anything else is malformed. */
function hostListing(metadata: grpc.Metadata): 'listed' | 'unlisted' | undefined {
  const values = metadata.get(IRON_PROXY_LISTING_METADATA);
  if (values.length === 0) return 'listed';
  return values.length === 1 && (values[0] === 'listed' || values[0] === 'unlisted') ? values[0] : undefined;
}

/** Absent: no account. Exactly one "google:<slug>": that account. Anything else is malformed (null). */
function credentialAccount(metadata: grpc.Metadata): string | undefined | null {
  const values = metadata.get(IRON_PROXY_ACCOUNT_METADATA);
  if (values.length === 0) return undefined;
  return values.length === 1 && typeof values[0] === 'string' && /^google:[a-z0-9-]{1,32}$/.test(values[0])
    ? values[0]
    : null;
}

/** Absent: not marked (false). Exactly one "1": the front's tunnel preflight (true). Anything else is malformed (null). */
function tunnelPreflight(metadata: grpc.Metadata): boolean | null {
  const values = metadata.get(IRON_PROXY_PREFLIGHT_METADATA);
  if (values.length === 0) return false;
  return values.length === 1 && values[0] === '1' ? true : null;
}

/** Anything but one exact "none" counts as a payload, so an older front keeps every card. */
function sendsPayload(metadata: grpc.Metadata): boolean {
  const values = metadata.get(IRON_PROXY_PAYLOAD_METADATA);
  return !(values.length === 1 && values[0] === 'none');
}

/** A header value the front will accept: bounded printable ASCII. */
function validUpstreamAuthorization(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && /^[\x20-\x7e]+$/.test(value);
}

function safeDisplay(value: string): string {
  return value.replace(/[<>&`]/g, '_');
}

function serviceDefinition(protoPath: string): grpc.ServiceDefinition {
  const definition = protoLoader.loadSync(protoPath, {
    defaults: true,
    enums: Number,
    longs: String,
    oneofs: true,
  });
  const loaded = grpc.loadPackageDefinition(definition) as unknown as {
    transform: { v1: { TransformService: { service: grpc.ServiceDefinition } } };
  };
  return loaded.transform.v1.TransformService.service;
}

/** Iron's gRPC transport. NanoClaw core owns the human approval workflow. */
export class IronProxyApprovalBridge {
  readonly #pending = new Map<string, PendingTransform>();
  #server: grpc.Server | null = null;
  #ready: Promise<void> | null = null;
  #decide: ApprovalDecider | null = null;

  constructor(
    readonly settings: IronApprovalBridgeSettings,
    private readonly resolveIdentity: IdentityResolver,
  ) {}

  get running(): boolean {
    return this.#server !== null;
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  async ready(): Promise<void> {
    if (!this.#ready) throw new Error('Iron Proxy approval subscription has not started');
    await this.#ready;
    if (!this.#server) throw new Error('Iron Proxy approval bridge is unavailable');
  }

  async subscribe(decide: ApprovalDecider, signal: AbortSignal): Promise<void> {
    if (this.#ready) throw new Error('Iron Proxy approval subscription already started');
    if (signal.aborted) return;
    this.#decide = decide;
    this.#ready = this.#start();
    await this.#ready;
    if (signal.aborted) {
      await this.#stop();
      return;
    }
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    await this.#stop();
  }

  cancelIdentity(runtimeIdentity: string): void {
    for (const state of this.#pending.values()) {
      if (state.identity === runtimeIdentity) state.settle('deny');
    }
  }

  async #start(): Promise<void> {
    fs.mkdirSync(path.dirname(this.settings.socketPath), { recursive: true, mode: 0o700 });
    if (!this.settings.tls) fs.rmSync(this.settings.socketPath, { force: true });
    const server = new grpc.Server({
      'grpc.max_receive_message_length': 1024 * 1024,
      'grpc.max_send_message_length': 64 * 1024,
    });
    const transformRequest: grpc.handleUnaryCall<TransformRequestMessage, TransformReply> = (call, callback) => {
      void this.#transformRequest(call).then(
        (reply) => callback(null, reply),
        (err) => {
          log.error('Iron Proxy approval transform failed closed', { err });
          callback(null, rejection('Approval bridge failed'));
        },
      );
    };
    const transformResponse: grpc.handleUnaryCall<TransformRequestMessage, TransformReply> = (call, callback) => {
      const identity = metadataIdentity(call.metadata);
      callback(null, identity && this.resolveIdentity(identity) ? { action: CONTINUE } : rejection());
    };
    server.addService(
      serviceDefinition(
        this.settings.protoPath ?? path.join(process.cwd(), 'src', 'gateway-providers', 'iron-proxy-transform.proto'),
      ),
      {
        TransformRequest: transformRequest,
        transformRequest,
        TransformResponse: transformResponse,
        transformResponse,
      },
    );
    const tls = this.settings.tls;
    const credentials = tls
      ? grpc.ServerCredentials.createSsl(
          fs.readFileSync(tls.ca),
          [{ private_key: fs.readFileSync(tls.key), cert_chain: fs.readFileSync(tls.cert) }],
          true,
        )
      : grpc.ServerCredentials.createInsecure();
    await new Promise<void>((resolve, reject) => {
      server.bindAsync(tls?.address ?? `unix:${this.settings.socketPath}`, credentials, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    if (!tls) fs.chmodSync(this.settings.socketPath, 0o600);
    this.#server = server;
    log.info('Iron Proxy approval bridge started', {
      address: tls?.address ?? this.settings.socketPath,
      mutualTls: !!tls,
    });
  }

  async #stop(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    for (const state of [...this.#pending.values()]) state.settle('deny');
    if (server) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          server.forceShutdown();
          resolve();
        }, 5_000);
        server.tryShutdown(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    this.#decide = null;
    this.#ready = null;
    if (!this.settings.tls) fs.rmSync(this.settings.socketPath, { force: true });
  }

  async #transformRequest(
    call: grpc.ServerUnaryCall<TransformRequestMessage, TransformReply>,
  ): Promise<TransformReply> {
    if (!this.#server || !this.#decide) return rejection('Approval bridge unavailable');
    const runtimeIdentity = metadataIdentity(call.metadata);
    const identity = runtimeIdentity ? this.resolveIdentity(runtimeIdentity) : undefined;
    if (!runtimeIdentity || !identity) return rejection('Unknown workload identity');

    const request = safeRequest(call.request.request, this.settings.plaintextOrigins ?? []);
    if (!request) return rejection('Invalid request metadata');
    // The front asks once with a synthetic CONNECT before MITM. The inner HTTP
    // request is the only approval point; Iron itself closes non-HTTP/TLS tunnel
    // payloads. Only that exact method passes unasked, and the front's preflight
    // mark may accompany nothing else. An older front sends no mark, and refuses
    // an inner "CONNECT" itself.
    const preflight = tunnelPreflight(call.metadata);
    if (preflight === null || (preflight && request.method !== 'CONNECT')) return rejection('Invalid tunnel preflight');
    if (request.method === 'CONNECT') return { action: CONTINUE };
    const listing = hostListing(call.metadata);
    if (!listing) return rejection('Invalid host listing');
    const account = credentialAccount(call.metadata);
    if (account === null) return rejection('Invalid credential account');
    const egressOnly = this.settings.egressOnly === true;
    // Without a credential the upstream proxy would not know the agent; refuse
    // before anyone is asked.
    if (egressOnly && !validUpstreamAuthorization(identity.upstreamProxyAuthorization))
      return rejection('No upstream credential for this session');
    if (this.#pending.size >= this.settings.maxPending) return rejection('Approval queue is full');

    const id = `iron-${randomBytes(10).toString('hex')}`;
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + this.settings.timeoutMs);
    const approval: GatewayApprovalRequest = {
      id,
      trigger: 'default',
      destination: { host: request.host, method: request.method, sendsPayload: sendsPayload(call.metadata) },
      agentGroupId: identity.agentGroupId,
      sessionId: identity.sessionId,
      runtimeIdentity: identity.runtimeIdentity,
      createdAt: createdAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      summary: {
        agent: markedCut(identity.groupName, 120),
        action: ['GET', 'HEAD'].includes(request.method)
          ? 'Read from an external service'
          : 'Send a request that may change external data',
        resource: markedCut(`${request.method} ${request.host}${request.path}`, 600),
        reason: egressOnly
          ? "This site is not on the agent's site list."
          : 'No automatic approval rule covers this request. Its exact business action is unavailable.',
      },
      title: egressOnly ? 'Network access request' : 'Network credentials request',
      question: `*Agent:* ${safeDisplay(identity.groupName.slice(0, 120))}\n*Request:* ${safeDisplay(`${request.method} ${request.host}${request.path}`)}`,
      audit: {
        method: request.method,
        host: request.host,
        path: request.path,
        // Read by the per-agent permission gate; only this bridge sets them.
        ...(request.pathUnsafe ? { pathUnsafe: true } : {}),
        // Egress-only: the agent's own list decides for every host, listed by the front or not.
        ...(listing === 'unlisted' || egressOnly ? { unlisted: true } : {}),
        ...(account ? { account } : {}),
      },
    };

    // This metadata is produced by the trusted proxy, never accepted from HTTP
    // headers. Its fields are display-only; malformed metadata fails closed.
    const summaries = call.metadata.get('x-iron-approval-summary');
    if (egressOnly && summaries.length) return rejection('Unexpected approval summary');
    if (summaries.length) {
      try {
        if (summaries.length !== 1 || typeof summaries[0] !== 'string' || summaries[0].length > 44000)
          throw new Error();
        const summary = JSON.parse(Buffer.from(summaries[0], 'base64').toString('utf8'));
        approval.summary = normalizeGatewayApprovalSummary(
          { agent: identity.groupName, method: request.method, host: request.host, path: request.path },
          summary,
        );
        gatewayApprovalPresentation(approval);
      } catch {
        return rejection('Invalid approval summary');
      }
    }

    // The credential is read when the decision lands, from the lease live then:
    // a session that ended while a card was open gets neither approval nor token.
    let upstream: string | undefined;
    let upstreamBrowser: string | undefined;
    const decision = await new Promise<GatewayApprovalDecision>((resolve) => {
      let settled = false;
      const finish = (value: GatewayApprovalDecision) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#pending.delete(id);
        const active = this.resolveIdentity(runtimeIdentity);
        const same = active?.sessionId === identity.sessionId && active.agentGroupId === identity.agentGroupId;
        upstream = same ? active.upstreamProxyAuthorization : undefined;
        upstreamBrowser = same ? active.upstreamBrowserProxyAuthorization : undefined;
        resolve(same ? value : 'deny');
      };
      const timer = setTimeout(() => finish('deny'), this.settings.timeoutMs);
      const state: PendingTransform = { identity: runtimeIdentity, settle: finish };
      this.#pending.set(id, state);
      call.on('cancelled', () => finish('deny'));
      void this.#decide!(approval).then(finish, (err) => {
        log.error('Iron Proxy approval callback failed closed', { requestId: id, err });
        finish('deny');
      });
    });
    if (decision === 'approve' && egressOnly) {
      if (!validUpstreamAuthorization(upstream)) return rejection('No upstream credential for this session');
      const reply = new grpc.Metadata();
      reply.set(UPSTREAM_PROXY_AUTHORIZATION_METADATA, Buffer.from(upstream, 'latin1').toString('base64'));
      if (validUpstreamAuthorization(upstreamBrowser) && upstreamBrowser !== upstream)
        reply.set(
          UPSTREAM_BROWSER_PROXY_AUTHORIZATION_METADATA,
          Buffer.from(upstreamBrowser, 'latin1').toString('base64'),
        );
      call.sendMetadata(reply);
    }
    return decision === 'approve'
      ? { action: CONTINUE }
      : rejection(
          'Gateway approval was not granted. The request was denied or expired before reaching the external service. This response does not establish credential permissions.',
        );
  }
}
