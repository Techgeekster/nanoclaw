import {
  formatHistoryLines,
  HISTORY_DEFAULT_LIMIT,
  sessionHistory,
  type HistoryRow,
} from '../../modules/cross-session-context/index.js';
import { killContainer } from '../../container-runner.js';
import { findSystemSession, getSession, TASKS_SYSTEM_THREAD_ID, updateSession } from '../../db/sessions.js';
import { log } from '../../log.js';
import { makeTaskId } from '../../modules/scheduling/create.js';
import { parseTaskContent } from '../../modules/scheduling/task-content.js';
import { enqueueSessionReconcile } from '../../reconcile-feeds.js';
import { requestWake } from '../../request-wake.js';
import type { MailboxSession } from '../../mailbox/index.js';
import { initSessionFolder, withExistingMailboxSession, withMailboxSession } from '../../session-manager.js';
import type { CallerContext } from '../frame.js';
import { registerResource } from '../crud.js';

/** Upper bound for one `ncl sessions send` message. */
export const SESSION_SEND_MAX_CHARS = 32_000;

const TASK_THREAD_PREFIX = `${TASKS_SYSTEM_THREAD_ID}:`;

/**
 * `ncl sessions send` — operator follow-up into an existing task worker session.
 *
 * Writes one `task` row in the session's own series (recurrence NULL, due now)
 * so the worker answers it with its conversation context intact: pushed into
 * the live query when the container is mid-turn, the next turn when it is
 * waiting, or a resumed transcript when the container has to be respawned.
 * recurrence=NULL is load-bearing (same as `tasks run`): handleRecurrence must
 * never re-arm a follow-up into a phantom series. Only per-series task sessions
 * are supported; a chat session would need a reply route this command can't
 * pick safely.
 */
async function sendToSession(args: Record<string, unknown>, ctx: CallerContext) {
  // hostOnly already denies container callers at the guard; keep the handler
  // safe on its own too.
  if (ctx.caller === 'agent') {
    throw new Error('"sessions send" is operator-only and cannot be run from inside a container.');
  }
  const id = String(args.id ?? '').trim();
  if (!id) throw new Error('--id is required');
  const text = args.text == null ? '' : String(args.text);
  if (!text.trim()) throw new Error('--text must not be empty');
  if (text.length > SESSION_SEND_MAX_CHARS) {
    throw new Error(`--text is too long (${text.length} chars; max ${SESSION_SEND_MAX_CHARS})`);
  }

  const reopen = args.reopen === true || args.reopen === 'true' || args.reopen === '1';

  const session = await getSession(id);
  if (!session) throw new Error(`session not found: ${id}`);
  const threadId = session.thread_id ?? '';
  if (session.messaging_group_id !== null || !threadId.startsWith(TASK_THREAD_PREFIX)) {
    throw new Error(
      `session ${id} is not a scheduled-task session; "sessions send" only supports task worker sessions (thread "${TASK_THREAD_PREFIX}<series>")`,
    );
  }
  const seriesId = threadId.slice(TASK_THREAD_PREFIX.length);
  if (!seriesId) throw new Error(`session ${id} has no task series in its thread id`);

  const wasClosed = session.status === 'closed';
  if (wasClosed && !reopen) {
    throw new Error(`session ${id} is closed; pass --reopen to resume it with its saved context, or start a new task`);
  }
  if (wasClosed) {
    // Never run two live sessions for one series thread.
    const live = await findSystemSession(session.agent_group_id, threadId);
    if (live && live.id !== id) {
      throw new Error(`series ${seriesId} already has an active session (${live.id}); send to that one instead`);
    }
  }

  const messageId = makeTaskId(`${seriesId}-followup`);
  const insertFollowUp = async (mailbox: MailboxSession): Promise<true> => {
    // Keep the series' model so the follow-up turn doesn't fall back to the
    // group default (the model is read per batch from task rows).
    const series = mailbox.getTask(seriesId);
    const model = series ? parseTaskContent(series.content).model : null;
    await mailbox.insertTask({
      id: messageId,
      seriesId,
      processAfter: new Date().toISOString(),
      recurrence: null,
      content: JSON.stringify(model ? { prompt: text, model } : { prompt: text }),
    });
    return true;
  };

  if (wasClosed) {
    // Reopen only a session whose mailbox survived: the sweep's spent-session
    // close just flips status, keeping the folder, outbound session_state (the
    // provider's resume id) and the group's transcript. `tasks delete` removes
    // the folder; a fresh mailbox would have nothing to resume.
    const written = await withExistingMailboxSession(session.agent_group_id, id, insertFollowUp);
    if (!written) throw new Error(`session ${id} is closed and its session folder is gone; start a new task`);
    // Row first, then reactivate: the pending task keeps countLiveTasks > 0,
    // so the sweep's spent-session check won't close it again before the wake.
    await updateSession(id, { status: 'active', last_active: new Date().toISOString() });
    log.info('Closed task session reopened via ncl sessions send', { sessionId: id, seriesId, messageId });
  } else {
    // Re-provision a removed session folder the same way writeSessionMessage does.
    initSessionFolder(session.agent_group_id, id);
    await withMailboxSession(session.agent_group_id, id, insertFollowUp);
    await updateSession(id, { last_active: new Date().toISOString() });
  }

  // The sweep closes a spent task session (no live tasks, no container). If
  // it won the race against the insert, the row sits in an archived session.
  const current = await getSession(id);
  if (!current || current.status === 'closed') {
    throw new Error(
      `session ${id} was closed before the message could be delivered; retry with --reopen or start a new task`,
    );
  }
  enqueueSessionReconcile(id);
  await requestWake(current, 'cli');
  log.info('Follow-up sent to session via ncl', {
    sessionId: id,
    messageId,
    seriesId,
    reopened: wasClosed,
    chars: text.length,
  });
  return wasClosed ? { id, sent: true, messageId, reopened: true } : { id, sent: true, messageId };
}

registerResource({
  name: 'session',
  plural: 'sessions',
  table: 'sessions',
  description:
    'Session — the runtime unit. Maps one (agent_group, messaging_group, thread) combination to a container with its own inbound.db and outbound.db. Created automatically by the router when a message arrives.',
  idColumn: 'id',
  scopeField: 'agent_group_id',
  columns: [
    { name: 'id', type: 'string', description: 'UUID.', generated: true },
    { name: 'agent_group_id', type: 'string', description: 'Agent group this session runs.' },
    {
      name: 'messaging_group_id',
      type: 'string',
      description: 'Messaging group this session serves. Null for agent-shared sessions.',
    },
    {
      name: 'thread_id',
      type: 'string',
      description: 'Thread ID. Only set for per-thread session mode.',
    },
    {
      name: 'agent_provider',
      type: 'string',
      description: 'Provider override. Null means inherit from agent group.',
    },
    {
      name: 'status',
      type: 'string',
      description: '"active" receives messages. "closed" is archived.',
      enum: ['active', 'closed'],
    },
    {
      name: 'container_status',
      type: 'string',
      description:
        '"running" — container alive and polling. "stopped" — container exited; the sweep will restart it automatically when due messages arrive. "idle" — reserved, currently unused.',
      enum: ['running', 'idle', 'stopped'],
    },
    { name: 'last_active', type: 'string', description: 'Last message or heartbeat. Used for stale detection.' },
    { name: 'created_at', type: 'string', description: 'Auto-set.', generated: true },
  ],
  operations: { list: 'open', get: 'open' },
  customOperations: {
    close: {
      access: 'open',
      description:
        'Close a session you no longer need: stops its container and archives it so it is never woken again. ' +
        'Use this when you stop or finish with a sub-agent / thread session — stopping alone leaves the session active ' +
        'and its container running until the idle ceiling. You cannot close the session you are running in. ' +
        'Closed sessions are archived, not deleted; a new message in the same thread opens a fresh session.',
      examples: [`ncl sessions close --id sess-1751234-abc123`],
      args: [{ name: 'id', type: 'string', description: 'Session id (from `ncl sessions list`).', required: true }],
      handler: async (args, ctx) => {
        const id = String(args.id);
        const session = await getSession(id);
        // Same "not found" for another group's session as for a missing one (no existence oracle).
        if (!session || (ctx.caller === 'agent' && session.agent_group_id !== ctx.agentGroupId)) {
          throw new Error(`session not found: ${id}`);
        }
        if (ctx.caller === 'agent' && ctx.sessionId === id) {
          throw new Error('You cannot close the session you are running in.');
        }
        if (session.status === 'closed' && session.container_status === 'stopped') {
          return { id, status: 'closed', note: 'already closed' };
        }
        await updateSession(id, { status: 'closed' });
        killContainer(id, 'session-closed');
        log.info('Session closed via ncl', { sessionId: id, caller: ctx.caller });
        return { id, status: 'closed' };
      },
    },
    history: {
      access: 'open',
      description:
        'Read a session transcript: inbound + outbound messages merged chronologically.\n\n' +
        'Output: pipe-separated lines "timestamp|direction(in/out)|kind|sender|text" (text capped at ' +
        '200 chars), the newest --limit rows in chronological order; `--json` returns the raw rows ' +
        'with ISO timestamps and uncapped text. Use after `ncl sessions list` to ' +
        'catch up fully on another conversation of your agent group (you only ever see your own ' +
        "group's sessions).",
      examples: [`# Catch up on another session of your group:\nncl sessions history sess-1751234-abc123 --limit 100`],
      args: [
        { name: 'id', type: 'string', description: 'Session id (from `ncl sessions list`).', required: true },
        {
          name: 'limit',
          type: 'number',
          description: `Max rows returned, newest first (default ${HISTORY_DEFAULT_LIMIT}).`,
          default: HISTORY_DEFAULT_LIMIT,
        },
      ],
      // Self-scoped in the handler: custom ops bypass the dispatcher's generic
      // scope post-filter, so cross-group callers get "session not found"
      // (the dispatcher's sessions pre-handler check covers this verb too).
      handler: async (args, ctx) => await sessionHistory(args, ctx),
      formatHuman: (data) => formatHistoryLines(data as HistoryRow[]),
    },
    send: {
      access: 'open',
      hostOnly: true,
      description:
        'Send a follow-up message to an existing scheduled-task worker session, so the worker keeps its ' +
        'conversation context instead of starting a fresh task. OPERATOR-ONLY (never from inside a container). ' +
        'Task sessions only (thread "system:tasks:<series>"). A closed session (the sweep closes spent task sessions) ' +
        'is rejected unless --reopen is given: that reactivates it and resumes the saved transcript, provided its ' +
        'session folder still exists. ' +
        'Delivered as a task prompt in the same series: pushed into the running turn, run as the next turn, ' +
        'or resumed in a respawned container.',
      examples: [
        `ncl sessions send --id sess-1751234-abc123 --text "CI failed on lint; fix it and push again"`,
        `# The worker's session was already closed by the sweep:\nncl sessions send --id sess-1751234-abc123 --reopen --text "Address the review comments"`,
      ],
      args: [
        { name: 'id', type: 'string', description: 'Session id (from `ncl sessions list`).', required: true },
        {
          name: 'text',
          type: 'string',
          description: `Message for the worker (non-empty, max ${SESSION_SEND_MAX_CHARS} chars).`,
          required: true,
        },
        {
          name: 'reopen',
          type: 'boolean',
          description: 'Reactivate a closed task session (its folder must still exist) and resume its saved context.',
        },
      ],
      handler: async (args, ctx) => await sendToSession(args, ctx),
      formatHuman: (data) => {
        const d = data as { id: string; messageId: string; reopened?: boolean };
        return `sent ${d.messageId} to session ${d.id}${d.reopened ? ' (reopened)' : ''}`;
      },
    },
  },
});
