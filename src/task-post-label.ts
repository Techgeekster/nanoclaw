/**
 * Tag on a scheduled-task session's channel posts.
 *
 * A task posts into the same thread as the conversation that created it, under
 * the same bot name, so its posts read exactly like the agent's main
 * conversation. Delivery prefixes each task post with the task's name
 * (`[monitor pr 292] …`), so the user can tell the two apart. Done here, not
 * in the agent's instructions, so the tag can't be dropped or reworded.
 */
import { isTaskThread, TASKS_SYSTEM_THREAD_ID } from './db/sessions.js';
import type { Session } from './types.js';

/** A named task's series id is `<name-slug>-<4hex>`; an unnamed one is `t-<6hex>`. */
const NAMED_SERIES_SUFFIX = /-[0-9a-f]{4}$/;

/** The tag for a task session's posts, or null for any other session. */
export function taskPostLabel(session: Pick<Session, 'messaging_group_id' | 'thread_id'>): string | null {
  if (session.messaging_group_id !== null || !isTaskThread(session.thread_id)) return null;
  const series = session.thread_id!.slice(`${TASKS_SYSTEM_THREAD_ID}:`.length);
  if (!series) return 'task';
  if (/^t-[0-9a-f]{6}$/.test(series)) return `task ${series}`;
  return series.replace(NAMED_SERIES_SUFFIX, '').replace(/-/g, ' ');
}

/**
 * Prefix the tag onto a plain text post or an edit of one. Cards, questions,
 * reactions, renames and system payloads are returned unchanged, as is text
 * that already starts with the tag.
 */
export function labelTaskPost(content: Record<string, unknown>, label: string): Record<string, unknown> {
  if (typeof content.text !== 'string' || content.type !== undefined) return content;
  if (content.operation !== undefined && content.operation !== 'edit') return content;
  const tag = `[${label}]`;
  if (content.text.startsWith(tag)) return content;
  return { ...content, text: content.text ? `${tag} ${content.text}` : tag };
}
