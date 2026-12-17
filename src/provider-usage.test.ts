import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usageMonitorContainerEnv } from './provider-usage-config.js';
import {
  claudeResetKey,
  discordChannelId,
  discordTokenEnvKey,
  evaluateAlerts,
  formatResetAt,
  formatCursor,
  formatTopic,
  ProviderUsageService,
  sanitizeUsageUpdate,
  topicDecision,
  writeAgentUsage,
  type AlertRecord,
  type ProviderUsageDeps,
} from './provider-usage.js';

const SESSION_RESET = 'Dec 3, 10:59pm (America/Denver)';

describe('formatTopic', () => {
  it('formats all parts', () => {
    expect(
      formatTopic({
        claude: { session: { percent: 11 }, week: { percent: 14.4 }, observedAt: '' },
        chatgpt: { percent: 22, windowSeconds: 2592000, observedAt: '' },
        provider: 'claude',
      }),
    ).toBe('Claude 5h 11% · wk 14% · ChatGPT 22%/mo · on Claude');
  });
  it('omits missing parts', () => {
    expect(formatTopic({ chatgpt: { percent: 5, observedAt: '' }, provider: 'codex' })).toBe('ChatGPT 5% · on Codex');
    expect(formatTopic({})).toBe('');
  });

  describe('Cursor part', () => {
    const now = new Date('2026-12-17T20:00:00Z'); // 1pm Denver
    const base = { claude: { session: { percent: 10 }, observedAt: '' }, provider: 'claude' };
    const tz = 'America/Denver';

    it('shows Cursor ok when nothing is blocked', () => {
      expect(formatTopic(base, { status: {}, now, timezone: tz })).toBe('Claude 5h 10% · Cursor ok · on Claude');
    });

    it('shows premium out while Composer still works', () => {
      const status = { premiumUntil: '2026-12-18T04:00:00Z' }; // 9pm Denver, same day
      expect(formatCursor(status, now, tz)).toBe('Cursor premium out until 9pm');
    });

    it('shows Cursor out until the first stage reopens, with the day when not today', () => {
      const status = { premiumUntil: '2026-12-19T16:30:00Z', composerUntil: '2026-12-18T16:30:00Z' };
      expect(formatCursor(status, now, tz)).toBe('Cursor out until Dec 18 9:30am');
    });

    it('leaves Cursor out when no status is given', () => {
      expect(formatTopic(base)).toBe('Claude 5h 10% · on Claude');
    });
  });
});

describe('alerts', () => {
  const now = new Date('2026-12-03T20:00:00Z');

  it('fires once per window at ≥75%, not below', () => {
    const alerts: Record<string, AlertRecord> = {};
    const low = { observedAt: '', claude: { session: { percent: 74, resetsText: SESSION_RESET } } };
    expect(evaluateAlerts(alerts, low, now, 'America/Denver')).toEqual([]);

    const high = { observedAt: '', claude: { session: { percent: 76, resetsText: SESSION_RESET } } };
    expect(evaluateAlerts(alerts, high, now, 'America/Denver')).toEqual([
      '⚠️ Claude 5-hour usage at 76% — resets Dec 3, 10:59pm',
    ]);
    const higher = { observedAt: '', claude: { session: { percent: 90, resetsText: SESSION_RESET } } };
    expect(evaluateAlerts(alerts, higher, now, 'America/Denver')).toEqual([]);
  });

  it('re-arms on a new reset, ignores minute jitter', () => {
    const alerts: Record<string, AlertRecord> = {};
    const mk = (resetsText: string) => ({ observedAt: '', claude: { week: { percent: 80, resetsText } } });
    expect(evaluateAlerts(alerts, mk('Dec 8, 2:59am (America/Denver)'), now)).toHaveLength(1);
    expect(evaluateAlerts(alerts, mk('Dec 8, 3am (America/Denver)'), now)).toHaveLength(0);
    expect(evaluateAlerts(alerts, mk('Dec 15, 2:59am (America/Denver)'), now)).toEqual([
      '⚠️ Claude weekly usage at 80% — resets Dec 15, 2:59am',
    ]);
  });

  it('ChatGPT monthly alert with local reset time, keyed by reset_at', () => {
    const alerts: Record<string, AlertRecord> = {};
    const resetAt = Date.parse('2027-01-02T22:15:00Z') / 1000;
    const u = { observedAt: '', chatgpt: { percent: 75, resetAt, windowSeconds: 2592000 } };
    expect(evaluateAlerts(alerts, u, now, 'America/Denver')).toEqual([
      '⚠️ ChatGPT (Codex) monthly usage at 75% — resets Sat, Jan 2, 3:15 PM',
    ]);
    expect(evaluateAlerts(alerts, u, now, 'America/Denver')).toEqual([]);
    const next = { ...u, chatgpt: { ...u.chatgpt, resetAt: resetAt + 2592000 } };
    expect(evaluateAlerts(alerts, next, now, 'America/Denver')).toHaveLength(1);
  });

  it('windows are independent (Fable)', () => {
    const alerts: Record<string, AlertRecord> = {};
    const u = {
      observedAt: '',
      claude: { week: { percent: 10, resetsText: 'Dec 8, 3am' }, fable: { percent: 75, resetsText: 'Dec 8, 3am' } },
    };
    expect(evaluateAlerts(alerts, u, now)).toEqual(['⚠️ Claude Fable weekly usage at 75% — resets Dec 8, 3am']);
  });

  it('claudeResetKey rounds to the hour', () => {
    expect(claudeResetKey('Dec 8, 2:59am (America/Denver)')).toBe(claudeResetKey('Dec 8, 3am'));
    expect(claudeResetKey('Dec 3, 10:59pm')).not.toBe(claudeResetKey('Dec 4, 10:59pm'));
  });

  it('formatResetAt uses the given timezone', () => {
    expect(formatResetAt(Date.parse('2027-01-02T22:15:00Z') / 1000, 'America/Denver')).toBe('Sat, Jan 2, 3:15 PM');
  });
});

describe('topic rate limiting', () => {
  const t0 = Date.parse('2026-12-03T20:00:00Z');
  it('skips unchanged text, waits inside 5 minutes, patches after', () => {
    expect(topicDecision(undefined, 'a', t0)).toEqual({ kind: 'patch' });
    const prev = { text: 'a', at: new Date(t0).toISOString() };
    expect(topicDecision(prev, 'a', t0 + 10 * 60_000)).toEqual({ kind: 'skip' });
    expect(topicDecision(prev, 'b', t0 + 60_000)).toEqual({ kind: 'wait', ms: 4 * 60_000 });
    expect(topicDecision(prev, 'b', t0 + 5 * 60_000)).toEqual({ kind: 'patch' });
  });
});

describe('helpers', () => {
  it('sanitizeUsageUpdate drops unknown fields', () => {
    const u = sanitizeUsageUpdate({
      action: 'usage_update',
      observedAt: '2026-12-03T20:00:00Z',
      email: 'x@example.com',
      chatgpt: { percent: 3, plan: 'go', user_id: 'u1' },
      claude: { session: { percent: 'nope' } },
    });
    expect(u).toEqual({ observedAt: '2026-12-03T20:00:00Z', chatgpt: { percent: 3, plan: 'go' } });
    expect(sanitizeUsageUpdate({ claude: {} })).toBeNull();
  });
  it('discord ids and token keys', () => {
    expect(discordChannelId('discord:123:456')).toBe('456');
    expect(discordChannelId('discord:@me:456')).toBeNull();
    expect(discordTokenEnvKey('discord')).toBe('DISCORD_BOT_TOKEN');
    expect(discordTokenEnvKey('discord-ha')).toBe('DISCORD_BOT_TOKEN_HA');
    expect(discordTokenEnvKey('slack')).toBeNull();
  });
});

describe('group allow-list (container env)', () => {
  const prev = process.env.USAGE_MONITOR_GROUPS;
  afterEach(() => {
    if (prev === undefined) delete process.env.USAGE_MONITOR_GROUPS;
    else process.env.USAGE_MONITOR_GROUPS = prev;
  });
  it('enables only listed folders', () => {
    process.env.USAGE_MONITOR_GROUPS = ' dm-with-tia , other ';
    expect(usageMonitorContainerEnv('dm-with-tia')).toEqual({ NANOCLAW_USAGE_MONITOR: '1' });
    expect(usageMonitorContainerEnv('paw-savvy')).toEqual({});
    delete process.env.USAGE_MONITOR_GROUPS;
    expect(usageMonitorContainerEnv('dm-with-tia')).toEqual({});
  });
});

describe('ProviderUsageService', () => {
  let dir: string;
  let clock: number;
  let dms: string[];
  let calls: Array<{ method: string; url: string; token: string; body?: string }>;
  let scheduled: Array<{ ms: number; fn: () => void }>;
  let patchStatus: Record<string, number>;

  function service(overrides: Partial<ProviderUsageDeps> = {}) {
    return new ProviderUsageService({
      statePath: path.join(dir, 'provider-usage.json'),
      now: () => new Date(clock),
      timezone: 'America/Denver',
      fetch: (async (url: string, init: RequestInit) => {
        const token = String((init.headers as Record<string, string>).Authorization).replace('Bot ', '');
        calls.push({ method: init.method!, url, token, body: init.body as string | undefined });
        if (init.method === 'GET') {
          const id = url.split('/').pop();
          return new Response(JSON.stringify({ name: id === '111' ? 'general' : 'random' }), { status: 200 });
        }
        return new Response('{}', { status: patchStatus[token] ?? 200 });
      }) as unknown as typeof fetch,
      allowedFolder: async (id) => id === 'ag-ruby',
      providerOf: async () => 'claude',
      sendOwnerDm: async (text) => {
        dms.push(text);
      },
      discordChannels: async () =>
        new Map([
          ['111', ['discord-ha', 'discord']],
          ['222', ['discord']],
        ]),
      topicChannelNames: () => new Set(['general']),
      tokenFor: (instance) => `tok-${instance}`,
      schedule: (ms, fn) => {
        scheduled.push({ ms, fn });
      },
      ...overrides,
    });
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-usage-'));
    clock = Date.parse('2026-12-03T20:00:00Z');
    dms = [];
    calls = [];
    scheduled = [];
    patchStatus = {};
  });

  const update = (session: number) => ({
    action: 'usage_update',
    observedAt: new Date(clock).toISOString(),
    claude: { session: { percent: session, resetsText: SESSION_RESET }, week: { percent: 14 } },
    chatgpt: { percent: 22, windowSeconds: 2592000, resetAt: 1798928114 },
  });

  it('rejects groups not on the allow-list', async () => {
    const svc = service();
    await svc.handle(update(90), 'ag-other');
    expect(dms).toEqual([]);
    expect(calls).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'provider-usage.json'))).toBe(false);
  });

  it('persists, alerts once, and patches only the named channel; falls back on 403', async () => {
    patchStatus['tok-discord-ha'] = 403;
    const svc = service();
    await svc.handle(update(80), 'ag-ruby');
    expect(dms).toEqual(['⚠️ Claude 5-hour usage at 80% — resets Dec 3, 10:59pm']);

    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches.map((p) => p.token)).toEqual(['tok-discord-ha', 'tok-discord']);
    expect(patches.every((p) => p.url.endsWith('/channels/111'))).toBe(true);
    expect(JSON.parse(patches[1].body!)).toEqual({ topic: 'Claude 5h 80% · wk 14% · ChatGPT 22%/mo · on Claude' });

    const state = JSON.parse(fs.readFileSync(path.join(dir, 'provider-usage.json'), 'utf8'));
    expect(state.topics['111'].instance).toBe('discord');
    expect(JSON.stringify(state)).not.toContain('action');

    // Same numbers again: no alert, no patch.
    calls = [];
    clock += 10 * 60_000;
    await svc.handle(update(80), 'ag-ruby');
    expect(dms).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
  });

  it('defers a changed topic inside the 5-minute window, then applies it', async () => {
    const svc = service();
    await svc.handle(update(10), 'ag-ruby');
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);

    calls = [];
    clock += 2 * 60_000;
    await svc.handle(update(12), 'ag-ruby');
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].ms).toBe(3 * 60_000 + 1000);

    clock += 3 * 60_000 + 1000;
    scheduled[0].fn();
    await vi.waitFor(() => expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1));
    // The working instance is cached: the first PATCH after a success uses it.
    expect(calls.find((c) => c.method === 'PATCH')!.token).toBe('tok-discord-ha');
  });

  it('a failing Discord call never throws', async () => {
    const svc = service({
      fetch: (async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch,
    });
    await expect(svc.handle(update(10), 'ag-ruby')).resolves.toBeUndefined();
  });
});

describe('writeAgentUsage', () => {
  it('writes the usage numbers into every group folder, without alerts or topics', () => {
    const groups = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-groups-'));
    fs.mkdirSync(path.join(groups, 'a'));
    fs.mkdirSync(path.join(groups, 'b'));
    fs.writeFileSync(path.join(groups, 'not-a-dir.txt'), 'x');
    writeAgentUsage(groups, {
      alerts: { 'claude.session': { reset: 'x', percent: 76, at: 'y' } },
      topics: {},
      provider: 'claude',
      claude: {
        session: { percent: 73, resetsText: SESSION_RESET },
        fable: { percent: 0, resetsText: 'Dec 22, 3am (America/Denver)' },
        observedAt: '2026-12-17T18:29:39.988Z',
      },
    });
    for (const folder of ['a', 'b']) {
      const got = JSON.parse(fs.readFileSync(path.join(groups, folder, '.usage.json'), 'utf8'));
      expect(got.claude.session.percent).toBe(73);
      expect(got.claude.fable.resetsText).toContain('Dec 22');
      expect(got.provider).toBe('claude');
      expect(got.alerts).toBeUndefined();
    }
    fs.rmSync(groups, { recursive: true, force: true });
  });

  it('does nothing when the groups folder is missing', () => {
    expect(() => writeAgentUsage('/nonexistent/groups-dir', { alerts: {}, topics: {} })).not.toThrow();
  });
});
