/**
 * fork: self-compact (2026-12-17). `compact_context` — ask the runner to
 * compact this session's context once the current turn ends. See
 * ../self-compact.ts for how the poll loop carries it out.
 */
import { requestCompact } from '../self-compact.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

export const compactContext: McpToolDefinition = {
  tool: {
    name: 'compact_context',
    description:
      'Compact your conversation context after this turn ends, to save tokens. Use it at a natural pause, when nothing is in flight that you will need the full detail of right away. Write anything you must not lose to memory first. Takes effect once your turn is finished and no messages are waiting; Claude sessions only (a no-op on other providers).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        focus: {
          type: 'string',
          description:
            'Optional: what the summary must keep (e.g. "open PRs, wave status, questions waiting on Tia"). Max 500 characters.',
        },
      },
    },
  },
  async handler(args) {
    const focus = typeof args.focus === 'string' ? args.focus : undefined;
    try {
      requestCompact(focus);
    } catch (e) {
      return {
        content: [{ type: 'text' as const, text: `Error: ${e instanceof Error ? e.message : String(e)}` }],
        isError: true,
      };
    }
    return {
      content: [
        {
          type: 'text' as const,
          text: 'Compaction requested. Finish this turn normally (reply as usual); it runs once you are idle.',
        },
      ],
    };
  },
};

registerTools([compactContext]);
