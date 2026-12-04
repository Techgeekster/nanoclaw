import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getUndeliveredMessages } from './db/messages-out.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { runPollLoop } from './poll-loop.js';
import {
  applyProviderFallback,
  checkProviderBlock,
  classifyProviderBlock,
  isProviderBlockedError,
  mergeCodexRtkHook,
  mergeCursorRtkHook,
  parseResetFromText,
  PendingInputs,
  resolveTaskModel,
  rtkHookCommand,
  trackQueryInputs,
  wireRtk,
  type ReportDeps,
  withFallbackNote,
} from './provider-fallback.js';
import type { RunnerConfig } from './config.js';
import type { AgentProvider, ProviderEvent } from './providers/types.js';

const NOW = Date.parse('2026-12-03T20:00:00.000Z');
const err = (message: string, classification?: string): ProviderEvent => ({
  type: 'error',
  message,
  retryable: false,
  classification,
});
const failed = (error: string): ProviderEvent => ({ type: 'result', text: null, isError: true, error });

describe('classifyProviderBlock', () => {
  it('Claude rate_limit / quota events, with the window and reset', () => {
    const b = classifyProviderBlock(
      'claude',
      err('Rate limit [five_hour] (resets 2026-12-03T23:00:00.000Z)', 'rate_limit'),
      'claude',
      NOW,
    );
    expect(b).toMatchObject({ kind: 'usage', classification: 'rate_limit', window: 'five_hour' });
    expect(b?.resetsAt).toBe(Date.parse('2026-12-03T23:00:00.000Z'));
    expect(classifyProviderBlock('claude', err('Out of credits', 'quota'))?.classification).toBe('quota');
  });

  it('Claude API overload (529) at the end of the retries', () => {
    expect(classifyProviderBlock('claude', failed('API Error: 529 {"type":"overloaded_error"}'))?.classification).toBe(
      'overloaded',
    );
  });

  it('Claude Code usage-limit text with an epoch reset', () => {
    const b = classifyProviderBlock('claude', failed('Claude AI usage limit reached|1796342400'), 'claude', NOW);
    expect(b?.resetsAt).toBe(1796342400 * 1000);
  });

  it('never fires on auth errors, timeouts, tool errors or retries', () => {
    expect(classifyProviderBlock('claude', failed('Invalid API key · Please run /login'))).toBeNull();
    expect(classifyProviderBlock('claude', err('API retry', undefined))).toBeNull();
    expect(classifyProviderBlock('claude', failed('Request timed out'))).toBeNull();
    expect(classifyProviderBlock('codex', err('401 Unauthorized: please log in', 'auth'))).toBeNull();
    expect(classifyProviderBlock('codex', err('Turn timed out after 600s'))).toBeNull();
    expect(classifyProviderBlock('cursor', failed('Shell command failed with exit code 1'))).toBeNull();
    expect(classifyProviderBlock('claude', { type: 'result', text: 'fine' })).toBeNull();
  });

  it('Codex quota and usage-limit errors, with a relative reset', () => {
    const b = classifyProviderBlock(
      'codex',
      err("You've hit your usage limit. Try again in 2 hours 30 minutes."),
      'codex',
      NOW,
    );
    expect(b).toMatchObject({ kind: 'usage', classification: 'rate_limit' });
    expect(b?.resetsAt).toBe(NOW + 150 * 60_000);
    expect(classifyProviderBlock('codex', err('Quota exceeded: insufficient credits', 'quota'))?.classification).toBe(
      'quota',
    );
  });

  it('Cursor usage limits, and a premium model Cursor will not serve', () => {
    expect(
      classifyProviderBlock(
        'cursor',
        err('You have hit the usage limit for premium models', 'resource_exhausted'),
        'cursor:premium',
      )?.kind,
    ).toBe('usage');
    expect(classifyProviderBlock('cursor', failed('Rate limit exceeded (429)'), 'cursor:composer')?.kind).toBe('usage');
    expect(classifyProviderBlock('cursor', err('bad model', 'invalid_model'), 'cursor:premium')?.kind).toBe(
      'model_unavailable',
    );
    expect(
      classifyProviderBlock('cursor', failed('Model claude-fable-5-2 is not available on your plan'), 'cursor:premium')
        ?.kind,
    ).toBe('model_unavailable');
    // On the composer stage there is nothing to swap to.
    expect(classifyProviderBlock('cursor', err('bad model', 'invalid_model'), 'cursor:composer')).toBeNull();
  });
});

describe('parseResetFromText', () => {
  it('reads ISO, epoch and relative resets; ignores past times', () => {
    expect(parseResetFromText('resets 2026-12-04T01:00:00Z', NOW)).toBe(Date.parse('2026-12-04T01:00:00Z'));
    expect(parseResetFromText('resets 2020-01-01T00:00:00Z', NOW)).toBeUndefined();
    expect(parseResetFromText('limit|1796342400000', NOW)).toBe(1796342400000);
    expect(parseResetFromText('please try again in 3 days, 4 hours', NOW)).toBe(NOW + (3 * 24 + 4) * 3600_000);
    expect(parseResetFromText('retry in 45m', NOW)).toBe(NOW + 45 * 60_000);
    expect(parseResetFromText('no reset here', NOW)).toBeUndefined();
  });
});

describe('config override and task models', () => {
  const base = (): RunnerConfig => ({
    provider: 'claude',
    assistantName: 'Ruby',
    groupName: '',
    agentGroupId: 'ag',
    maxMessagesPerPrompt: 10,
    mcpServers: {},
    model: 'opus',
    speed: 'fast',
  });

  it('applies the host override in place', () => {
    const cfg = base();
    const out = applyProviderFallback(cfg, {
      NANOCLAW_FALLBACK_PROVIDER: 'codex',
      NANOCLAW_FALLBACK_MODEL: 'gpt-6-luna',
      NANOCLAW_FALLBACK_EFFORT: 'high',
    });
    expect(out).toBe(cfg);
    expect(cfg).toMatchObject({ provider: 'codex', model: 'gpt-6-luna', effort: 'high', speed: undefined });
    const untouched = base();
    applyProviderFallback(untouched, {});
    expect(untouched.provider).toBe('claude');
  });

  it('resolves aliases and tier names on the running provider', () => {
    const tiers = JSON.stringify({
      light: 'claude-haiku-5-5',
      standard: 'claude-sonnet-5-5',
      heavy: 'claude-opus-5-5',
      premium: 'claude-fable-5-2',
    });
    expect(resolveTaskModel('sonnet', 'cursor', { NANOCLAW_MODEL_TIERS: tiers })).toBe('claude-sonnet-5-5');
    expect(resolveTaskModel('heavy', 'cursor', { NANOCLAW_MODEL_TIERS: tiers })).toBe('claude-opus-5-5');
    expect(resolveTaskModel('heavy', 'claude', {})).toBe('opus');
    expect(resolveTaskModel('haiku', 'claude', {})).toBe('haiku');
    expect(resolveTaskModel('standard', 'codex', { NANOCLAW_MODEL_TIERS: tiers })).toBeUndefined();
    expect(resolveTaskModel('claude-sonnet-4-5', 'claude', {})).toBe('claude-sonnet-4-5');
    expect(resolveTaskModel(undefined, 'claude', {})).toBeUndefined();
  });
});

describe('checkProviderBlock', () => {
  function deps(
    env: NodeJS.ProcessEnv,
  ): ReportDeps & { written: Array<Record<string, unknown>>; reclaimed: string[][] } {
    const written: Array<Record<string, unknown>> = [];
    const reclaimed: string[][] = [];
    return {
      env,
      written,
      reclaimed,
      write: async (msg) => {
        written.push(JSON.parse(msg.content));
      },
      reclaim: (ids) => reclaimed.push(ids),
    };
  }
  const query = { abort: () => {} };

  it('does nothing when fallback is off', async () => {
    trackQueryInputs(['m1']);
    const d = deps({});
    await checkProviderBlock('claude', err('Rate limit', 'rate_limit'), query, d);
    expect(d.written).toEqual([]);
  });

  it('reports the block with every unanswered message, re-claims follow-ups, and throws', async () => {
    const inputs = trackQueryInputs(['m1']);
    const d = deps({ NANOCLAW_PROVIDER_FALLBACK: '1', NANOCLAW_FALLBACK_STAGE: 'claude' });
    await checkProviderBlock('claude', { type: 'result', text: 'answer to m1' }, query, d); // m1 answered
    inputs.pushed(['m2']);
    inputs.pushed(['m3']);
    let aborted = false;
    const thrown = await checkProviderBlock(
      'claude',
      err('Rate limit [five_hour] (resets 2099-01-01T00:00:00.000Z)', 'rate_limit'),
      { abort: () => (aborted = true) },
      d,
    ).catch((e: unknown) => e);
    expect(isProviderBlockedError(thrown)).toBe(true);
    expect(aborted).toBe(true);
    expect(d.reclaimed).toEqual([['m2', 'm3']]);
    expect(d.written).toEqual([
      expect.objectContaining({
        action: 'provider_blocked',
        provider: 'claude',
        stage: 'claude',
        kind: 'usage',
        classification: 'rate_limit',
        window: 'five_hour',
        resetsAt: Date.parse('2099-01-01T00:00:00.000Z'),
        messageIds: ['m2', 'm3'],
      }),
    ]);
  });

  it('PendingInputs answers oldest first', () => {
    const p = new PendingInputs(['a']);
    p.pushed(['b']);
    p.answered();
    expect(p.ids()).toEqual(['b']);
    expect(p.followUpIds()).toEqual(['b']);
  });
});

describe('poll loop: a usage block leaves the message pending and sends no notice', () => {
  beforeEach(() => {
    initTestSessionDb();
    getInboundDb().exec(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id)
       VALUES ('main', 'Main', 'channel', 'slack', 'channel-1')`,
    );
    process.env.NANOCLAW_PROVIDER_FALLBACK = '1';
    process.env.NANOCLAW_FALLBACK_STAGE = 'claude';
  });
  afterEach(() => {
    closeSessionDb();
    delete process.env.NANOCLAW_PROVIDER_FALLBACK;
    delete process.env.NANOCLAW_FALLBACK_STAGE;
  });

  it('reports provider_blocked and keeps the claim', async () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
         VALUES ('request-a', 'chat', ?, 'pending', 1, 'channel-1', 'slack', 'thread-a', ?)`,
      )
      .run(new Date().toISOString(), JSON.stringify({ text: 'hello' }));
    const controller = new AbortController();
    const provider: AgentProvider = {
      registerMemorySessionHook: () => {},
      isSessionInvalid: () => false,
      query: () => ({
        events: (async function* (): AsyncGenerator<ProviderEvent> {
          yield { type: 'activity' };
          yield err('Rate limit [five_hour] (resets 2099-01-01T00:00:00.000Z)', 'rate_limit');
          yield { type: 'result', text: null, isError: true, error: 'should never be reached' };
        })(),
        push: () => {},
        end: () => {},
        abort: () => {},
      }),
    };
    const loop = runPollLoop({ provider, providerName: 'claude', cwd: '/workspace/agent', signal: controller.signal });
    const deadline = Date.now() + 3000;
    while (!getUndeliveredMessages().some((r) => r.kind === 'system') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    controller.abort();
    await loop;

    const rows = getUndeliveredMessages();
    const system = rows.filter((r) => r.kind === 'system').map((r) => JSON.parse(r.content));
    expect(system).toHaveLength(1);
    expect(system[0]).toMatchObject({ action: 'provider_blocked', provider: 'claude', messageIds: ['request-a'] });
    expect(rows.filter((r) => r.kind === 'chat')).toEqual([]);
    const ack = getOutboundDb().prepare("SELECT status FROM processing_ack WHERE message_id = 'request-a'").get() as {
      status: string;
    } | null;
    expect(ack?.status).toBe('processing');
  });
});

describe('rtk hooks for Codex and Cursor', () => {
  it('adds the guarded Codex PreToolUse entry once, keeping existing hooks', () => {
    const existing = JSON.stringify({ hooks: { SessionStart: [{ matcher: 'startup', hooks: [] }] } });
    const once = mergeCodexRtkHook(existing)!;
    const twice = mergeCodexRtkHook(once)!;
    expect(twice).toBe(once);
    const doc = JSON.parse(once);
    expect(doc.hooks.SessionStart).toHaveLength(1);
    expect(doc.hooks.PreToolUse).toEqual([
      { matcher: 'Bash', hooks: [{ type: 'command', command: rtkHookCommand('codex'), timeout: 10 }] },
    ]);
    expect(rtkHookCommand('codex')).toBe(
      'test -x /workspace/extra/rtk/rtk && exec /workspace/extra/rtk/rtk hook codex; exit 0',
    );
    expect(mergeCodexRtkHook('[1]')).toBeNull();
  });

  it('adds the guarded Cursor preToolUse entry once, keeping memory hooks', () => {
    const existing = JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: 'bun hook.ts' }] } });
    const once = mergeCursorRtkHook(existing)!;
    expect(mergeCursorRtkHook(once)).toBe(once);
    const doc = JSON.parse(once);
    expect(doc.hooks.sessionStart).toEqual([{ command: 'bun hook.ts' }]);
    expect(doc.hooks.preToolUse).toEqual([{ command: rtkHookCommand('cursor'), matcher: 'Shell' }]);
  });

  it('wires PATH and the hook file only for Codex/Cursor and only when rtk is mounted', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rtk-wire-'));
    const rtkDir = path.join(tmp, 'rtk');
    const home = path.join(tmp, 'home');
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
    expect(wireRtk('codex', { env, home, rtkDir })).toBe(false);
    fs.mkdirSync(rtkDir);
    fs.writeFileSync(path.join(rtkDir, 'rtk'), '');
    expect(wireRtk('claude', { env, home, rtkDir })).toBe(false);
    expect(wireRtk('codex', { env, home, rtkDir })).toBe(true);
    expect(env.PATH).toBe(`${rtkDir}:/usr/bin:/bin`);
    expect(JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8')).hooks.PreToolUse).toHaveLength(
      1,
    );
    expect(wireRtk('cursor', { env, home, rtkDir })).toBe(true);
    expect(env.PATH).toBe(`${rtkDir}:/usr/bin:/bin`);
    expect(JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'hooks.json'), 'utf8')).hooks.preToolUse).toHaveLength(
      1,
    );
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('fallback note in the system prompt', () => {
  it('says where the session runs, and that Codex has no sub-agents', () => {
    expect(withFallbackNote('base', 'claude', {})).toBe('base');
    const codex = withFallbackNote('base', 'codex', {
      NANOCLAW_FALLBACK_PROVIDER: 'codex',
      NANOCLAW_FALLBACK_MODEL: 'gpt-6-luna',
      NANOCLAW_FALLBACK_STAGE: 'codex',
    });
    expect(codex).toStartWith('base\n\nYou are running on Codex (model gpt-6-luna)');
    expect(codex).toContain('no sub-agents');
    const composer = withFallbackNote('base', 'cursor', {
      NANOCLAW_FALLBACK_PROVIDER: 'cursor',
      NANOCLAW_FALLBACK_MODEL: 'composer-2.5',
      NANOCLAW_FALLBACK_STAGE: 'cursor:composer',
    });
    expect(composer).toContain('Cursor Composer (model composer-2.5)');
    expect(composer).not.toContain('no sub-agents');
  });
});
