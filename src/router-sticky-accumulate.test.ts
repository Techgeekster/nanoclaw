/**
 * mention-sticky must only follow threads the agent was actually woken in.
 * With ignored_message_policy='accumulate', an un-mentioned message silently
 * creates a session to hold context; that session alone must not make the
 * thread sticky (it did, so a co-wired bot answered every thread).
 *
 * Exercised through the REAL routeInbound path.
 */
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  initTestDb,
  closeDb,
  runMigrations,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
} from './db/index.js';
import { initChannelAdapters, registerChannelAdapter, teardownChannelAdapters } from './channels/channel-registry.js';
import { routeInbound } from './router.js';
import type { ChannelAdapter, ChannelDefaults } from './channels/adapter.js';
import type { MessagingGroupAgent } from './types.js';

// Mock container runner to prevent actual Docker spawning
vi.mock('./container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(true),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

// Override DATA_DIR for tests
vi.mock('./config.js', async () => {
  const actual = await vi.importActual('./config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-sticky-accumulate' };
});

const TEST_DIR = '/tmp/nanoclaw-test-sticky-accumulate';

function now(): string {
  return new Date().toISOString();
}

const channelDefaults: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: true, unknownSenderPolicy: 'public' },
  group: { engageMode: 'mention-sticky', threads: true, unknownSenderPolicy: 'request_approval' },
  mentions: 'platform',
};

function makeAdapter(): ChannelAdapter {
  return {
    name: 'testchat',
    channelType: 'testchat',
    supportsThreads: true,
    defaults: channelDefaults,
    setup: async () => {},
    teardown: async () => {},
    isConnected: () => true,
    deliver: async () => undefined,
  };
}

async function activate(): Promise<void> {
  registerChannelAdapter('testchat', { factory: () => makeAdapter(), defaults: channelDefaults });
  await initChannelAdapters(() => ({
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));
}

async function seedWiring(options: {
  isGroup?: 0 | 1;
  engageMode?: MessagingGroupAgent['engage_mode'];
  engagePattern?: string | null;
  sessionMode?: 'shared' | 'per-thread';
  ignoredMessagePolicy?: 'drop' | 'accumulate';
}): Promise<void> {
  await createAgentGroup({
    id: 'ag-1',
    name: 'Test Agent',
    folder: 'test-agent',
    agent_provider: null,
    created_at: now(),
  });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'testchat',
    platform_id: 'testchat:C1',
    instance: 'testchat',
    name: 'Test Chat',
    is_group: options.isGroup ?? 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  await createMessagingGroupAgent({
    id: 'mga-1',
    messaging_group_id: 'mg-1',
    agent_group_id: 'ag-1',
    engage_mode: options.engageMode ?? 'pattern',
    engage_pattern: options.engagePattern === undefined ? '.' : options.engagePattern,
    sender_scope: 'all',
    ignored_message_policy: options.ignoredMessagePolicy ?? 'drop',
    session_mode: options.sessionMode ?? 'per-thread',
    priority: 0,
    threads: 1,
    created_at: now(),
  });
}

async function inbound(id: string, threadId: string | null, text: string, isMention = true): Promise<void> {
  await routeInbound({
    channelType: 'testchat',
    platformId: 'testchat:C1',
    threadId,
    message: {
      id,
      kind: 'chat-sdk',
      content: JSON.stringify({ sender: 'Alex', senderId: 'U1', text }),
      timestamp: now(),
      isMention,
      isGroup: false,
    },
  });
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());
});

afterEach(async () => {
  await teardownChannelAdapters();
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('mention-sticky with accumulate', () => {
  it('does not engage in a thread whose session only holds accumulated context', async () => {
    await activate();
    await seedWiring({ isGroup: 1, engageMode: 'mention-sticky', ignoredMessagePolicy: 'accumulate' });
    const { wakeContainer } = await import('./container-runner.js');
    vi.mocked(wakeContainer).mockClear();

    await inbound('m1', 'testchat:C1:100', 'for the other bot', false);
    await inbound('m2', 'testchat:C1:100', 'still not for this bot', false);
    expect(vi.mocked(wakeContainer)).not.toHaveBeenCalled();
  });

  it('stays engaged after a real mention in the thread', async () => {
    await activate();
    await seedWiring({ isGroup: 1, engageMode: 'mention-sticky', ignoredMessagePolicy: 'accumulate' });
    const { wakeContainer } = await import('./container-runner.js');

    await inbound('m1', 'testchat:C1:200', 'background', false);
    await inbound('m2', 'testchat:C1:200', '@bot help', true);
    vi.mocked(wakeContainer).mockClear();

    await inbound('m3', 'testchat:C1:200', 'follow-up without a mention', false);
    expect(vi.mocked(wakeContainer)).toHaveBeenCalled();
  });
});
