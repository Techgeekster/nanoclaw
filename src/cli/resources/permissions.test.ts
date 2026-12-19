/** `ncl permissions` (fork; FORK-README "Per-agent network permissions"). */
import fs from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_ROOT = '/tmp/nanoclaw-test-cli-permissions';

vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  DATA_DIR: '/tmp/nanoclaw-test-cli-permissions/data',
}));

vi.mock('../../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { loadPermissions } from '../../agent-permissions.js';
import { closeDb, createAgentGroup, createSession, initTestDb, runMigrations } from '../../db/index.js';
import { ensureContainerConfig, updateContainerConfigScalars } from '../../db/container-configs.js';
import { dispatch } from '../dispatch.js';
import { commandGuardSpec } from '../guard.js';
import { lookup } from '../registry.js';
import './permissions.js';

async function run(command: string, args: Record<string, unknown>) {
  return dispatch({ id: 'req-1', command, args }, { caller: 'host' });
}

async function agentDecision(command: string, scope: 'group' | 'global', args: Record<string, unknown> = {}) {
  await ensureContainerConfig('ag-ruby');
  await updateContainerConfigScalars('ag-ruby', { cli_scope: scope });
  const spec = commandGuardSpec(lookup(command)!);
  return (await spec.decide({ actor: { kind: 'agent', agentGroupId: 'ag-ruby', sessionId: 's' }, payload: args }))
    .effect;
}

beforeEach(async () => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  await runMigrations(await initTestDb());
  const now = new Date().toISOString();
  await createAgentGroup({ id: 'ag-robert', name: 'Robert', folder: 'robert', agent_provider: null, created_at: now });
  await createAgentGroup({ id: 'ag-ruby', name: 'Ruby', folder: 'dm-with-tia', agent_provider: null, created_at: now });
  await createSession({
    id: 'sess-1',
    agent_group_id: 'ag-robert',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'running',
    last_active: now,
    created_at: now,
  });
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe('ncl permissions (host)', () => {
  it('sets, lists and removes rules', async () => {
    const set = await run('permissions-set', {
      agent: 'robert',
      host: 'Gmail.GoogleApis.com',
      methods: 'get,head',
      'path-prefix': '/gmail/v1/',
      level: 'allow',
      label: 'Gmail',
    });
    expect(set.ok).toBe(true);
    const listed = await run('permissions-list', { agent: 'robert' });
    expect(listed.ok && (listed.data as { agents: Record<string, unknown> }).agents.robert).toEqual({
      unlisted: 'ask',
      rules: [
        {
          host: 'gmail.googleapis.com',
          methods: ['GET', 'HEAD'],
          pathPrefix: '/gmail/v1',
          level: 'allow',
          label: 'Gmail',
        },
      ],
    });
    expect((await run('permissions-remove', { agent: 'robert', host: 'gmail.googleapis.com' })).ok).toBe(false);
    expect(
      (await run('permissions-remove', { agent: 'robert', host: 'gmail.googleapis.com', path_prefix: '/gmail/v1' })).ok,
    ).toBe(true);
  });

  it('rejects unknown agents, bad levels and unknown flags', async () => {
    expect((await run('permissions-set', { agent: 'nobody', host: 'a.example.com', level: 'allow' })).ok).toBe(false);
    expect((await run('permissions-set', { agent: 'robert', host: 'a.example.com', level: 'maybe' })).ok).toBe(false);
    expect((await run('permissions-set', { agent: 'robert', host: 'a.example.com', level: 'allow', x: 1 })).ok).toBe(
      false,
    );
  });

  it('sets the unlisted mode', async () => {
    expect((await run('permissions-unlisted', { agent: 'robert', mode: 'never' })).ok).toBe(true);
    const loaded = loadPermissions();
    expect(loaded.status === 'ok' && loaded.file.agents.robert.unlisted).toBe('never');
  });

  it('sets read mode and rejects unknown modes', async () => {
    expect((await run('permissions-unlisted', { agent: 'robert', mode: 'read' })).ok).toBe(true);
    const loaded = loadPermissions();
    expect(loaded.status === 'ok' && loaded.file.agents.robert.unlisted).toBe('read');
    const list = await run('permissions-list', { agent: 'robert' });
    expect(list.ok && (list.data as { agents: Record<string, { unlisted: string }> }).agents.robert.unlisted).toBe(
      'read',
    );
    expect((await run('permissions-unlisted', { agent: 'robert', mode: 'sometimes' })).ok).toBe(false);
  });

  it('grants, lists and revokes research mode within the limits', async () => {
    expect((await run('permissions-research-grant', { session: 'sess-1', hours: 9, topic: 't' })).ok).toBe(false);
    expect((await run('permissions-research-grant', { session: 'missing', topic: 't' })).ok).toBe(false);
    const granted = await run('permissions-research-grant', { session: 'sess-1', topic: 'recalls' });
    expect(granted.ok).toBe(true);
    if (granted.ok) {
      const g = granted.data as { agentFolder: string; grantedAt: string; expiresAt: string };
      expect(g.agentFolder).toBe('robert');
      expect(Date.parse(g.expiresAt) - Date.parse(g.grantedAt)).toBe(4 * 3_600_000);
    }
    const list = await run('permissions-research-list', {});
    expect(list.ok && (list.data as unknown[]).length).toBe(1);
    const revoked = await run('permissions-research-revoke', { session: 'sess-1' });
    expect(revoked.ok && (revoked.data as { revoked: boolean }).revoked).toBe(true);
  });
});

describe('ncl permissions (agent callers)', () => {
  it('is denied to group-scoped agents, even reads', async () => {
    expect(await agentDecision('permissions-list', 'group')).toBe('deny');
    expect(await agentDecision('permissions-research-grant', 'group')).toBe('deny');
  });

  it('holds every widening change from a global agent for approval', async () => {
    for (const command of [
      'permissions-set',
      'permissions-remove',
      'permissions-unlisted',
      'permissions-research-grant',
    ])
      expect(await agentDecision(command, 'global')).toBe('hold');
    for (const command of ['permissions-list', 'permissions-research-list', 'permissions-research-revoke'])
      expect(await agentDecision(command, 'global')).toBe('allow');
  });
});
