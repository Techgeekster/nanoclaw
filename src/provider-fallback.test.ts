import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ContainerConfig } from './container-config.js';
import {
  DEFAULT_MODEL_TIERS,
  loadModelTiers,
  MODEL_TIERS_PATH,
  planAllowsCodexCoding,
  resolveTierModel,
  toTier,
  validateModelTiers,
  type ModelTierTable,
} from './provider-fallback-config.js';
import {
  _getSpawnChoiceForTesting,
  _resetLoggedPlanFallbackForTesting,
  _setFallbackPathsForTesting,
  applyProviderFallbackAtSpawn,
  backoffMs,
  chainFor,
  codexResetFromSnapshot,
  earliestReopen,
  emptyState,
  fallbackTagFor,
  loadFallbackState,
  onStageChange,
  providerFallbackContainerEnv,
  pruneState,
  recordBlock,
  selectStage,
  sessionKind,
  tagFallbackReply,
  updateFallbackState,
  type StageChange,
} from './provider-fallback-core.js';
import { sweepProviderFallback, type SweepDeps } from './provider-fallback-runtime.js';
import {
  allBlockedNotice,
  blockReason,
  deriveStage,
  sanitizeBlockReport,
  switchNotice,
  windowLabel,
} from './provider-fallback.js';
import type { AgentGroup, Session } from './types.js';

const NOW = new Date('2026-12-03T20:00:00.000Z');
const MIN = 60_000;

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-fallback-'));
  _setFallbackPathsForTesting({
    state: path.join(dir, 'provider-fallback.json'),
    usage: path.join(dir, 'provider-usage.json'),
  });
  _resetLoggedPlanFallbackForTesting();
  process.env.PROVIDER_FALLBACK_GROUPS = 'dm-with-tia';
});

afterEach(() => {
  _setFallbackPathsForTesting({});
  onStageChange(null);
  delete process.env.PROVIDER_FALLBACK_GROUPS;
  delete process.env.PROVIDER_FALLBACK_SKIP;
  fs.rmSync(dir, { recursive: true, force: true });
});

function writePlan(plan: string, percent = 20, resetAt?: number): void {
  fs.writeFileSync(path.join(dir, 'provider-usage.json'), JSON.stringify({ chatgpt: { plan, percent, resetAt } }));
}

function session(over: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    agent_group_id: 'ag-ruby',
    messaging_group_id: 'mg-dm',
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: NOW.toISOString(),
    ...over,
  } as Session;
}

const ruby: AgentGroup = { id: 'ag-ruby', name: 'Ruby', folder: 'dm-with-tia', agent_provider: null, created_at: '' };

function config(over: Partial<ContainerConfig> = {}): ContainerConfig {
  return {
    mcpServers: {},
    packages: { apt: [], npm: [] },
    additionalMounts: [],
    skills: 'all',
    provider: 'claude',
    model: 'opus',
    speed: 'fast',
    fastMode: true,
    ...over,
  };
}

describe('model tiers', () => {
  it('the committed config/model-tiers.json is valid and matches the approved table', () => {
    const table = validateModelTiers(JSON.parse(fs.readFileSync(MODEL_TIERS_PATH, 'utf8')));
    expect(table).toEqual(DEFAULT_MODEL_TIERS);
    expect(loadModelTiers()).toEqual(DEFAULT_MODEL_TIERS);
  });

  it('resolves Claude names and tier names', () => {
    expect(toTier('sonnet')).toBe('standard');
    expect(toTier('HEAVY')).toBe('heavy');
    expect(toTier('fable')).toBe('premium');
    expect(toTier('gpt-5')).toBeNull();
  });

  it('maps tiers per stage, with the GPT fallback for a Cursor model that is unavailable', () => {
    const t = DEFAULT_MODEL_TIERS;
    expect(resolveTierModel(t, 'codex', 'heavy')).toEqual({ model: 'gpt-6-luna', effort: 'high' });
    expect(resolveTierModel(t, 'codex', 'premium')?.effort).toBe('xhigh');
    expect(resolveTierModel(t, 'cursor:premium', 'standard')?.model).toBe('claude-sonnet-5-5');
    expect(
      resolveTierModel(t, 'cursor:premium', 'premium', { unavailableModels: new Set(['claude-fable-5-2']) }),
    ).toEqual({ model: 'gpt-6.2-sol', effort: 'xhigh' });
    expect(resolveTierModel(t, 'cursor:composer', 'light')).toEqual({ model: 'composer-2.5', speed: 'fast' });
    expect(resolveTierModel(t, 'codex', 'light', { codexCoding: true })).toBeNull();
  });

  it('rejects an incomplete table', () => {
    expect(() => validateModelTiers({ claude: {} })).toThrow(/claude/);
    expect(() => validateModelTiers({ ...DEFAULT_MODEL_TIERS, cursorOpusFolders: [1] })).toThrow(/cursorOpusFolders/);
  });

  it('plan scoping: only plus/pro allow Codex coding', () => {
    expect(planAllowsCodexCoding('go')).toBe(false);
    expect(planAllowsCodexCoding(undefined)).toBe(false);
    expect(planAllowsCodexCoding('Plus')).toBe(true);
    expect(planAllowsCodexCoding('pro')).toBe(true);
  });
});

describe('block registry', () => {
  it('uses the provider reset when given', () => {
    const s = emptyState();
    const reset = NOW.getTime() + 90 * MIN;
    const b = recordBlock(s, 'claude', { resetsAtMs: reset, reason: 'rate_limit', window: 'five_hour' }, NOW);
    expect(b.until).toBe(new Date(reset).toISOString());
    expect(b.fromReset).toBe(true);
  });

  it('backs off 15 min doubling to 2 h when there is no reset', () => {
    expect([1, 2, 3, 4, 5, 9].map((n) => backoffMs(n) / MIN)).toEqual([15, 30, 60, 120, 120, 120]);
    const s = emptyState();
    let t = NOW;
    const untils: number[] = [];
    for (let i = 0; i < 5; i++) {
      const b = recordBlock(s, 'cursor:premium', { reason: 'usage' }, t);
      untils.push((Date.parse(b.until) - t.getTime()) / MIN);
      t = new Date(Date.parse(b.until) + MIN); // blocked again right after it reopened
    }
    expect(untils).toEqual([15, 30, 60, 120, 120]);
  });

  it('does not double while a block is still in force, and never shortens one', () => {
    const s = emptyState();
    recordBlock(s, 'codex', { reason: 'usage' }, NOW);
    const again = recordBlock(s, 'codex', { reason: 'usage' }, new Date(NOW.getTime() + MIN));
    expect(again.strikes).toBe(1);
    recordBlock(s, 'claude', { resetsAtMs: NOW.getTime() + 300 * MIN, reason: 'rate_limit' }, NOW);
    const shorter = recordBlock(s, 'claude', { resetsAtMs: NOW.getTime() + 10 * MIN, reason: 'rate_limit' }, NOW);
    expect(Date.parse(shorter.until)).toBe(NOW.getTime() + 300 * MIN);
  });

  it('starts strikes over after a long quiet period and prunes old state', () => {
    const s = emptyState();
    recordBlock(s, 'codex', { reason: 'usage' }, NOW);
    const later = new Date(NOW.getTime() + 24 * 60 * MIN);
    expect(recordBlock(s, 'codex', { reason: 'usage' }, later).strikes).toBe(1);
    pruneState(s, new Date(later.getTime() + 24 * 60 * MIN));
    expect(s.blocks.codex).toBeUndefined();
  });

  it('takes a Codex reset from the saved usage snapshot only when the window is used up', () => {
    const resetAt = NOW.getTime() / 1000 + 86400;
    expect(codexResetFromSnapshot({ percent: 100, resetAt }, NOW)).toBe(resetAt * 1000);
    expect(codexResetFromSnapshot({ percent: 40, resetAt }, NOW)).toBeUndefined();
  });
});

describe('chain selection', () => {
  const table = DEFAULT_MODEL_TIERS;
  const pick = (blocked: string[], kind: 'chat' | 'work', plan?: string, t: ModelTierTable = table) => {
    const s = emptyState();
    for (const b of blocked)
      recordBlock(s, b as never, { resetsAtMs: NOW.getTime() + 60 * MIN, reason: 'rate_limit' }, NOW);
    return selectStage({ state: s, kind, plan, table: t, primary: 'claude', now: NOW })?.stage ?? null;
  };

  it('walks Claude → Codex → Cursor premium → Cursor composer', () => {
    expect(chainFor('claude')).toEqual(['claude', 'codex', 'cursor:premium', 'cursor:composer']);
    expect(pick([], 'chat')).toBe('claude');
    expect(pick(['claude'], 'chat', 'go')).toBe('codex');
    expect(pick(['claude', 'codex'], 'chat', 'go')).toBe('cursor:premium');
    expect(pick(['claude', 'codex', 'cursor:premium'], 'chat', 'go')).toBe('cursor:composer');
    expect(pick(['claude', 'codex', 'cursor:premium', 'cursor:composer'], 'chat', 'go')).toBeNull();
  });

  it('PROVIDER_FALLBACK_SKIP=codex: Claude → Cursor premium → Cursor composer', () => {
    process.env.PROVIDER_FALLBACK_SKIP = 'codex';
    expect(chainFor('claude')).toEqual(['claude', 'cursor:premium', 'cursor:composer']);
    expect(pick(['claude'], 'chat', 'go')).toBe('cursor:premium');
    expect(pick(['claude', 'cursor:premium'], 'chat', 'go')).toBe('cursor:composer');
    // A group's own provider is never skipped.
    expect(chainFor('codex')[0]).toBe('codex');
  });

  it('Go or unknown plan: tasks and sub-agents skip Codex', () => {
    expect(pick(['claude'], 'work', 'go')).toBe('cursor:premium');
    expect(pick(['claude'], 'work', undefined)).toBe('cursor:premium');
  });

  it('cursorOpusFolders: work skips Cursor premium (Composer); chat uses premium', () => {
    process.env.PROVIDER_FALLBACK_SKIP = 'codex';
    const s = emptyState();
    recordBlock(s, 'claude', { resetsAtMs: NOW.getTime() + 60 * MIN, reason: 'quota' }, NOW);
    expect(
      selectStage({ state: s, kind: 'work', plan: 'go', table, primary: 'claude', now: NOW, folder: 'dm-with-tia' })
        ?.stage,
    ).toBe('cursor:composer');
    expect(
      selectStage({ state: s, kind: 'chat', plan: 'go', table, primary: 'claude', now: NOW, folder: 'dm-with-tia' })
        ?.stage,
    ).toBe('cursor:premium');
    expect(
      selectStage({ state: s, kind: 'work', plan: 'go', table, primary: 'claude', now: NOW, folder: 'other' })?.stage,
    ).toBe('cursor:premium');
  });

  it('Plus/Pro without an approved coding column behaves as Go', () => {
    expect(pick(['claude'], 'work', 'plus')).toBe('cursor:premium');
  });

  it('Plus/Pro with a coding column: Codex for everything', () => {
    const t: ModelTierTable = { ...table, codex: { ...table.codex, coding: table.codex.chat } };
    expect(pick(['claude'], 'work', 'pro', t)).toBe('codex');
  });

  it('earliest reopen ignores stages the session may not use', () => {
    const s = emptyState();
    recordBlock(s, 'claude', { resetsAtMs: NOW.getTime() + 120 * MIN, reason: 'rate_limit' }, NOW);
    recordBlock(s, 'codex', { resetsAtMs: NOW.getTime() + 30 * MIN, reason: 'rate_limit' }, NOW);
    recordBlock(s, 'cursor:premium', { resetsAtMs: NOW.getTime() + 90 * MIN, reason: 'usage' }, NOW);
    recordBlock(s, 'cursor:composer', { resetsAtMs: NOW.getTime() + 60 * MIN, reason: 'usage' }, NOW);
    const args = { state: s, plan: 'go', table, primary: 'claude' };
    expect(earliestReopen({ ...args, kind: 'chat' })).toBe(new Date(NOW.getTime() + 30 * MIN).toISOString());
    expect(earliestReopen({ ...args, kind: 'work' })).toBe(new Date(NOW.getTime() + 60 * MIN).toISOString());
  });

  it('classifies sessions: wired chats are chat, tasks and agent sessions are work', () => {
    expect(sessionKind({ messaging_group_id: 'mg' })).toBe('chat');
    expect(sessionKind({ messaging_group_id: null })).toBe('work');
  });
});

describe('spawn hook', () => {
  it('leaves groups without fallback untouched and sends no env', () => {
    const cfg = config();
    const other = { ...ruby, id: 'ag-x', folder: 'other' };
    expect(applyProviderFallbackAtSpawn(session({ agent_group_id: 'ag-x' }), other, cfg, NOW)).toBe(cfg);
    expect(providerFallbackContainerEnv('sess-1')).toEqual({});
  });

  it('runs on the primary while it is free (no override, no switch notice, tier env only)', () => {
    const changes: StageChange[] = [];
    onStageChange((c) => changes.push(c));
    const cfg = config();
    expect(applyProviderFallbackAtSpawn(session(), ruby, cfg, NOW)).toBe(cfg);
    expect(changes).toHaveLength(0);
    const env = providerFallbackContainerEnv('sess-1');
    expect(env.NANOCLAW_PROVIDER_FALLBACK).toBe('1');
    expect(env.NANOCLAW_FALLBACK_STAGE).toBe('claude');
    expect(env.NANOCLAW_FALLBACK_PROVIDER).toBeUndefined();
    expect(JSON.parse(env.NANOCLAW_MODEL_TIERS)).toEqual({
      light: 'haiku',
      standard: 'sonnet',
      heavy: 'opus',
      premium: 'fable',
    });
  });

  it('Ruby keeps her configured effort on a fallback, never the tier effort (fork, 2026-12-18)', () => {
    writePlan('go');
    updateFallbackState((s) =>
      recordBlock(
        s,
        'claude',
        { resetsAtMs: NOW.getTime() + 60 * MIN, reason: 'rate_limit', window: 'five_hour' },
        NOW,
      ),
    );
    const out = applyProviderFallbackAtSpawn(session(), ruby, config({ effort: 'medium' }), NOW);
    expect(out).toMatchObject({ provider: 'codex', effort: 'medium' });
    expect(providerFallbackContainerEnv('sess-1').NANOCLAW_FALLBACK_EFFORT).toBe('medium');
  });

  it('switches a blocked chat session to Codex at the heavy tier, then back to Claude', () => {
    writePlan('go');
    const changes: StageChange[] = [];
    onStageChange((c) => changes.push(c));
    applyProviderFallbackAtSpawn(session(), ruby, config(), NOW);
    updateFallbackState((s) =>
      recordBlock(
        s,
        'claude',
        { resetsAtMs: NOW.getTime() + 60 * MIN, reason: 'rate_limit', window: 'five_hour' },
        NOW,
      ),
    );

    const out = applyProviderFallbackAtSpawn(session(), ruby, config(), NOW);
    expect(out).toMatchObject({ provider: 'codex', model: 'gpt-6-luna', effort: 'high' });
    expect(out.speed).toBeUndefined();
    expect(out.fastMode).toBeUndefined();
    const env = providerFallbackContainerEnv('sess-1');
    expect(env).toMatchObject({
      NANOCLAW_FALLBACK_PROVIDER: 'codex',
      NANOCLAW_FALLBACK_MODEL: 'gpt-6-luna',
      NANOCLAW_FALLBACK_EFFORT: 'high',
      NANOCLAW_FALLBACK_STAGE: 'codex',
    });
    expect(env.NANOCLAW_FALLBACK_SWITCH_ID).toBeTruthy();
    expect(changes).toHaveLength(1);
    expect(changes[0].from?.stage).toBe('claude');
    expect(changes[0].to).toMatchObject({ stage: 'codex', model: 'gpt-6-luna', tier: 'heavy' });

    // Reply tag while on Codex.
    const tagged = JSON.parse(tagFallbackReply({ id: 'sess-1' }, 'discord', JSON.stringify({ text: 'hi' })));
    expect(tagged.text).toBe('hi\n-# (via Codex · gpt-6-luna)');
    expect(tagFallbackReply({ id: 'sess-1' }, 'discord', JSON.stringify({ type: 'card', text: 'x' }))).toBe(
      JSON.stringify({ type: 'card', text: 'x' }),
    );

    // Block expires → next spawn returns to Claude with the group's own model.
    const later = new Date(NOW.getTime() + 61 * MIN);
    const back = applyProviderFallbackAtSpawn(session(), ruby, config(), later);
    expect(back.provider).toBe('claude');
    expect(changes).toHaveLength(2);
    expect(changes[1].to).toMatchObject({ stage: 'claude', model: 'opus' });
    expect(tagFallbackReply({ id: 'sess-1' }, 'discord', JSON.stringify({ text: 'hi' }))).toBe(
      JSON.stringify({ text: 'hi' }),
    );
  });

  it('Ruby and Pawsie: chat on Cursor Opus, tasks on Composer; other groups keep work-tier routing', () => {
    writePlan('go');
    process.env.PROVIDER_FALLBACK_GROUPS = 'dm-with-tia,pawsavvy,other';
    process.env.PROVIDER_FALLBACK_SKIP = 'codex';
    updateFallbackState((s) => recordBlock(s, 'claude', { reason: 'quota' }, NOW));
    const task = session({ id: 'sess-task', messaging_group_id: null, thread_id: '__tasks__:t-abc123' });
    const rubyOut = applyProviderFallbackAtSpawn(task, ruby, config(), NOW);
    expect(rubyOut).toMatchObject({ provider: 'cursor', model: 'composer-2.5' });
    expect(_getSpawnChoiceForTesting('sess-task')?.tier).toBe('standard');
    expect(_getSpawnChoiceForTesting('sess-task')?.stage).toBe('cursor:composer');
    const tiers = JSON.parse(providerFallbackContainerEnv('sess-task').NANOCLAW_MODEL_TIERS);
    expect(tiers.standard).toBe('composer-2.5');
    expect(tiers.heavy).toBe('composer-2.5');

    const rubyChat = session({ id: 'sess-ruby-chat' });
    expect(applyProviderFallbackAtSpawn(rubyChat, ruby, config(), NOW)).toMatchObject({
      provider: 'cursor',
      model: 'claude-opus-5-5',
    });
    expect(_getSpawnChoiceForTesting('sess-ruby-chat')?.stage).toBe('cursor:premium');

    const pawsie: AgentGroup = { ...ruby, id: 'ag-pawsie', name: 'Pawsie', folder: 'pawsavvy' };
    const pawsieTask = session({ id: 'sess-pawsie', agent_group_id: 'ag-pawsie', messaging_group_id: null });
    expect(applyProviderFallbackAtSpawn(pawsieTask, pawsie, config(), NOW)).toMatchObject({
      provider: 'cursor',
      model: 'composer-2.5',
    });

    const other: AgentGroup = { ...ruby, id: 'ag-other', name: 'Other', folder: 'other' };
    const otherWork = session({ id: 'sess-other', agent_group_id: 'ag-other', messaging_group_id: null });
    const otherChat = session({ id: 'sess-other-chat', agent_group_id: 'ag-other' });
    expect(applyProviderFallbackAtSpawn(otherWork, other, config(), NOW)).toMatchObject({
      provider: 'cursor',
      model: 'claude-sonnet-5-5',
    });
    expect(_getSpawnChoiceForTesting('sess-other')?.tier).toBe('standard');
    expect(applyProviderFallbackAtSpawn(otherChat, other, config(), NOW)).toMatchObject({
      provider: 'cursor',
      model: 'claude-opus-5-5',
    });
    expect(_getSpawnChoiceForTesting('sess-other-chat')?.tier).toBe('heavy');
  });

  it('when Cursor premium is exhausted, Ruby uses Composer', () => {
    writePlan('go');
    updateFallbackState((s) => {
      recordBlock(s, 'claude', { reason: 'quota' }, NOW);
      recordBlock(s, 'cursor:premium', { reason: 'usage' }, NOW);
    });
    const task = session({ id: 'sess-comp', messaging_group_id: null });
    expect(applyProviderFallbackAtSpawn(task, ruby, config(), NOW)).toMatchObject({
      provider: 'cursor',
      model: 'composer-2.5',
    });
  });

  it('when Opus is unavailable on Cursor, Ruby chat uses the heavy GPT model', () => {
    writePlan('go');
    process.env.PROVIDER_FALLBACK_SKIP = 'codex';
    updateFallbackState((s) => {
      recordBlock(s, 'claude', { reason: 'quota' }, NOW);
      s.unavailableModels['claude-opus-5-5'] = new Date(NOW.getTime() + 60 * MIN).toISOString();
    });
    expect(applyProviderFallbackAtSpawn(session({ id: 'sess-gpt' }), ruby, config(), NOW)).toMatchObject({
      provider: 'cursor',
      model: 'gpt-6.2-sol',
      effort: 'high',
    });
  });

  it('a session pinned to a provider is left alone', () => {
    updateFallbackState((s) => recordBlock(s, 'claude', { reason: 'quota' }, NOW));
    const cfg = config();
    expect(applyProviderFallbackAtSpawn(session({ agent_provider: 'claude' }), ruby, cfg, NOW)).toBe(cfg);
  });

  it('everything blocked: spawns on the primary (it reports again and the message is queued)', () => {
    updateFallbackState((s) => {
      for (const st of ['claude', 'codex', 'cursor:premium', 'cursor:composer'] as const) {
        recordBlock(s, st, { reason: 'usage' }, NOW);
      }
    });
    expect(applyProviderFallbackAtSpawn(session(), ruby, config(), NOW).provider).toBe('claude');
  });
});

describe('notices', () => {
  const blocks = {
    claude: {
      until: '2026-12-03T23:00:00.000Z',
      reason: 'rate_limit',
      window: 'five_hour',
      fromReset: true,
      strikes: 0,
      setAt: NOW.toISOString(),
    },
  };
  const rec = (stage: string, model: string, provider = stage.split(':')[0]) =>
    ({ agentGroupId: 'ag-ruby', stage, provider, model, tier: 'heavy', switchId: '', since: '', seenAt: '' }) as never;

  it('announces a switch with the model, tier and why', () => {
    expect(
      switchNotice(
        { groupName: 'Ruby', primary: 'claude', from: rec('claude', 'opus'), to: rec('codex', 'gpt-6-luna') },
        blocks,
        'UTC',
      ),
    ).toBe(
      'Ruby switched to **Codex** (model `gpt-6-luna`, heavy tier). Claude is out of its 5-hour usage until Dec 3, 2026, 11:00 PM.',
    );
  });

  it('announces the return', () => {
    expect(
      switchNotice(
        { groupName: 'Ruby', primary: 'claude', from: rec('codex', 'gpt-6-luna'), to: rec('claude', 'opus') },
        {},
        'UTC',
      ),
    ).toBe('Ruby is back on **Claude** (`opus`).');
  });

  it('a model or tier change on the same provider is not a notice (fork, 2026-12-18)', () => {
    expect(
      switchNotice(
        { groupName: 'Ruby', primary: 'claude', from: rec('claude', 'sonnet'), to: rec('claude', 'claude-opus-5') },
        blocks,
        'UTC',
      ),
    ).toBeNull();
  });

  it('first spawn on the primary is not a notice', () => {
    expect(
      switchNotice({ groupName: 'Ruby', primary: 'claude', from: undefined, to: rec('claude', 'opus') }, {}, 'UTC'),
    ).toBeNull();
  });

  it('words each kind of block', () => {
    const b = (reason: string, fromReset = false, window?: string) => ({
      until: '2026-12-03T23:00:00.000Z',
      reason,
      window,
      fromReset,
      strikes: 1,
      setAt: '',
    });
    expect(blockReason('claude', b('quota'), 'UTC')).toBe(
      'Claude is out of credits; trying it again after Dec 3, 2026, 11:00 PM.',
    );
    expect(blockReason('claude', b('overloaded'), 'UTC')).toMatch(/^Claude is overloaded/);
    expect(blockReason('codex', b('rate_limit', true), 'UTC')).toBe(
      'Codex is out of usage until Dec 3, 2026, 11:00 PM.',
    );
    expect(blockReason('cursor:premium', b('usage'), 'UTC')).toMatch(/^Cursor's premium-model usage is out/);
    expect(blockReason('claude', b('forced', true), 'UTC')).toMatch(/blocked for testing/);
    expect(windowLabel('seven_day_opus')).toBe('weekly Opus');
    expect(allBlockedNotice('2026-12-03T23:00:00.000Z', 'UTC')).toBe(
      'All providers are out of usage until Dec 3, 2026, 11:00 PM. Your message is queued and will run then.',
    );
  });

  it('tags only fallback records', () => {
    expect(fallbackTagFor(rec('claude', 'opus'))).toBeNull();
    expect(fallbackTagFor(rec('cursor:composer', 'composer-2.5', 'cursor'))).toBe(
      '(via Cursor Composer · composer-2.5)',
    );
  });
});

describe('provider_blocked report', () => {
  it('keeps known fields and derives the Cursor stage from the model', () => {
    expect(deriveStage('cursor', 'composer-2.5')).toBe('cursor:composer');
    expect(deriveStage('cursor', 'claude-opus-5-5')).toBe('cursor:premium');
    expect(deriveStage('opencode', undefined)).toBeNull();
    const r = sanitizeBlockReport({
      provider: 'Claude',
      stage: 'codex', // mismatched claim is ignored
      kind: 'usage',
      classification: 'rate_limit',
      resetsAt: 123,
      window: 'five_hour',
      messageIds: ['m1', 7, 'm2'],
      junk: 'x',
    });
    expect(r).toEqual({
      provider: 'claude',
      stage: 'claude',
      kind: 'usage',
      classification: 'rate_limit',
      resetsAt: 123,
      window: 'five_hour',
      model: undefined,
      messageIds: ['m1', 'm2'],
    });
    expect(sanitizeBlockReport({})).toBeNull();
  });
});

describe('switch-back sweep', () => {
  function deps(over: Partial<SweepDeps> = {}): SweepDeps & { stopped: string[]; restarted: string[] } {
    const stopped: string[] = [];
    const restarted: string[] = [];
    return {
      stopped,
      restarted,
      restart: async (s) => {
        restarted.push(s.id);
      },
      now: () => new Date(NOW.getTime() + 61 * MIN),
      isRunning: () => true,
      isIdle: async () => true,
      stop: (id) => stopped.push(id),
      getSession: async (id) => session({ id }),
      folderOf: async () => 'dm-with-tia',
      primaryOf: async () => 'claude',
      ...over,
    };
  }

  beforeEach(() => {
    writePlan('go');
    updateFallbackState((s) =>
      recordBlock(s, 'claude', { resetsAtMs: NOW.getTime() + 60 * MIN, reason: 'rate_limit' }, NOW),
    );
    applyProviderFallbackAtSpawn(session(), ruby, config(), NOW); // now on Codex
  });

  it('stops an idle fallback container once Claude reopens, and only once', async () => {
    const d = deps();
    expect(await sweepProviderFallback(d)).toBe(1);
    expect(d.stopped).toEqual(['sess-1']);
    expect(loadFallbackState().sessions['sess-1'].movePending).toBe(true);
    expect(await sweepProviderFallback(d)).toBe(0);
  });

  it('never interrupts a turn', async () => {
    const d = deps({ isIdle: async () => false });
    expect(await sweepProviderFallback(d)).toBe(0);
  });

  it('with interruptChats, restarts a busy chat session at once, and only once', async () => {
    const d = deps({ isIdle: async () => false });
    expect(await sweepProviderFallback(d, { interruptChats: true })).toBe(1);
    expect(d.restarted).toEqual(['sess-1']);
    expect(d.stopped).toEqual([]);
    expect(loadFallbackState().sessions['sess-1'].movePending).toBe(true);
    expect(await sweepProviderFallback(d, { interruptChats: true })).toBe(0);
  });

  it('with interruptChats, a busy task session still waits until idle', async () => {
    const d = deps({ isIdle: async () => false, getSession: async (id) => session({ id, messaging_group_id: null }) });
    expect(await sweepProviderFallback(d, { interruptChats: true })).toBe(0);
    expect(d.restarted).toEqual([]);
  });

  it('does nothing while Claude is still blocked', async () => {
    const d = deps({ now: () => new Date(NOW.getTime() + 10 * MIN) });
    expect(await sweepProviderFallback(d)).toBe(0);
  });

  it('moves an idle session off a stage that just got blocked (debug switch)', async () => {
    updateFallbackState((s) => {
      s.blocks.codex = {
        until: new Date(NOW.getTime() + 35 * MIN).toISOString(),
        reason: 'forced',
        fromReset: true,
        strikes: 0,
        setAt: NOW.toISOString(),
      };
    });
    const d = deps({ now: () => new Date(NOW.getTime() + 10 * MIN) });
    expect(await sweepProviderFallback(d)).toBe(1);
  });

  it('moves an idle session off Codex once Codex is skipped, while Claude is still blocked', async () => {
    process.env.PROVIDER_FALLBACK_SKIP = 'codex';
    const d = deps({ now: () => new Date(NOW.getTime() + 10 * MIN) });
    expect(await sweepProviderFallback(d)).toBe(1);
    expect(d.stopped).toEqual(['sess-1']);
  });
});

vi.setConfig({ testTimeout: 10_000 });
