import Database from 'better-sqlite3';
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-cli-sessions-send',
    GROUPS_DIR: '/tmp/nanoclaw-test-cli-sessions-send/groups',
    TIMEZONE: 'UTC',
  };
});

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(true),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../../request-wake.js', () => ({
  requestWake: vi.fn(async (session: { status: string }) => {
    trace.events.push(`wake(${session.status})`);
    return true;
  }),
}));

// Records the order of reopen steps: each reactivation notes how many
// follow-up rows already existed, and each wake notes the session status.
const trace = vi.hoisted(() => ({ events: [] as string[], countRows: null as null | (() => number) }));

vi.mock('../../db/sessions.js', async () => {
  const actual = await vi.importActual<typeof import('../../db/sessions.js')>('../../db/sessions.js');
  return {
    ...actual,
    updateSession: async (id: string, patch: Record<string, unknown>) => {
      if (patch.status === 'active') trace.events.push(`reactivate(rows=${trace.countRows?.() ?? -1})`);
      return (actual.updateSession as (i: string, p: Record<string, unknown>) => Promise<void>)(id, patch);
    },
  };
});

vi.mock('../../modules/approvals/index.js', () => ({
  registerApprovalHandler: vi.fn(),
  requestApproval: vi.fn().mockResolvedValue(undefined),
}));

const TEST_DIR = '/tmp/nanoclaw-test-cli-sessions-send';

import { initTestDb, closeDb, runMigrations, createAgentGroup } from '../../db/index.js';
import { createSession, getSession, taskThreadId, updateSession } from '../../db/sessions.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { requestWake } from '../../request-wake.js';
import { initSessionFolder, sessionDir, withMailboxSession } from '../../session-manager.js';
import { dispatch } from '../dispatch.js';
import type { CallerContext } from '../frame.js';
import { SESSION_SEND_MAX_CHARS } from './sessions.js';
import './sessions.js';

function now(): string {
  return new Date().toISOString();
}

async function makeSession(group: string, id: string, threadId: string | null): Promise<void> {
  await createSession({
    id,
    agent_group_id: group,
    messaging_group_id: null,
    thread_id: threadId,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: now(),
  });
  initSessionFolder(group, id);
}

const host: CallerContext = { caller: 'host' };
function agentCtx(group = 'ag-1', session = 'chat-1'): CallerContext {
  return { caller: 'agent', agentGroupId: group, sessionId: session, messagingGroupId: 'mg-1' };
}

type Row = {
  id: string;
  kind: string;
  content: string;
  series_id: string;
  trigger: number;
  recurrence: string | null;
  status: string;
};

function followUps(group: string, session: string): Row[] {
  const db = new Database(inboundDbPath(group, session), { readonly: true });
  const rows = db
    .prepare(
      "SELECT id, kind, content, series_id, trigger, recurrence, status FROM messages_in WHERE id LIKE '%followup%'",
    )
    .all() as Row[];
  db.close();
  return rows;
}

describe('ncl sessions send', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    const db = await initTestDb();
    await runMigrations(db);
    await createAgentGroup({ id: 'ag-1', name: 'ag-1', folder: 'ag-1', agent_provider: null, created_at: now() });
    await createAgentGroup({ id: 'ag-2', name: 'ag-2', folder: 'ag-2', agent_provider: null, created_at: now() });
    await makeSession('ag-1', 'task-1', taskThreadId('worker-abc1'));
    await makeSession('ag-1', 'chat-1', null);
    await makeSession('ag-2', 'task-2', taskThreadId('other-ff00'));
    vi.mocked(requestWake).mockClear();
  });

  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('writes a task follow-up in the session series and wakes the session', async () => {
    const resp = await dispatch(
      { id: 'r1', command: 'sessions-send', args: { id: 'task-1', text: 'CI failed; fix lint' } },
      host,
    );
    expect(resp.ok).toBe(true);
    if (!resp.ok) return;
    const data = resp.data as { id: string; sent: boolean; messageId: string };
    expect(data).toMatchObject({ id: 'task-1', sent: true });

    const rows = followUps('ag-1', 'task-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: data.messageId,
      kind: 'task',
      series_id: 'worker-abc1',
      trigger: 1,
      recurrence: null,
      status: 'pending',
    });
    expect(JSON.parse(rows[0].content)).toEqual({ prompt: 'CI failed; fix lint' });

    expect(requestWake).toHaveBeenCalledTimes(1);
    expect(vi.mocked(requestWake).mock.calls[0][0].id).toBe('task-1');
    expect(vi.mocked(requestWake).mock.calls[0][1]).toBe('cli');
    expect((await getSession('task-1'))?.last_active).not.toBeNull();
  });

  it("carries the series' model onto the follow-up", async () => {
    await withMailboxSession('ag-1', 'task-1', (mailbox) =>
      mailbox.insertTask({
        id: 'worker-abc1',
        seriesId: 'worker-abc1',
        processAfter: '2099-01-01T00:00:00.000Z',
        recurrence: null,
        content: JSON.stringify({ prompt: 'build it', model: 'standard' }),
      }),
    );
    const resp = await dispatch({ id: 'r1', command: 'sessions-send', args: { id: 'task-1', text: 'again' } }, host);
    expect(resp.ok).toBe(true);
    expect(JSON.parse(followUps('ag-1', 'task-1')[0].content)).toEqual({ prompt: 'again', model: 'standard' });
  });

  it('rejects agent callers, even for their own group', async () => {
    const resp = await dispatch(
      { id: 'r1', command: 'sessions-send', args: { id: 'task-1', text: 'hi' } },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('operator-only');
    expect(followUps('ag-1', 'task-1')).toHaveLength(0);
    expect(requestWake).not.toHaveBeenCalled();
  });

  it("rejects an agent caller targeting another group's session", async () => {
    const resp = await dispatch(
      { id: 'r1', command: 'sessions-send', args: { id: 'task-2', text: 'hi' } },
      agentCtx('ag-1', 'chat-1'),
    );
    expect(resp.ok).toBe(false);
    expect(followUps('ag-2', 'task-2')).toHaveLength(0);
  });

  it('rejects a missing session', async () => {
    const resp = await dispatch({ id: 'r1', command: 'sessions-send', args: { id: 'nope', text: 'hi' } }, host);
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('session not found');
    expect(requestWake).not.toHaveBeenCalled();
  });

  it('rejects a closed session', async () => {
    await updateSession('task-1', { status: 'closed' });
    const resp = await dispatch({ id: 'r1', command: 'sessions-send', args: { id: 'task-1', text: 'hi' } }, host);
    expect(resp.ok).toBe(false);
    if (!resp.ok) {
      expect(resp.error.message).toContain('session task-1 is closed');
      expect(resp.error.message).toContain('--reopen');
      expect(resp.error.message).toContain('start a new task');
    }
    expect(followUps('ag-1', 'task-1')).toHaveLength(0);
    expect(requestWake).not.toHaveBeenCalled();
    expect((await getSession('task-1'))?.status).toBe('closed');
  });

  it('--reopen writes the row, then reactivates, then wakes a closed task session', async () => {
    await updateSession('task-1', { status: 'closed' });
    trace.events.length = 0;
    trace.countRows = () => followUps('ag-1', 'task-1').length;
    const resp = await dispatch(
      { id: 'r1', command: 'sessions-send', args: { id: 'task-1', text: 'review fixes', reopen: true } },
      host,
    );
    trace.countRows = null;
    expect(resp.ok).toBe(true);
    if (!resp.ok) return;
    expect(resp.data).toMatchObject({ id: 'task-1', sent: true, reopened: true });
    expect(trace.events).toEqual(['reactivate(rows=1)', 'wake(active)']);
    expect((await getSession('task-1'))?.status).toBe('active');
    const rows = followUps('ag-1', 'task-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'task', series_id: 'worker-abc1', status: 'pending', recurrence: null });
    expect(JSON.parse(rows[0].content)).toEqual({ prompt: 'review fixes' });
  });

  it('--reopen refuses when the session folder is gone', async () => {
    await updateSession('task-1', { status: 'closed' });
    fs.rmSync(sessionDir('ag-1', 'task-1'), { recursive: true, force: true });
    const resp = await dispatch(
      { id: 'r1', command: 'sessions-send', args: { id: 'task-1', text: 'hi', reopen: true } },
      host,
    );
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('session folder is gone; start a new task');
    expect((await getSession('task-1'))?.status).toBe('closed');
    expect(fs.existsSync(sessionDir('ag-1', 'task-1'))).toBe(false);
    expect(requestWake).not.toHaveBeenCalled();
  });

  it('rejects non-task sessions', async () => {
    const resp = await dispatch({ id: 'r1', command: 'sessions-send', args: { id: 'chat-1', text: 'hi' } }, host);
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toContain('not a scheduled-task session');
    expect(requestWake).not.toHaveBeenCalled();
  });

  it('rejects empty and oversized text', async () => {
    const empty = await dispatch({ id: 'r1', command: 'sessions-send', args: { id: 'task-1', text: '   ' } }, host);
    expect(empty.ok).toBe(false);
    const big = await dispatch(
      { id: 'r2', command: 'sessions-send', args: { id: 'task-1', text: 'x'.repeat(SESSION_SEND_MAX_CHARS + 1) } },
      host,
    );
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.error.message).toContain('too long');
    expect(followUps('ag-1', 'task-1')).toHaveLength(0);
  });
});
