/**
 * `ncl claude-credits` — tell provider fallback that Tia is paying for Claude
 * usage past her plan's limit (fork; FORK-README "Provider fallback").
 *
 * `on` clears the Claude usage block so Ruby and Pawsie go back to Claude
 * until the limit that blocked Claude resets. Chat sessions move at once,
 * even mid-reply; task and worker sessions move when idle (the 60-second
 * sweep). `off` puts the block back until then. If the credits are not
 * really on or run out, Claude refuses again, the block returns and Tia gets
 * a DM (provider-fallback.ts). Not in GROUP_SCOPE_RESOURCES: only a global
 * agent (Ruby) or the host can run it. Open, not approval-held: it spends
 * nothing unless Tia has extra usage turned on in her Anthropic account.
 */
import { TIMEZONE } from '../../config.js';
import {
  creditsActive,
  loadFallbackState,
  startClaudeCredits,
  stopClaudeCredits,
  updateFallbackState,
  type CreditsRecord,
} from '../../provider-fallback-core.js';
import { sweepProviderFallback } from '../../provider-fallback-runtime.js';
import { log } from '../../log.js';
import { formatLocalTime } from '../../timezone.js';
import { registerResource } from '../crud.js';

const at = (iso: string) => formatLocalTime(iso, TIMEZONE);

function statusText(credits: CreditsRecord | undefined, claudeBlockedUntil: string | undefined): string {
  if (credits) return `Using Claude usage credits until ${at(credits.until)}, when the limit resets.`;
  if (claudeBlockedUntil) return `Not using credits. Claude is blocked until ${at(claudeBlockedUntil)}.`;
  return 'Not using credits. Claude is not blocked.';
}

registerResource({
  name: 'claude-credit',
  plural: 'claude-credits',
  // No table: there are no generic operations, so nothing reads it.
  table: 'claude_credits',
  description:
    'Claude usage credits: when Tia says she is using credits (extra usage) after Claude hit its limit, ' +
    'switch agents back to Claude until the limit resets.',
  idColumn: 'id',
  columns: [],
  operations: {},
  customOperations: {
    on: {
      access: 'open',
      description:
        'Tia is using Claude usage credits: clear the Claude limit block so agents go back to Claude until the limit resets. ' +
        'Run only when Tia says so. If Claude refuses again (credits off or used up), the fallback resumes and Tia gets a DM.',
      args: [],
      handler: async () => {
        const result = updateFallbackState((state) => startClaudeCredits(state, new Date()));
        if (result.status === 'on' || result.status === 'already_on') {
          // Tia asked for Claude now: chats move at once, even mid-reply;
          // tasks and workers still wait until idle.
          void sweepProviderFallback(undefined, { interruptChats: true }).catch((err) =>
            log.warn('claude-credits: immediate switch failed; the regular sweep moves sessions when idle', {
              err: err instanceof Error ? err.message : String(err),
            }),
          );
        }
        switch (result.status) {
          case 'on':
            return {
              status: 'on',
              until: result.credits.until,
              message: `Using Claude usage credits until ${at(result.credits.until)}. Chats move back to Claude now, even mid-reply (that reply starts over); tasks and workers move once they finish their current turn.`,
            };
          case 'already_on':
            return {
              status: 'already_on',
              until: result.credits.until,
              message: `Already using Claude usage credits until ${at(result.credits.until)}.`,
            };
          case 'not_blocked':
            return {
              status: 'not_blocked',
              message: 'Claude is not blocked, so nothing changed. Agents are already allowed to use Claude.',
            };
          case 'not_usage':
            return {
              status: 'not_usage',
              message: `Claude is blocked for "${result.block.reason}", not a usage limit, until ${at(result.block.until)}. Credits would not help, so nothing changed.`,
            };
        }
      },
      formatHuman: (data) => (data as { message: string }).message,
    },
    off: {
      access: 'open',
      description:
        'Stop using Claude usage credits before the limit resets: block Claude again until then, so agents go back to the fallback.',
      args: [],
      handler: async () => {
        const credits = updateFallbackState((state) => stopClaudeCredits(state, new Date()));
        return credits
          ? {
              status: 'off',
              claudeBlockedUntil: credits.until,
              message: `Stopped using credits. Claude is blocked again until ${at(credits.until)}.`,
            }
          : { status: 'was_off', message: 'Credits were not on, so nothing changed.' };
      },
      formatHuman: (data) => (data as { message: string }).message,
    },
    status: {
      access: 'open',
      description: 'Whether Claude usage credits are on, and until when.',
      args: [],
      handler: async () => {
        const now = new Date();
        const state = loadFallbackState();
        const credits = creditsActive(state, now) ? state.credits : undefined;
        const block = state.blocks.claude;
        const blockedUntil = block && Date.parse(block.until) > now.getTime() ? block.until : undefined;
        return {
          active: !!credits,
          until: credits?.until ?? null,
          claudeBlockedUntil: blockedUntil ?? null,
          message: statusText(credits, blockedUntil),
        };
      },
      formatHuman: (data) => (data as { message: string }).message,
    },
  },
});
