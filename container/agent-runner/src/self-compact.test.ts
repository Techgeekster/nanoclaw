// fork: self-compact (2026-12-17).
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { initTestSessionDb, closeSessionDb, getInboundDb } from './mailbox/sqlite/connection.js';
import { MockProvider } from './providers/mock.js';
import { runPollLoop } from './poll-loop.js';
import { compactFlagPath, compactRequested, consumeCompactRequest, requestCompact } from './self-compact.js';

let dir: string;

beforeEach(() => {
  initTestSessionDb();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-compact-'));
  process.env.NANOCLAW_COMPACT_FLAG_PATH = path.join(dir, '.compact-requested');
});

afterEach(() => {
  closeSessionDb();
  delete process.env.NANOCLAW_COMPACT_FLAG_PATH;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('compact request flag', () => {
  it('consumes once, with and without a focus', () => {
    expect(consumeCompactRequest()).toBeNull();
    requestCompact('  keep open PRs\n and wave status ');
    expect(compactRequested()).toBe(true);
    expect(consumeCompactRequest()).toBe('/compact keep open PRs and wave status');
    expect(fs.existsSync(compactFlagPath())).toBe(false);
    expect(consumeCompactRequest()).toBeNull();
    requestCompact();
    expect(consumeCompactRequest()).toBe('/compact');
  });
});

describe('poll loop — self-compact', () => {
  async function run(native: boolean): Promise<string[]> {
    const prompts: string[] = [];
    const provider = new MockProvider({}, (prompt) => {
      prompts.push(prompt);
      if (prompt.includes('wrap up')) requestCompact('keep the plan');
      return prompt.startsWith('/compact') ? '' : '<message to="discord-test">done</message>';
    });
    (provider as unknown as { supportsNativeSlashCommands: boolean }).supportsNativeSlashCommands = native;
    insertChat('m1', 'wrap up for today');
    const controller = new AbortController();
    const loop = runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal: controller.signal });
    try {
      await waitFor(() => prompts.length >= 1 && !compactRequested(), 5000);
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      controller.abort();
      await Promise.race([loop.catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
    }
    return prompts;
  }

  it('runs /compact with the focus once the turn is done', async () => {
    const prompts = await run(true);
    expect(prompts[0]).toContain('wrap up for today');
    expect(prompts).toContain('/compact keep the plan');
    expect(prompts.filter((p) => p.startsWith('/compact'))).toHaveLength(1);
  });

  it('drops the request on a provider without native slash commands', async () => {
    const prompts = await run(false);
    expect(prompts.some((p) => p.startsWith('/compact'))).toBe(false);
    expect(compactRequested()).toBe(false);
  });
});

function insertChat(id: string, text: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
       VALUES (?, 'chat', datetime('now'), 'pending', 'chan-1', 'telegram', ?)`,
    )
    .run(id, JSON.stringify({ text }));
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
