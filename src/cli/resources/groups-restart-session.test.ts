// fork: `ncl groups restart --session` (host-only, one session), 2026-12-17.
import { describe, expect, it, beforeEach, vi } from 'vitest';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../container-restart.js', () => ({
  restartAgentGroupContainers: vi.fn().mockResolvedValue(3),
  restartSession: vi.fn().mockResolvedValue(true),
}));
vi.mock('../../db/sessions.js', async (orig) => ({
  ...(await orig<typeof import('../../db/sessions.js')>()),
  getSession: vi.fn(),
}));
vi.mock('../../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() },
}));

import { restartAgentGroupContainers, restartSession } from '../../container-restart.js';
import { getSession } from '../../db/sessions.js';
import type { CallerContext } from '../frame.js';
import { lookup } from '../registry.js';
import './groups.js';

const host = { caller: 'host' } as CallerContext;
const agent: CallerContext = { caller: 'agent', sessionId: 'sess-a', agentGroupId: 'ag-a', messagingGroupId: 'mg-a' };

function restart(args: Record<string, unknown>, ctx: CallerContext) {
  const cmd = lookup('groups-restart');
  if (!cmd) throw new Error('groups-restart not registered');
  return cmd.handler(args, ctx);
}

beforeEach(() => vi.clearAllMocks());

describe('groups restart --session', () => {
  it('restarts only the named session from the host', async () => {
    vi.mocked(getSession).mockResolvedValue({ id: 's1', agent_group_id: 'ag-a', status: 'active' } as never);
    const out = await restart({ id: 'ag-a', session: 's1', message: 'hi' }, host);
    expect(restartSession).toHaveBeenCalledWith('s1', 'restarted via ncl', 'hi');
    expect(restartAgentGroupContainers).not.toHaveBeenCalled();
    expect(out).toMatchObject({ restarted: 1, session: 's1' });
  });

  it('refuses a session from another group', async () => {
    vi.mocked(getSession).mockResolvedValue({ id: 's1', agent_group_id: 'ag-b', status: 'active' } as never);
    await expect(restart({ id: 'ag-a', session: 's1' }, host)).rejects.toThrow(/not in group/);
    expect(restartSession).not.toHaveBeenCalled();
  });

  it('is host-only', async () => {
    await expect(restart({ id: 'ag-a', session: 's1' }, agent)).rejects.toThrow(/host-only/);
    expect(restartSession).not.toHaveBeenCalled();
  });
});
