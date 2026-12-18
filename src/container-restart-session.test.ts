// fork: restart one session (`ncl groups restart --session`), 2026-12-17.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./log.js', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const mockIsContainerRunning = vi.fn<(id: string) => boolean>();
const mockKillContainer = vi.fn<(id: string, reason: string, onExit?: () => void) => void>();
vi.mock('./container-runner.js', () => ({
  isContainerRunning: (id: string) => mockIsContainerRunning(id),
  killContainer: (id: string, reason: string, onExit?: () => void) => mockKillContainer(id, reason, onExit),
}));

const mockRequestWake = vi.fn();
vi.mock('./request-wake.js', () => ({ requestWake: (...a: unknown[]) => mockRequestWake(...a) }));

vi.mock('./db/coordination.js', () => ({
  setStopIntent: vi.fn(),
  shadowWrite: async (_label: string, fn: () => unknown) => fn(),
}));

const mockGetSession = vi.fn();
vi.mock('./db/sessions.js', () => ({
  getSession: (...a: unknown[]) => mockGetSession(...a),
  getSessionsByAgentGroup: vi.fn(),
}));

const mockWriteSessionMessage = vi.fn();
const mockCountDue = vi.fn(() => 0);
vi.mock('./session-manager.js', () => ({
  writeSessionMessage: (...a: unknown[]) => mockWriteSessionMessage(...a),
  withExistingMailboxSession: (_g: string, _s: string, fn: (mb: { countDueMessages(): number }) => unknown) =>
    fn({ countDueMessages: () => mockCountDue() }),
}));

import { restartSession } from './container-restart.js';

const session = (status = 'active') => ({ id: 's1', agent_group_id: 'g1', status });

beforeEach(() => {
  vi.clearAllMocks();
  mockCountDue.mockReturnValue(0);
});

describe('restartSession', () => {
  it('returns false for a missing or closed session and touches nothing', async () => {
    mockGetSession.mockResolvedValue(session('closed'));
    expect(await restartSession('s1', 'test')).toBe(false);
    mockGetSession.mockResolvedValue(undefined);
    expect(await restartSession('s1', 'test')).toBe(false);
    expect(mockKillContainer).not.toHaveBeenCalled();
    expect(mockRequestWake).not.toHaveBeenCalled();
  });

  it('kills only that session and respawns it with the wake message', async () => {
    mockGetSession.mockResolvedValue(session());
    mockIsContainerRunning.mockReturnValue(true);

    expect(await restartSession('s1', 'test', 'Back on Claude.')).toBe(true);

    expect(mockKillContainer).toHaveBeenCalledTimes(1);
    expect(mockKillContainer.mock.calls[0][0]).toBe('s1');
    const msg = mockWriteSessionMessage.mock.calls[0][2];
    expect(msg.onWake).toBe(true);
    expect(JSON.parse(msg.content).text).toBe('Back on Claude.');

    const onExit = mockKillContainer.mock.calls[0][2];
    expect(typeof onExit).toBe('function');
    onExit!();
    await vi.waitFor(() => expect(mockRequestWake).toHaveBeenCalledTimes(1));
  });

  it('stops a running session without respawn when nothing is pending and no message is given', async () => {
    mockGetSession.mockResolvedValue(session());
    mockIsContainerRunning.mockReturnValue(true);

    expect(await restartSession('s1', 'test')).toBe(true);
    expect(mockKillContainer.mock.calls[0][2]).toBeUndefined();
    expect(mockRequestWake).not.toHaveBeenCalled();
  });

  it('wakes a stopped session', async () => {
    mockGetSession.mockResolvedValue(session());
    mockIsContainerRunning.mockReturnValue(false);

    expect(await restartSession('s1', 'test')).toBe(true);
    expect(mockKillContainer).not.toHaveBeenCalled();
    expect(mockRequestWake).toHaveBeenCalledTimes(1);
  });
});
