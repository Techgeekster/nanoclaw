import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import { initTestSessionDb, closeSessionDb, getInboundDb } from './mailbox/sqlite/connection.js';
import { processQuery } from './poll-loop.js';
import type { AgentQuery, ProviderEvent } from './providers/types.js';

// Incident 2026-12-12 (fork): the per-turn queue in processQuery assumes one
// provider result per pushed input. The Claude SDK answers several inputs that
// arrive mid-turn in ONE result, so the queue fell behind and later turns ran
// with an older entry's state. Whenever that older entry was a wrap-nudge
// retry, its "already nudged" flag suppressed the nudge for a fresh unwrapped
// reply, which was then dropped silently, roughly every other reply.

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

const CHAT_ROUTING = {
  platformId: 'chan-1',
  channelType: 'discord',
  threadId: null,
  inReplyTo: 'm1',
  taskRun: false,
};

function seedDest(): void {
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('discord-main', 'discord-main', 'channel', 'discord', 'chan-1', NULL)`,
    )
    .run();
}

function insertChat(id: string, text: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, trigger, on_wake, content)
       VALUES (?, 'chat', datetime('now'), 'pending', 'chan-1', 'discord', 1, 0, ?)`,
    )
    .run(id, JSON.stringify({ sender: 'Tia', text }));
}

async function waitFor(pred: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!pred() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  if (!pred()) throw new Error(`timed out waiting for ${what}`);
}

const isNudge = (p: string): boolean => p.includes('was not delivered');

describe('wrap-nudge after inputs merged into one result', () => {
  it('still nudges every unwrapped reply once the turn queue has drifted', async () => {
    seedDest();
    const pushes: string[] = [];
    const nudges = (): number => pushes.filter(isNudge).length;

    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 's1' };
      // A follow-up arrives while the first turn is still running; the SDK
      // folds it into the same turn, so ONE result answers both inputs.
      insertChat('f1', 'second message while busy');
      await waitFor(() => pushes.some((p) => p.includes('second message while busy')), 'f1 push');
      yield { type: 'text', text: '<message to="discord-main">answer to both</message>' };
      yield { type: 'result', text: '' };

      // Next message: the agent forgets the wrapping, gets nudged, re-sends.
      insertChat('f2', 'third');
      await waitFor(() => pushes.some((p) => p.includes('third')), 'f2 push');
      yield { type: 'result', text: 'unwrapped answer three' };
      await waitFor(() => nudges() === 1, 'first nudge');
      yield { type: 'text', text: '<message to="discord-main">unwrapped answer three</message>' };
      yield { type: 'result', text: '' };

      // Next message, same mistake. This must get its own nudge.
      insertChat('f3', 'fourth');
      await waitFor(() => pushes.some((p) => p.includes('fourth')), 'f3 push');
      yield { type: 'result', text: 'unwrapped answer four' };
    }

    const query: AgentQuery = {
      push: (m: string) => {
        pushes.push(m);
      },
      end: () => {},
      events: events(),
      abort: () => {},
    };

    await processQuery(query, CHAT_ROUTING, ['m1'], 'claude', undefined, 'first', undefined, true);

    expect(nudges()).toBe(2);
  }, 30_000);

  it('does not nudge the reply that answers a nudge a second time', async () => {
    seedDest();
    const pushes: string[] = [];

    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 's1' };
      yield { type: 'result', text: 'unwrapped' };
      // The retry answer is unwrapped again: one nudge per reply, no loop.
      yield { type: 'result', text: 'still unwrapped' };
    }

    const query: AgentQuery = {
      push: (m: string) => {
        pushes.push(m);
      },
      end: () => {},
      events: events(),
      abort: () => {},
    };

    await processQuery(query, CHAT_ROUTING, ['m1'], 'claude', undefined, 'first', undefined, true);

    expect(pushes.filter(isNudge)).toHaveLength(1);
  });
});
