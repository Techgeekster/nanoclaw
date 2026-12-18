/** `ncl claude-credits` core: Tia using Claude usage credits past the plan limit. */
import { describe, expect, it } from 'vitest';

import {
  creditsActive,
  emptyState,
  pruneState,
  recordBlock,
  startClaudeCredits,
  stopClaudeCredits,
} from './provider-fallback-core.js';

const NOW = new Date('2026-12-18T03:20:00.000Z');
const RESET = '2026-12-18T06:00:00.000Z';
const MIN = 60_000;

function blockedState(reason = 'quota') {
  const state = emptyState();
  recordBlock(state, 'claude', { resetsAtMs: Date.parse(RESET), reason, window: 'five_hour' }, NOW);
  return state;
}

describe('claude credits', () => {
  it('on clears the Claude usage block until the limit resets', () => {
    const state = blockedState();
    const result = startClaudeCredits(state, NOW);
    expect(result).toEqual({
      status: 'on',
      credits: { since: NOW.toISOString(), until: RESET, window: 'five_hour' },
    });
    expect(state.blocks.claude).toBeUndefined();
    expect(creditsActive(state, NOW)).toBe(true);
  });

  it('on also clears a window rate limit', () => {
    const state = blockedState('rate_limit');
    expect(startClaudeCredits(state, NOW).status).toBe('on');
  });

  it('on twice reports already on', () => {
    const state = blockedState();
    startClaudeCredits(state, NOW);
    expect(startClaudeCredits(state, NOW)).toMatchObject({ status: 'already_on', credits: { until: RESET } });
  });

  it('on does nothing when Claude is not blocked', () => {
    const state = emptyState();
    expect(startClaudeCredits(state, NOW)).toEqual({ status: 'not_blocked' });
    expect(state.credits).toBeUndefined();
  });

  it('on does not clear an overload or test block', () => {
    for (const reason of ['overloaded', 'forced']) {
      const state = blockedState(reason);
      expect(startClaudeCredits(state, NOW).status).toBe('not_usage');
      expect(state.blocks.claude).toBeDefined();
      expect(state.credits).toBeUndefined();
    }
  });

  it('off puts the block back until the reset', () => {
    const state = blockedState();
    startClaudeCredits(state, NOW);
    const later = new Date(NOW.getTime() + 30 * MIN);
    expect(stopClaudeCredits(state, later)).toMatchObject({ until: RESET });
    expect(state.blocks.claude).toMatchObject({ until: RESET, reason: 'quota', window: 'five_hour' });
    expect(state.credits).toBeUndefined();
  });

  it('off when credits were never on changes nothing', () => {
    const state = emptyState();
    expect(stopClaudeCredits(state, NOW)).toBeNull();
    expect(state.blocks.claude).toBeUndefined();
  });

  it('credits end at the reset and are pruned', () => {
    const state = blockedState();
    startClaudeCredits(state, NOW);
    const after = new Date(Date.parse(RESET) + MIN);
    expect(creditsActive(state, after)).toBe(false);
    pruneState(state, after);
    expect(state.credits).toBeUndefined();
  });
});
