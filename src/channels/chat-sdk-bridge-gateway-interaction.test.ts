/**
 * Gateway-forwarded button clicks in the Chat SDK bridge (Discord path).
 *
 * When the Discord Gateway listener runs in webhook-forwarding mode, button
 * clicks arrive as `GATEWAY_INTERACTION_CREATE` events that `handleForwardedEvent`
 * handles directly (the adapter's own webhook path is bypassed). The Discord
 * adapter encodes the component `custom_id` as `${button.id}\n${button.value}`
 * (see `encodeDiscordCustomId` in `@chat-adapter/discord`). The bridge must
 * strip that `\n`-delimited value suffix before parsing the `ncq:` button id,
 * otherwise the option index never resolves and downstream sees a garbage
 * value like `"0\n0"` — which is exactly what broke channel registration.
 *
 * fork: kept across the v2026.11.0 click rewrite; asserts on the click the
 * bridge hands to resolveClick instead of the removed onAction path.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { handleForwardedEvent } from './chat-sdk-bridge.js';

const QUESTION_ID = 'mg-1788212581235-qxm56c';

const stubAdapter = {
  name: 'discord',
  encodeThreadId: (t: { guildId: string; channelId: string; threadId?: string }) =>
    `discord:${t.guildId}:${t.channelId}${t.threadId ? `:${t.threadId}` : ''}`,
  channelIdFromThreadId: (id: string) => id,
} as unknown as Parameters<typeof handleForwardedEvent>[1];

function interactionBody(customId: string): string {
  return JSON.stringify({
    type: 'GATEWAY_INTERACTION_CREATE',
    data: {
      id: 'interaction-1',
      token: 'tok-1',
      application_id: 'app-1',
      type: 3,
      channel_id: 'chan-1',
      data: { custom_id: customId },
      user: { id: '667781444113924146', username: 'tia' },
      message: { id: 'msg-1', embeds: [{ title: 't', description: 'd' }] },
    },
  });
}

async function clickWith(customId: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200 })),
  );
  const resolveClick = vi.fn(async () => {});
  await handleForwardedEvent(interactionBody(customId), stubAdapter, 'bot-token', resolveClick);
  await vi.waitFor(() => expect(resolveClick).toHaveBeenCalledTimes(1));
  return (resolveClick.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('handleForwardedEvent — gateway button clicks', () => {
  it('resolves the option index when custom_id carries the adapter \\n-delimited value suffix', async () => {
    // The Discord adapter produces `${button.id}\n${button.value}` — here
    // button.id = `ncq:<questionId>:0`, button.value = "0".
    const click = await clickWith(`ncq:${QUESTION_ID}:0\n0`);
    expect(click).toMatchObject({ questionId: QUESTION_ID, tail: '0', value: '0', userId: '667781444113924146' });
  });

  it('still resolves a plain custom_id with no value suffix', async () => {
    const click = await clickWith(`ncq:${QUESTION_ID}:2`);
    expect(click).toMatchObject({ questionId: QUESTION_ID, tail: '2', value: '2', userId: '667781444113924146' });
  });
});
