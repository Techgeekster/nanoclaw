/**
 * The `provider_blocked` delivery action, with the DB, delivery and container
 * runtime stubbed: block recording, restart vs. queue-until-reset, notices.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  restart: vi.fn(async () => {}),
  stop: vi.fn(),
  retry: vi.fn((_id: string, _sec: number) => {}),
  ownerDm: vi.fn(async () => {}),
  deliver: vi.fn(async (..._args: unknown[]) => 'pm-1'),
  setProvider: vi.fn(async () => {}),
  actions: new Map<string, (content: Record<string, unknown>, session: unknown) => Promise<void>>(),
}));

vi.mock('./db/agent-groups.js', () => ({
  getAgentGroup: async (id: string) =>
    id === 'ag-ruby' ? { id, name: 'Ruby', folder: 'dm-with-tia' } : { id, name: 'Other', folder: 'other' },
}));
vi.mock('./db/messaging-groups.js', () => ({
  getMessagingGroup: async () => ({ channel_type: 'discord', platform_id: 'discord:@me:1', instance: 'discord' }),
}));
vi.mock('./delivery.js', () => ({
  getDeliveryAdapter: () => ({ deliver: mocks.deliver }),
  registerDeliveryAction: (name: string, handler: never) => mocks.actions.set(name, handler),
}));
vi.mock('./provider-usage.js', () => ({
  providerUsage: { setProvider: mocks.setProvider },
  sendOwnerDm: mocks.ownerDm,
}));
vi.mock('./provider-fallback-runtime.js', () => ({
  primaryProviderOf: async () => 'claude',
  restartSessionForFallback: mocks.restart,
  stopSessionForFallback: mocks.stop,
}));
vi.mock('./session-manager.js', () => ({
  withExistingMailboxSession: async (_g: string, _s: string, fn: (mb: unknown) => unknown) =>
    fn({ retryWithBackoff: mocks.retry }),
}));

import {
  _setFallbackPathsForTesting,
  loadFallbackState,
  updateFallbackState,
  recordBlock,
} from './provider-fallback-core.js';
import { handleProviderBlocked } from './provider-fallback.js';
import type { Session } from './types.js';

let dir: string;
const session = {
  id: 'sess-1',
  agent_group_id: 'ag-ruby',
  messaging_group_id: 'mg-dm',
  thread_id: null,
  agent_provider: null,
  status: 'active',
} as unknown as Session;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-fallback-h-'));
  _setFallbackPathsForTesting({ state: path.join(dir, 'state.json'), usage: path.join(dir, 'usage.json') });
  process.env.PROVIDER_FALLBACK_GROUPS = 'dm-with-tia';
  for (const m of [mocks.restart, mocks.stop, mocks.retry, mocks.ownerDm, mocks.deliver]) m.mockClear();
});

afterEach(() => {
  _setFallbackPathsForTesting({});
  delete process.env.PROVIDER_FALLBACK_GROUPS;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('provider_blocked', () => {
  it('is registered as a delivery action', () => {
    expect(mocks.actions.has('provider_blocked')).toBe(true);
  });

  it('records a Claude block with its reset and restarts the session', async () => {
    const resetsAt = Date.now() + 2 * 3600_000;
    await handleProviderBlocked(
      {
        provider: 'claude',
        kind: 'usage',
        classification: 'rate_limit',
        resetsAt,
        window: 'five_hour',
        messageIds: ['m1'],
      },
      session,
    );
    expect(loadFallbackState().blocks.claude).toMatchObject({
      until: new Date(resetsAt).toISOString(),
      window: 'five_hour',
      fromReset: true,
    });
    expect(mocks.restart).toHaveBeenCalledOnce();
    expect(mocks.retry).not.toHaveBeenCalled();
  });

  it('ends credits mode and DMs Tia when Claude refuses while credits are on', async () => {
    const until = new Date(Date.now() + 2 * 3600_000).toISOString();
    updateFallbackState((s) => {
      s.credits = { since: new Date().toISOString(), until, window: 'five_hour' };
    });
    await handleProviderBlocked(
      { provider: 'claude', kind: 'usage', classification: 'quota', resetsAt: Date.parse(until), messageIds: ['m1'] },
      session,
    );
    const state = loadFallbackState();
    expect(state.credits).toBeUndefined();
    expect(state.blocks.claude).toMatchObject({ until, reason: 'quota' });
    expect(mocks.ownerDm).toHaveBeenCalledWith(expect.stringContaining('usage credits'));
    expect(mocks.restart).toHaveBeenCalledOnce();
  });

  it('ignores groups without fallback', async () => {
    await handleProviderBlocked({ provider: 'claude', messageIds: ['m1'] }, { ...session, agent_group_id: 'ag-x' });
    expect(loadFallbackState().blocks).toEqual({});
    expect(mocks.restart).not.toHaveBeenCalled();
  });

  it('a Cursor model that is unavailable is remembered, not blocked', async () => {
    await handleProviderBlocked(
      {
        provider: 'cursor',
        stage: 'cursor:premium',
        kind: 'model_unavailable',
        model: 'claude-fable-5-2',
        messageIds: ['m1'],
      },
      session,
    );
    const state = loadFallbackState();
    expect(state.blocks).toEqual({});
    expect(state.unavailableModels['claude-fable-5-2']).toBeDefined();
    expect(mocks.restart).toHaveBeenCalledOnce();
  });

  it('when everything is blocked: queues the message until the earliest reset and tells the chat once', async () => {
    const soon = Date.now() + 40 * 60_000;
    updateFallbackState((s) => {
      recordBlock(s, 'claude', { resetsAtMs: Date.now() + 3 * 3600_000, reason: 'rate_limit' }, new Date());
      recordBlock(s, 'codex', { resetsAtMs: soon, reason: 'rate_limit' }, new Date());
      recordBlock(s, 'cursor:premium', { reason: 'usage' }, new Date());
    });
    const report = {
      provider: 'cursor',
      stage: 'cursor:composer',
      kind: 'usage',
      classification: 'usage',
      messageIds: ['m1', 'm2'],
    };
    await handleProviderBlocked(report, session);
    expect(mocks.restart).not.toHaveBeenCalled();
    expect(mocks.stop).toHaveBeenCalledWith('sess-1', 'provider-fallback:all-blocked');
    expect(mocks.retry).toHaveBeenCalledTimes(2);
    // Cursor premium's 15-min backoff is the earliest reopening.
    const delay = mocks.retry.mock.calls[0][1] as number;
    expect(delay).toBeGreaterThan(13 * 60);
    expect(delay).toBeLessThanOrEqual(15 * 60 + 1);
    expect(mocks.deliver).toHaveBeenCalledOnce();
    const text = JSON.parse(mocks.deliver.mock.calls[0][4] as string).text as string;
    expect(text).toMatch(/^All providers are out of usage until /);

    await handleProviderBlocked(report, session);
    expect(mocks.deliver).toHaveBeenCalledOnce();
  });
});
