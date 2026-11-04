import fs from 'node:fs';
import path from 'node:path';

import type { MessageInRow } from './db/messages-in.js';
import { selectHistory, type HistoryEntry } from './history-backfill.js';
import { getAgentMailbox } from './mailbox/index.js';
import { commandText, slashCommandName } from './slash-command.generated.js';
import { TIMEZONE, formatLocalStamp, formatLocalTime } from './timezone.js';

/**
 * `/clear-review` command: reset the session like `/clear`, then have the
 * fresh agent review the thread it was cleared from and save what matters to
 * memory. The runner does the reset and the export in code, so it works even
 * when the old context is too full for the agent to take a turn at all.
 *
 * The export comes from this session's own DBs (the chat in the thread the
 * command came from, both directions), not the provider transcript, so it is
 * provider-neutral and holds no tool output. The agent is pointed at the
 * `clear-review` container skill, which reads it through a sub-agent so the
 * fresh context stays small.
 */

/** Messages exported, counting both directions. */
export const THREAD_EXPORT_LIMIT = 400;
/** Per-message text cap in the export. */
export const THREAD_EXPORT_TEXT_MAX_CHARS = 4000;

/**
 * Narrow check for /clear-review — the runner handles the reset directly.
 * Admin-gated by the host router before it reaches the container.
 */
export function isClearReviewCommand(msg: MessageInRow): boolean {
  // Exact name, never a prefix: the host gate only admin-checks '/clear-review'.
  return slashCommandName(commandText(msg.content)) === '/clear-review';
}

/** Pure: render the export as markdown, or null when there is nothing to review. */
export function renderThreadExport(entries: HistoryEntry[], exportedAt: Date): string | null {
  if (entries.length === 0) return null;
  const lines = [
    '# Thread review export',
    '',
    `Exported: ${formatLocalTime(exportedAt.toISOString(), TIMEZONE)}`,
    '',
    `The chat in this thread since the last /clear, oldest first (${entries.length} messages). "you" is you.`,
    'It holds only the messages sent in the thread, not tool output or internal work.',
    '',
    '---',
    '',
  ];
  for (const e of entries) {
    const text =
      e.text.length > THREAD_EXPORT_TEXT_MAX_CHARS ? `${e.text.slice(0, THREAD_EXPORT_TEXT_MAX_CHARS)}…` : e.text;
    lines.push(`**${e.sender}** (${formatLocalTime(e.timestamp, TIMEZONE)}): ${text}`, '');
  }
  return lines.join('\n');
}

/**
 * Write this thread's export into the conversations directory. Returns the
 * container path, or null when there is no history or the write failed.
 * Never throws: a failed export must not block the reset.
 */
export function writeThreadExport(now = new Date(), log: (message: string) => void = () => {}): string | null {
  try {
    const { inbound, outbound } = getAgentMailbox().operations.getRecentHistory(THREAD_EXPORT_LIMIT);
    const content = renderThreadExport(selectHistory(inbound, outbound, THREAD_EXPORT_LIMIT), now);
    if (!content) return null;
    const dir = process.env.NANOCLAW_CONVERSATIONS_DIR || '/workspace/agent/conversations';
    const stamp = formatLocalStamp(now, TIMEZONE).replace(' ', '-').replace(':', '');
    const target = path.join(dir, `${stamp}-thread-review.md`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(target, content);
    log(`Exported thread for review to ${target}`);
    return target;
  } catch (error) {
    log(`Failed to export thread for review: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** The instruction the fresh agent receives in place of the command text. */
export function clearReviewInstruction(exportPath: string | null): string {
  const source = exportPath
    ? `This thread's chat is exported to ${exportPath}.`
    : 'No thread export could be written; use the newest file in /workspace/agent/conversations/ instead.';
  return [
    '[clear-review] Your session was just cleared at my request so you could start with a small context.',
    `Run the clear-review skill now. ${source}`,
    'Do not read the export or any large file yourself: have one sub-agent read it and return a short summary,',
    'then save what is missing to memory and tell me what you saved.',
  ].join(' ');
}

/** A copy of the command row whose text is the review instruction, so it flows through the normal turn. */
export function toClearReviewMessage(msg: MessageInRow, exportPath: string | null): MessageInRow {
  const text = clearReviewInstruction(exportPath);
  let content: Record<string, unknown>;
  try {
    const parsed = JSON.parse(msg.content);
    content = parsed && typeof parsed === 'object' ? { ...parsed, text } : { text };
  } catch {
    content = { text };
  }
  return { ...msg, content: JSON.stringify(content) };
}
