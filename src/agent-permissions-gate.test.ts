/**
 * Per-agent network permissions through the real gateway approval coordinator
 * (fork; FORK-README "Per-agent network permissions").
 */
import fs from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DIR = '/tmp/nanoclaw-test-agent-permissions-gate';

vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-agent-permissions-gate' };
});

vi.mock('./modules/approvals/primitive.js', () => ({
  pickApprover: async () => ['fixture:owner'],
  pickApprovalDelivery: async (users: string[]) => ({
    userId: users[0],
    messagingGroup: { id: 'dm-owner', channel_type: 'fixture', platform_id: 'owner', instance: 'fixture-primary' },
  }),
}));

vi.mock('./modules/approvals/response-handler.js', async (importOriginal) => importOriginal());

import { INSTALL_SLUG } from './config.js';
import { closeDb, createAgentGroup, createSession, initTestDb, runMigrations } from './db/index.js';
import type { ChannelDeliveryAdapter } from './delivery.js';
import {
  gatewayRuntimeIdentity,
  type GatewayApprovalRequest,
  type GatewayProviderDefinition,
} from './gateway-providers/index.js';
import { loadPermissions, savePermissions, type PermissionsFile } from './agent-permissions.js';
import { alwaysAllowOffered } from './agent-permissions-gate.js';

const delivered: string[] = [];
const delivery: ChannelDeliveryAdapter = {
  async deliver(_channelType, _platformId, _threadId, _kind, content) {
    delivered.push(content);
    return 'platform-message';
  },
};
let decide: Parameters<GatewayProviderDefinition['approvals']['subscribe']>[0];
let credentialHosts: string[] = [];

function provider(): GatewayProviderDefinition {
  return {
    kind: 'fixture',
    agentSkills: [],
    sessions: {
      async ensure() {
        return { contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' } } } };
      },
    },
    approvals: {
      async subscribe(callback, signal) {
        decide = callback;
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      },
      credentialScope: async ({ host }) =>
        credentialHosts.includes(host.replace(/:443$/, '')) ? 'credential' : 'none',
    },
  };
}

let counter = 0;
function request(
  host: string,
  method = 'GET',
  opts: { unlisted?: boolean; path?: string; session?: string; account?: string } = {},
): GatewayApprovalRequest {
  const sessionId = opts.session ?? 'session-1';
  return {
    id: `req-${++counter}`,
    trigger: 'default',
    destination: { host, method, sendsPayload: method !== 'GET' && method !== 'HEAD' },
    agentGroupId: 'ag-1',
    sessionId,
    runtimeIdentity: gatewayRuntimeIdentity({ installSlug: INSTALL_SLUG, agentGroupId: 'ag-1', sessionId }),
    createdAt: new Date().toISOString(),
    title: 'Network credentials request',
    question: `Allow ${method} ${host}?`,
    audit: {
      method,
      host,
      path: opts.path ?? '/',
      ...(opts.unlisted ? { unlisted: true } : {}),
      ...(opts.account ? { account: opts.account } : {}),
    },
  };
}

function policy(file: Partial<PermissionsFile>): void {
  savePermissions({ version: 1, agents: {}, research: [], ...file });
}

async function start() {
  const coordinator = await import('./gateway-approval-coordinator.js');
  await coordinator.startGatewayApprovalCoordinator(provider(), delivery, vi.fn(), { timeoutMs: 5_000 });
  return coordinator;
}

/** Waits for the card and returns it, or fails. */
async function card(): Promise<{ questionId: string; options: { value: string; label: string }[] }> {
  await vi.waitFor(() => expect(delivered).toHaveLength(1));
  return JSON.parse(delivered[0]);
}

beforeEach(async () => {
  delivered.length = 0;
  credentialHosts = [];
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);
  const now = new Date().toISOString();
  await createAgentGroup({ id: 'ag-1', name: 'Robert', folder: 'robert', agent_provider: null, created_at: now });
  for (const [id, thread] of [
    ['session-1', null],
    ['task-session', 'system:tasks:series-1'],
  ] as const)
    await createSession({
      id,
      agent_group_id: 'ag-1',
      messaging_group_id: null,
      thread_id: thread,
      agent_provider: null,
      status: 'active',
      container_status: 'running',
      last_active: now,
      created_at: now,
    });
});

afterEach(async () => {
  const coordinator = await import('./gateway-approval-coordinator.js');
  await coordinator.stopGatewayApprovalCoordinator();
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('unlisted hosts', () => {
  it('never take the automatic shortcuts, even with no policy file', async () => {
    vi.stubEnv('NANOCLAW_GATEWAY_UNCREDENTIALED_READS', 'true');
    vi.stubEnv('NANOCLAW_GATEWAY_READ_ONLY_HOSTS', 'docs.example.org');
    const coordinator = await start();
    // Listed: the existing shortcut still approves.
    expect(await decide(request('docs.example.org'))).toBe('approve');
    expect(delivered).toHaveLength(0);
    // Unlisted: a card.
    const pending = decide(request('docs.example.org', 'GET', { unlisted: true }));
    await card();
    await coordinator.stopGatewayApprovalCoordinator();
    expect(await pending).toBe('deny');
  });

  it('are denied for an agent set to never, and in a scheduled task', async () => {
    policy({ agents: { robert: { unlisted: 'never', rules: [] } } });
    await start();
    expect(await decide(request('news.example.org', 'GET', { unlisted: true }))).toBe('deny');
    policy({ agents: { robert: { unlisted: 'ask', rules: [] } } });
    expect(await decide(request('news.example.org', 'GET', { unlisted: true, session: 'task-session' }))).toBe('deny');
    expect(delivered).toHaveLength(0);
  });

  it('still let model traffic through under never', async () => {
    policy({ agents: { robert: { unlisted: 'never', rules: [] } } });
    await start();
    expect(await decide(request('api.anthropic.com', 'POST', { unlisted: true }))).toBe('approve');
  });
});

describe('rules', () => {
  it('allow approves, never denies, ask always shows a card', async () => {
    vi.stubEnv('NANOCLAW_GATEWAY_READ_ONLY_HOSTS', 'ask.example.org');
    policy({
      agents: {
        robert: {
          unlisted: 'never',
          rules: [
            { host: 'gmail.googleapis.com', methods: ['*'], level: 'allow' },
            { host: 'blocked.example.org', methods: ['*'], level: 'never' },
            { host: 'ask.example.org', methods: ['*'], level: 'ask' },
          ],
        },
      },
    });
    const coordinator = await start();
    expect(await decide(request('gmail.googleapis.com', 'POST'))).toBe('approve');
    expect(await decide(request('blocked.example.org'))).toBe('deny');
    expect(delivered).toHaveLength(0);
    const pending = decide(request('ask.example.org'));
    expect((await card()).options.map((o) => o.value)).toEqual(['approve', 'always_allow', 'reject']);
    await coordinator.stopGatewayApprovalCoordinator();
    expect(await pending).toBe('deny');
  });

  it('asks when an ambiguous path skips a path rule', async () => {
    policy({
      agents: {
        robert: {
          unlisted: 'ask',
          rules: [{ host: 'api.example.org', methods: ['*'], pathPrefix: '/v1', level: 'allow' }],
        },
      },
    });
    const coordinator = await start();
    expect(await decide(request('api.example.org', 'GET', { path: '/v1/x' }))).toBe('approve');
    const pending = decide(request('api.example.org', 'GET', { path: '/v1/../admin' }));
    await card();
    await coordinator.stopGatewayApprovalCoordinator();
    expect(await pending).toBe('deny');
  });

  it('keeps the two-choice card for a listed host when no policy file exists', async () => {
    const coordinator = await start();
    const pending = decide(request('api.github.com', 'POST'));
    expect((await card()).options.map((o) => o.value)).toEqual(['approve', 'reject']);
    await coordinator.stopGatewayApprovalCoordinator();
    expect(await pending).toBe('deny');
  });

  it('asks for everything when the policy file is invalid', async () => {
    vi.stubEnv('NANOCLAW_GATEWAY_READ_ONLY_HOSTS', 'docs.example.org');
    fs.writeFileSync(`${TEST_DIR}/agent-permissions.json`, '{not json');
    const coordinator = await start();
    const pending = decide(request('docs.example.org'));
    expect((await card()).options.map((o) => o.value)).toEqual(['approve', 'reject']);
    await coordinator.stopGatewayApprovalCoordinator();
    expect(await pending).toBe('deny');
  });
});

describe('Always allow', () => {
  it('approves now and adds an allow rule, so the next request needs no card', async () => {
    policy({ agents: { robert: { unlisted: 'ask', rules: [] } } });
    const coordinator = await start();
    const pending = decide(request('docs.example.org', 'GET', { unlisted: true }));
    const shown = await card();
    expect(
      await coordinator.handleGatewayApprovalResponse({
        questionId: shown.questionId,
        value: 'always_allow',
        userId: 'fixture:owner',
        channelType: 'fixture',
        platformId: 'owner',
        threadId: null,
      }),
    ).toBe('accepted');
    expect(await pending).toBe('approve');
    const loaded = loadPermissions();
    expect(loaded.status === 'ok' && loaded.file.agents.robert.rules).toEqual([
      expect.objectContaining({ host: 'docs.example.org', methods: ['GET', 'HEAD'], level: 'allow' }),
    ]);
    expect(await decide(request('docs.example.org', 'HEAD', { unlisted: true }))).toBe('approve');
    // One card, then only its edit to the answered state.
    expect(delivered.filter((content) => JSON.parse(content).type === 'ask_question')).toHaveLength(1);
  });

  it('is a denial on a card that did not offer it, and records nothing', async () => {
    const coordinator = await start();
    const pending = decide(request('api.github.com', 'POST'));
    const shown = await card();
    expect(shown.options.map((o) => o.value)).toEqual(['approve', 'reject']);
    await coordinator.handleGatewayApprovalResponse({
      questionId: shown.questionId,
      value: 'always_allow',
      userId: 'fixture:owner',
      channelType: 'fixture',
      platformId: 'owner',
      threadId: null,
    });
    expect(await pending).toBe('deny');
    expect(loadPermissions().status).toBe('missing');
  });

  it('reads the offer from the stored card only', () => {
    const offered = JSON.stringify([{ value: 'approve' }, { value: 'always_allow' }, { value: 'reject' }]);
    expect(alwaysAllowOffered({ options_json: offered }, 'always_allow')).toBe(true);
    expect(alwaysAllowOffered({ options_json: offered }, 'approve')).toBe(false);
    for (const options_json of [
      '[{"value":"approve"},{"value":"reject"}]',
      '[]',
      '{not json',
      'null',
      '{"value":"always_allow"}',
    ])
      expect(alwaysAllowOffered({ options_json }, 'always_allow')).toBe(false);
  });
});

describe('research mode', () => {
  const grant = (sessionId: string, ms = 3_600_000) => ({
    sessionId,
    agentFolder: 'robert',
    topic: 'dog food recalls',
    grantedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + ms).toISOString(),
  });

  it('allows reads anywhere public, denies credentialed hosts and unlisted writes', async () => {
    credentialHosts = ['gmail.googleapis.com'];
    policy({
      agents: {
        robert: { unlisted: 'never', rules: [{ host: 'gmail.googleapis.com', methods: ['*'], level: 'allow' }] },
      },
      research: [grant('session-1')],
    });
    await start();
    expect(await decide(request('news.example.org', 'GET', { unlisted: true }))).toBe('approve');
    expect(await decide(request('gmail.googleapis.com', 'GET'))).toBe('deny');
    expect(await decide(request('news.example.org', 'POST', { unlisted: true }))).toBe('deny');
    expect(await decide(request('api.anthropic.com', 'POST'))).toBe('approve');
    // Another session of the same agent is not in research mode.
    expect(await decide(request('news.example.org', 'GET', { unlisted: true, session: 'task-session' }))).toBe('deny');
    expect(delivered).toHaveLength(0);
  });

  it('applies to scheduled-task sessions it was granted for', async () => {
    policy({ agents: { robert: { unlisted: 'ask', rules: [] } }, research: [grant('task-session')] });
    await start();
    expect(await decide(request('news.example.org', 'GET', { unlisted: true, session: 'task-session' }))).toBe(
      'approve',
    );
  });

  it('does not auto-approve local-network names', async () => {
    policy({ agents: { robert: { unlisted: 'ask', rules: [] } }, research: [grant('session-1')] });
    const coordinator = await start();
    const pending = decide(request('router.home.lan', 'GET', { unlisted: true }));
    await card();
    await coordinator.stopGatewayApprovalCoordinator();
    expect(await pending).toBe('deny');
  });

  it('is ignored once expired', async () => {
    policy({ agents: { robert: { unlisted: 'never', rules: [] } }, research: [grant('session-1', -1)] });
    await start();
    expect(await decide(request('news.example.org', 'GET', { unlisted: true }))).toBe('deny');
  });

  it('treats a failing credential lookup as a credential', async () => {
    policy({ agents: { robert: { unlisted: 'ask', rules: [] } }, research: [grant('session-1')] });
    const gateway = provider();
    gateway.approvals.credentialScope = async () => {
      throw new Error('Iron Control down');
    };
    const coordinator = await import('./gateway-approval-coordinator.js');
    await coordinator.startGatewayApprovalCoordinator(gateway, delivery, vi.fn(), { timeoutMs: 5_000 });
    expect(await decide(request('news.example.org', 'GET', { unlisted: true }))).toBe('deny');
  });
});

describe('unlisted: read', () => {
  /** Expects a card for this request, then stops the coordinator (which denies it). */
  async function expectCard(
    pending: Promise<string>,
    coordinator: { stopGatewayApprovalCoordinator(): Promise<void> },
  ) {
    const shown = await card();
    expect(shown.options.map((o) => o.value)).toContain('always_allow');
    await coordinator.stopGatewayApprovalCoordinator();
    expect(await pending).toBe('deny');
  }

  it('allows a plain read to an unlisted host with no credential, with no card', async () => {
    policy({ agents: { robert: { unlisted: 'read', rules: [] } } });
    await start();
    expect(await decide(request('news.example.org', 'GET', { unlisted: true }))).toBe('approve');
    expect(await decide(request('news.example.org', 'HEAD', { unlisted: true }))).toBe('approve');
    expect(delivered).toHaveLength(0);
  });

  it('asks for a write to an unlisted host', async () => {
    policy({ agents: { robert: { unlisted: 'read', rules: [] } } });
    const coordinator = await start();
    await expectCard(decide(request('news.example.org', 'POST', { unlisted: true })), coordinator);
  });

  it('asks for a GET with a body or upgrade (sendsPayload not false)', async () => {
    policy({ agents: { robert: { unlisted: 'read', rules: [] } } });
    const coordinator = await start();
    const r = request('news.example.org', 'GET', { unlisted: true });
    r.destination!.sendsPayload = true;
    await expectCard(decide(r), coordinator);
  });

  it('asks for a read to a credentialed host, never approves it', async () => {
    credentialHosts = ['mail.example.org'];
    policy({ agents: { robert: { unlisted: 'read', rules: [] } } });
    const coordinator = await start();
    await expectCard(decide(request('mail.example.org', 'GET', { unlisted: true })), coordinator);
  });

  it('asks when the credential check fails', async () => {
    policy({ agents: { robert: { unlisted: 'read', rules: [] } } });
    const gateway = provider();
    gateway.approvals.credentialScope = async () => {
      throw new Error('OneCLI down');
    };
    const coordinator = await import('./gateway-approval-coordinator.js');
    await coordinator.startGatewayApprovalCoordinator(gateway, delivery, vi.fn(), { timeoutMs: 5_000 });
    await expectCard(decide(request('news.example.org', 'GET', { unlisted: true })), coordinator);
  });

  it('allows reads in scheduled-task sessions but refuses writes and credentialed reads there', async () => {
    credentialHosts = ['mail.example.org'];
    policy({ agents: { robert: { unlisted: 'read', rules: [] } } });
    await start();
    const task = { unlisted: true, session: 'task-session' };
    expect(await decide(request('news.example.org', 'GET', task))).toBe('approve');
    expect(await decide(request('news.example.org', 'POST', task))).toBe('deny');
    expect(await decide(request('mail.example.org', 'GET', task))).toBe('deny');
    expect(delivered).toHaveLength(0);
  });

  it('does not auto-approve local-network names', async () => {
    policy({ agents: { robert: { unlisted: 'read', rules: [] } } });
    const coordinator = await start();
    await expectCard(decide(request('router.home.lan', 'GET', { unlisted: true })), coordinator);
  });

  it('lets explicit rules win: never denies a read, ask shows a card', async () => {
    policy({
      agents: {
        robert: {
          unlisted: 'read',
          rules: [
            { host: 'blocked.example.org', methods: ['*'], level: 'never' },
            { host: 'asked.example.org', methods: ['*'], level: 'ask' },
          ],
        },
      },
    });
    const coordinator = await start();
    expect(await decide(request('blocked.example.org', 'GET', { unlisted: true }))).toBe('deny');
    await expectCard(decide(request('asked.example.org', 'GET', { unlisted: true })), coordinator);
  });
});

describe('account placeholders', () => {
  it('denies every account-marked request, even on an allowed host; unmarked requests are unaffected', async () => {
    const rules = [{ host: 'gmailmcp.googleapis.com', methods: ['*'], level: 'allow' as const }];
    policy({ agents: { robert: { unlisted: 'never', rules, accounts: ['google:tia'] } } });
    await start();
    expect(await decide(request('gmailmcp.googleapis.com', 'POST', { account: 'google:tia' }))).toBe('deny');
    expect(await decide(request('gmailmcp.googleapis.com', 'POST'))).toBe('approve');
  });
});
