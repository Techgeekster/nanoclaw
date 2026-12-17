import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./provider-usage.js', () => ({ providerUsage: { handle: vi.fn() } }));
vi.mock('./db/agent-groups.js', () => ({ getAgentGroupByFolder: vi.fn() }));

import { parseClaudeUsage, pollClaudeUsage, resetClaudeUsagePoller, type PollDeps } from './provider-usage-claude.js';

const TEXT = [
  'You are currently using your subscription to power your Claude Code usage',
  '',
  'Current session: 11% used · resets Dec 3, 10:59pm (America/Denver)',
  'Current week (all models): 14% used · resets Dec 8, 2:59am (America/Denver)',
  'Current week (Fable): 0% used · resets Dec 8, 3am (America/Denver)',
  '',
  "What's contributing to your usage?",
].join('\n');

const COST_SUMMARY = 'Total cost: $0.0000 Total duration (API): 0s Total duration (wall): 0s Usage: 0 input, 0 output';

function deps(over: Partial<PollDeps> = {}): PollDeps & { handle: ReturnType<typeof vi.fn> } {
  return {
    run: async () => TEXT,
    groups: () => new Set(['dm-with-tia']),
    groupIdFor: async () => 'ag-ruby',
    handle: vi.fn(async () => {}),
    now: () => new Date('2026-12-04T05:00:00Z'),
    ...over,
  } as PollDeps & { handle: ReturnType<typeof vi.fn> };
}

describe('parseClaudeUsage', () => {
  it('reads all three windows', () => {
    expect(parseClaudeUsage(TEXT)).toEqual({
      session: { percent: 11, resetsText: 'Dec 3, 10:59pm (America/Denver)' },
      week: { percent: 14, resetsText: 'Dec 8, 2:59am (America/Denver)' },
      fable: { percent: 0, resetsText: 'Dec 8, 3am (America/Denver)' },
    });
  });

  it('reads the newer format with elapsed-time parts (Claude Code 2.1.34x)', () => {
    const text = [
      'Current session: 26% used · 1h 42m of 5h · resets Dec 15, 2:20am (America/Denver)',
      'Current week (all models): 31% used · day 7 of 7 · resets Dec 15, 3am (America/Denver)',
      'Current week (Fable): 0% used · resets Dec 15, 3am (America/Denver)',
    ].join('\n');
    expect(parseClaudeUsage(text)).toEqual({
      session: { percent: 26, resetsText: 'Dec 15, 2:20am (America/Denver)' },
      week: { percent: 31, resetsText: 'Dec 15, 3am (America/Denver)' },
      fable: { percent: 0, resetsText: 'Dec 15, 3am (America/Denver)' },
    });
  });

  it('rejects the cost summary Claude Code prints without a subscription', () => {
    expect(parseClaudeUsage(COST_SUMMARY)).toBeNull();
  });
});

describe('pollClaudeUsage', () => {
  beforeEach(() => resetClaudeUsagePoller());

  it('is off when no group is monitored', async () => {
    const d = deps({ groups: () => new Set() });
    expect(await pollClaudeUsage(d)).toBe('off');
    expect(d.handle).not.toHaveBeenCalled();
  });

  it('sends the parsed numbers as a usage update for the first monitored group', async () => {
    const d = deps();
    expect(await pollClaudeUsage(d)).toBe('sent');
    expect(d.handle).toHaveBeenCalledWith(
      { observedAt: '2026-12-04T05:00:00.000Z', claude: parseClaudeUsage(TEXT) },
      'ag-ruby',
    );
  });

  it('does not resend unchanged numbers', async () => {
    const d = deps();
    await pollClaudeUsage(d);
    expect(await pollClaudeUsage(d)).toBe('unchanged');
    expect(d.handle).toHaveBeenCalledTimes(1);
  });

  it('never throws when the CLI fails or prints something else', async () => {
    expect(await pollClaudeUsage(deps({ run: async () => Promise.reject(new Error('ENOENT')) }))).toBe('failed');
    expect(await pollClaudeUsage(deps({ run: async () => COST_SUMMARY }))).toBe('failed');
  });
});
