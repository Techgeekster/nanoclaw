/**
 * fork: self-compact (2026-12-17).
 *
 * Lets an agent ask for its own context to be compacted at a natural pause.
 * The `compact_context` MCP tool (separate process) only drops a flag file;
 * the poll loop owns the action. Once the agent is idle — its turn finished,
 * nothing queued, not already compacting — the loop ends the open stream and
 * runs `/compact` as a fresh query, exactly as if the user had sent it.
 *
 * Only providers with native slash commands (Claude) can compact on request;
 * elsewhere the runner discards the flag. A flag left by a dead container is
 * honored by the next one at its first idle point.
 */
import fs from 'fs';

const DEFAULT_FLAG_PATH = '/workspace/.compact-requested';

/** Read per call so the container env, not import order, decides (tests override it). */
export function compactFlagPath(): string {
  return process.env.NANOCLAW_COMPACT_FLAG_PATH || DEFAULT_FLAG_PATH;
}

/** Written by the MCP tool. The optional focus is passed to `/compact` as its instructions. */
export function requestCompact(focus?: string): void {
  fs.writeFileSync(compactFlagPath(), (focus ?? '').trim().slice(0, 500));
}

export function compactRequested(): boolean {
  return fs.existsSync(compactFlagPath());
}

/**
 * Remove the flag and return the `/compact` prompt to run, or null if there
 * was no request. Removing first means a failed compaction is never retried
 * in a loop.
 */
export function consumeCompactRequest(): string | null {
  const flag = compactFlagPath();
  let focus: string;
  try {
    focus = fs.readFileSync(flag, 'utf8').replace(/\s+/g, ' ').trim();
  } catch {
    return null;
  }
  try {
    fs.unlinkSync(flag);
  } catch {
    // Already gone — still run the one request we read.
  }
  return focus ? `/compact ${focus}` : '/compact';
}
