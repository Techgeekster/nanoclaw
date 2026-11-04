import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  clearReviewInstruction,
  isClearReviewCommand,
  renderThreadExport,
  toClearReviewMessage,
  writeThreadExport,
} from './clear-review.js';
import type { MessageInRow } from './db/messages-in.js';
import { categorizeMessage, isClearCommand } from './formatter.js';
import { initTestSessionDb, closeSessionDb, getInboundDb, getOutboundDb } from './mailbox/sqlite/connection.js';

const chat = (text: string): MessageInRow =>
  ({
    id: 'm1',
    seq: 2,
    kind: 'chat-sdk',
    timestamp: '2026-11-04T14:00:00.000Z',
    status: 'processing',
    trigger: 1,
    platform_id: 'p',
    channel_type: 'discord',
    thread_id: null,
    content: JSON.stringify({ text, author: { userId: 'u1', fullName: 'Tia' } }),
  }) as unknown as MessageInRow;

describe('isClearReviewCommand', () => {
  it('matches the exact command only', () => {
    expect(isClearReviewCommand(chat('/clear-review'))).toBe(true);
    expect(isClearReviewCommand(chat('/clear'))).toBe(false);
    expect(isClearReviewCommand(chat('/clear-reviewer'))).toBe(false);
    expect(isClearReviewCommand(chat('please /clear-review'))).toBe(false);
  });

  it('is not mistaken for /clear and is a runner admin command', () => {
    expect(isClearCommand(chat('/clear-review'))).toBe(false);
    expect(categorizeMessage(chat('/clear-review'), 'claude').category).toBe('admin');
  });
});

describe('toClearReviewMessage', () => {
  it('swaps the text for the instruction and keeps the rest of the row', () => {
    const out = toClearReviewMessage(chat('/clear-review'), '/workspace/agent/conversations/x-thread-review.md');
    const content = JSON.parse(out.content);
    expect(out.id).toBe('m1');
    expect(content.author.fullName).toBe('Tia');
    expect(content.text).toContain('clear-review skill');
    expect(content.text).toContain('/workspace/agent/conversations/x-thread-review.md');
    expect(content.text.startsWith('/')).toBe(false);
  });

  it('names the fallback when there is no export', () => {
    expect(clearReviewInstruction(null)).toContain('newest file in /workspace/agent/conversations/');
  });
});

describe('renderThreadExport', () => {
  it('returns null when empty', () => {
    expect(renderThreadExport([], new Date())).toBeNull();
  });

  it('lists every message and truncates long ones', () => {
    const doc = renderThreadExport(
      [
        { timestamp: '2026-11-04T14:00:00.000Z', self: false, sender: 'Tia', text: 'status?' },
        { timestamp: '2026-11-04T14:00:05.000Z', self: true, sender: 'you', text: 'y'.repeat(5000) },
      ],
      new Date('2026-11-04T14:01:00.000Z'),
    )!;
    expect(doc).toContain('**Tia**');
    expect(doc).toContain('status?');
    expect(doc).toContain('(2 messages)');
    expect(doc).toContain('…');
    expect(doc).not.toContain('y'.repeat(4001));
  });
});

describe('writeThreadExport (real session DBs)', () => {
  let dir: string;
  beforeEach(() => {
    initTestSessionDb();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clear-review-'));
    process.env.NANOCLAW_CONVERSATIONS_DIR = dir;
  });
  afterEach(() => {
    closeSessionDb();
    delete process.env.NANOCLAW_CONVERSATIONS_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('exports completed chat since the last /clear, not the pending command', () => {
    const insertIn = getInboundDb().prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, trigger, content) VALUES (?, 'chat', ?, ?, 1, ?)`,
    );
    insertIn.run('a', '2026-11-04T13:00:00.000Z', 'completed', JSON.stringify({ sender: 'Tia', text: 'old topic' }));
    insertIn.run('b', '2026-11-04T13:10:00.000Z', 'completed', JSON.stringify({ sender: 'Tia', text: '/clear' }));
    insertIn.run('c', '2026-11-04T13:20:00.000Z', 'completed', JSON.stringify({ sender: 'Tia', text: 'open PR 294' }));
    insertIn.run(
      'd',
      '2026-11-04T13:30:00.000Z',
      'processing',
      JSON.stringify({ sender: 'Tia', text: '/clear-review' }),
    );
    getOutboundDb()
      .prepare(`INSERT INTO messages_out (id, kind, timestamp, content) VALUES ('o1', 'chat', ?, ?)`)
      .run('2026-11-04T13:21:00.000Z', JSON.stringify({ text: 'Monitoring #294.' }));

    const file = writeThreadExport(new Date('2026-11-04T13:30:00.000Z'))!;
    expect(path.dirname(file)).toBe(dir);
    expect(file.endsWith('-thread-review.md')).toBe(true);
    const doc = fs.readFileSync(file, 'utf-8');
    expect(doc).toContain('open PR 294');
    expect(doc).toContain('Monitoring #294.');
    expect(doc).not.toContain('old topic');
    expect(doc).not.toContain('/clear-review');
  });

  it('writes nothing for an empty thread', () => {
    expect(writeThreadExport()).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
