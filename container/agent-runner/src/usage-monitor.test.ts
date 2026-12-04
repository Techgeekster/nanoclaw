import { describe, expect, test } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  changedSources,
  parseClaudeUsage,
  parseWhamUsage,
  runUsageCheck,
  StateStore,
  type ChatgptUsage,
  type ClaudeUsage,
} from './usage-monitor.js';

const USAGE_TEXT =
  'Current session: 11% used · resets Dec 3, 10:59pm (America/Denver)\n' +
  'Current week (all models): 14% used · resets Dec 8, 2:59am (America/Denver)\n' +
  'Current week (Fable): 0% used · resets Dec 8, 3am (America/Denver)\n\n' +
  "What's contributing to your usage\n  Current session: 99% used by something else\n";

describe('parseClaudeUsage', () => {
  test('parses the three windows', () => {
    expect(parseClaudeUsage(USAGE_TEXT)).toEqual({
      session: { percent: 11, resetsText: 'Dec 3, 10:59pm (America/Denver)' },
      week: { percent: 14, resetsText: 'Dec 8, 2:59am (America/Denver)' },
      fable: { percent: 0, resetsText: 'Dec 8, 3am (America/Denver)' },
    });
  });

  test('missing reset and Fable line', () => {
    expect(parseClaudeUsage('Current session: 5.5% used\nCurrent week (all models): 40% used')).toEqual({
      session: { percent: 5.5 },
      week: { percent: 40 },
    });
  });

  test('unrecognized text → null', () => {
    expect(parseClaudeUsage('Unknown command: /usage')).toBeNull();
    expect(parseClaudeUsage('')).toBeNull();
  });
});

describe('parseWhamUsage', () => {
  test('reads only plan and primary window', () => {
    const json = {
      plan_type: 'go',
      email: 'someone@example.com',
      user_id: 'user-123',
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: {
          used_percent: 22,
          limit_window_seconds: 2592000,
          reset_after_seconds: 2575582,
          reset_at: 1798928114,
        },
        secondary_window: null,
      },
    };
    const parsed = parseWhamUsage(json);
    expect(parsed).toEqual({ percent: 22, resetAt: 1798928114, windowSeconds: 2592000, plan: 'go' });
    expect(JSON.stringify(parsed)).not.toContain('example.com');
    expect(JSON.stringify(parsed)).not.toContain('user-123');
  });

  test('malformed → null', () => {
    expect(parseWhamUsage(null)).toBeNull();
    expect(parseWhamUsage({ rate_limit: null })).toBeNull();
    expect(parseWhamUsage({ rate_limit: { primary_window: { used_percent: 'x' } } })).toBeNull();
  });
});

describe('changedSources', () => {
  const claude: ClaudeUsage = { session: { percent: 1 } };
  const chatgpt: ChatgptUsage = { percent: 2 };
  test('first time everything is changed', () => {
    const c = changedSources({ claude, chatgpt });
    expect(c.claude).toBeDefined();
    expect(c.chatgpt).toBeDefined();
  });
  test('same values → nothing changed; key order does not matter', () => {
    const first = changedSources({ claude, chatgpt });
    const again = changedSources(
      { claude: { session: { percent: 1 } }, chatgpt: { percent: 2 } },
      { claude: first.claude, chatgpt: first.chatgpt },
    );
    expect(again).toEqual({});
  });
  test('a missing source is not a change', () => {
    const first = changedSources({ claude, chatgpt });
    expect(changedSources({ claude, chatgpt: null }, first)).toEqual({});
  });
});

describe('runUsageCheck', () => {
  function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-test-'));
    const store = new StateStore(path.join(dir, 'state.json'));
    const sent: Record<string, unknown>[] = [];
    let now = 1_000_000_000;
    let claude: ClaudeUsage | null = { session: { percent: 10 } };
    let chatgpt: ChatgptUsage | null = { percent: 20 };
    const deps = {
      now: () => now,
      store,
      collectClaude: async () => claude,
      collectChatgpt: async () => chatgpt,
      send: async (p: Record<string, unknown>) => {
        sent.push(p);
      },
    };
    return {
      deps,
      sent,
      advance: (ms: number) => (now += ms),
      setClaude: (c: ClaudeUsage | null) => (claude = c),
      setChatgpt: (c: ChatgptUsage | null) => (chatgpt = c),
    };
  }

  test('sends once, then only on change; throttles within the interval', async () => {
    const t = setup();
    expect(await runUsageCheck(t.deps)).toBe('sent');
    expect(t.sent[0]).toMatchObject({
      action: 'usage_update',
      claude: { session: { percent: 10 } },
      chatgpt: { percent: 20 },
    });

    t.advance(60_000);
    expect(await runUsageCheck(t.deps)).toBe('throttled');

    t.advance(5 * 60_000);
    expect(await runUsageCheck(t.deps)).toBe('unchanged');

    t.advance(5 * 60_000);
    t.setChatgpt({ percent: 21 });
    expect(await runUsageCheck(t.deps)).toBe('sent');
    expect(t.sent).toHaveLength(2);
  });

  test('a failing source is skipped, not thrown', async () => {
    const t = setup();
    t.deps.collectClaude = async () => {
      throw new Error('boom');
    };
    expect(await runUsageCheck(t.deps)).toBe('sent');
    expect(t.sent[0].claude).toBeUndefined();
    expect(t.sent[0].chatgpt).toEqual({ percent: 20 });
  });

  test('both sources empty → nothing sent', async () => {
    const t = setup();
    t.setClaude(null);
    t.setChatgpt(null);
    expect(await runUsageCheck(t.deps)).toBe('empty');
    expect(t.sent).toHaveLength(0);
  });

  test('a second container sharing the state file is throttled', async () => {
    const t = setup();
    expect(await runUsageCheck(t.deps)).toBe('sent');
    const sibling = { ...t.deps, store: new StateStore((t.deps.store as unknown as { filePath: string }).filePath) };
    t.advance(30_000);
    expect(await runUsageCheck(sibling)).toBe('throttled');
  });
});
