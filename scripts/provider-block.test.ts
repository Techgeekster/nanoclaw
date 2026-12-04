import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _setFallbackPathsForTesting, loadFallbackState } from '../src/provider-fallback-core.js';
import { run } from './provider-block.js';

const NOW = new Date('2026-12-03T20:00:00.000Z');
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-block-'));
  _setFallbackPathsForTesting({ state: path.join(dir, 'state.json'), usage: path.join(dir, 'usage.json') });
});
afterEach(() => {
  _setFallbackPathsForTesting({});
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('scripts/provider-block.ts', () => {
  it('sets, shows and clears a forced block', () => {
    expect(run(['set', 'cursor', '--minutes', '5'], NOW)).toBe(
      `cursor:premium blocked until ${new Date(NOW.getTime() + 5 * 60_000).toISOString()}`,
    );
    expect(loadFallbackState().blocks['cursor:premium']?.reason).toBe('forced');
    expect(JSON.parse(run(['show'])).blocks['cursor:premium']).toBeDefined();
    run(['clear', 'all']);
    expect(loadFallbackState().blocks).toEqual({});
  });

  it('rejects bad input', () => {
    expect(() => run(['set', 'gemini'])).toThrow(/unknown stage/);
    expect(() => run(['set', 'claude', '--minutes', '-1'])).toThrow(/minutes/);
    expect(() => run(['set', 'all'])).toThrow(/one stage/);
    expect(() => run(['frob', 'claude'])).toThrow(/unknown command/);
  });
});
