/**
 * Provider fallback — session restart and switch-back sweep (fork module).
 *
 * No delivery imports: `host-sweep.ts` starts/stops the sweep, and the
 * delivery action in `provider-fallback.ts` calls `restartSessionForFallback`.
 */
import { DEFAULT_AGENT_PROVIDER } from './config.js';
import { isContainerRunning, killContainer } from './container-runner.js';
import { getAgentGroup } from './db/agent-groups.js';
import { getContainerConfig } from './db/container-configs.js';
import { setStopIntent, shadowWrite } from './db/coordination.js';
import { getSession } from './db/sessions.js';
import { startClaudeUsagePoller, stopClaudeUsagePoller } from './provider-usage-claude.js';
import { log } from './log.js';
import { loadModelTiers } from './provider-fallback-config.js';
import {
  isBlocked,
  isFallbackEnabled,
  loadFallbackState,
  readChatgptSnapshot,
  selectStage,
  sessionKind,
  stageIndex,
  updateFallbackState,
} from './provider-fallback-core.js';
import { requestWake } from './request-wake.js';
import { withExistingMailboxSession } from './session-manager.js';
import type { Session } from './types.js';

export const SWEEP_INTERVAL_MS = 60_000;

export async function primaryProviderOf(agentGroupId: string): Promise<string> {
  return ((await getContainerConfig(agentGroupId))?.provider || DEFAULT_AGENT_PROVIDER || 'claude').toLowerCase();
}

/**
 * Kill the session's container and wake a fresh one. The fresh spawn picks
 * the next unblocked provider (applyProviderFallbackAtSpawn); the blocked
 * message is still pending, so the new container replays it. Same
 * kill + onExit respawn path as `restartAgentGroupContainers`.
 */
export async function restartSessionForFallback(session: Session, reason: string): Promise<void> {
  if (!isContainerRunning(session.id)) {
    await requestWake(session, 'container-restart');
    return;
  }
  await shadowWrite('stop-intent', () => setStopIntent(session.id, 'respawn_after_stop', new Date().toISOString()));
  killContainer(session.id, reason, () => {
    void (async () => {
      const s = await getSession(session.id);
      if (s && s.status === 'active') await requestWake(s, 'container-restart');
      await shadowWrite('stop-intent-clear', () => setStopIntent(session.id, null, new Date().toISOString()));
    })();
  });
}

/** Stop the container without a respawn (everything is blocked; the queued message wakes it later). */
export function stopSessionForFallback(sessionId: string, reason: string): void {
  killContainer(sessionId, reason);
}

export interface SweepDeps {
  now: () => Date;
  isRunning: (sessionId: string) => boolean;
  /** True when the session has nothing claimed and nothing due — never stop a container mid-turn. */
  isIdle: (session: Session) => Promise<boolean>;
  stop: (sessionId: string, reason: string) => void;
  /** Kill and respawn at once; the interrupted message replays on the new provider. */
  restart: (session: Session, reason: string) => Promise<void>;
  getSession: (id: string) => Promise<Session | undefined>;
  folderOf: (agentGroupId: string) => Promise<string | undefined>;
  primaryOf: (agentGroupId: string) => Promise<string>;
}

const defaultDeps: SweepDeps = {
  now: () => new Date(),
  isRunning: (id) => isContainerRunning(id),
  isIdle: async (session) =>
    (await withExistingMailboxSession(
      session.agent_group_id,
      session.id,
      (mb) => mb.getProcessingClaims().length === 0 && mb.countDueMessages() === 0,
    )) ?? false,
  stop: (id, reason) => killContainer(id, reason),
  restart: (session, reason) => restartSessionForFallback(session, reason),
  getSession: (id) => getSession(id),
  folderOf: async (id) => (await getAgentGroup(id))?.folder,
  primaryOf: (id) => primaryProviderOf(id),
};

/**
 * Switch-back (and forced moves): for each tracked session, if the stage it
 * would get now differs from the one it runs on — a better stage reopened,
 * or its current stage got blocked (e.g. by scripts/provider-block.ts) —
 * stop its container once it is idle. Never mid-turn. The next message
 * spawns it again and the spawn hook re-selects, which posts the
 * "back on Claude" / "switched to" notice. A session whose container is not
 * running needs nothing: its next spawn re-selects anyway.
 */
export interface SweepOptions {
  /**
   * Move chat sessions now, even mid-reply: the container is killed and
   * respawned, and the interrupted message replays on the better provider.
   * Task and sub-agent sessions still wait until idle, so a worker's turn is
   * never thrown away. Used only when Tia turns Claude credits on
   * (`ncl claude-credits on`); the regular sweep never interrupts a turn.
   */
  interruptChats?: boolean;
}

export async function sweepProviderFallback(
  deps: SweepDeps = defaultDeps,
  options: SweepOptions = {},
): Promise<number> {
  const now = deps.now();
  const state = loadFallbackState();
  const table = loadModelTiers();
  const plan = readChatgptSnapshot().plan;
  let stopped = 0;
  for (const [sessionId, rec] of Object.entries(state.sessions)) {
    if (rec.movePending) continue;
    if (!deps.isRunning(sessionId)) continue;
    const folder = await deps.folderOf(rec.agentGroupId);
    if (!folder || !isFallbackEnabled(folder)) continue;
    const session = await deps.getSession(sessionId);
    if (!session || session.status !== 'active') continue;
    const primary = await deps.primaryOf(rec.agentGroupId);
    const selection = selectStage({
      state,
      kind: sessionKind(session),
      plan,
      table,
      primary,
      now,
      folder,
    });
    if (!selection || selection.stage === rec.stage) continue;
    // A stage that is no longer in the chain (PROVIDER_FALLBACK_SKIP) counts as worse than any.
    const currentIndex = stageIndex(rec.stage, primary);
    const better = currentIndex < 0 || stageIndex(selection.stage, primary) < currentIndex;
    if (!better && !isBlocked(state, rec.stage, now)) continue;
    const reason = better ? 'provider-fallback-return' : 'provider-fallback-move';
    if (options.interruptChats && sessionKind(session) === 'chat') {
      markMovePending(sessionId); // before the restart, so a sweep during the respawn skips it
      await deps.restart(session, reason);
      stopped++;
      log.info('provider-fallback: chat session restarted now, even mid-reply', {
        sessionId,
        from: rec.stage,
        to: selection.stage,
      });
      continue;
    }
    if (!(await deps.isIdle(session))) continue;
    deps.stop(sessionId, reason);
    stopped++;
    log.info('provider-fallback: idle session stopped — it moves provider at its next message', {
      sessionId,
      from: rec.stage,
      to: selection.stage,
    });
    markMovePending(sessionId);
  }
  return stopped;
}

/** The next spawn rewrites the record, which clears this. */
function markMovePending(sessionId: string): void {
  updateFallbackState((s) => {
    const r = s.sessions[sessionId];
    if (r) r.movePending = true;
  });
}

let timer: NodeJS.Timeout | null = null;

export function startProviderFallbackSweep(): void {
  startClaudeUsagePoller(); // fork: host-side Claude /usage (see provider-usage-claude.ts)
  if (timer) return;
  timer = setInterval(() => {
    void sweepProviderFallback().catch((err) =>
      log.warn('provider-fallback: sweep failed', { err: err instanceof Error ? err.message : String(err) }),
    );
  }, SWEEP_INTERVAL_MS);
  timer.unref();
}

export function stopProviderFallbackSweep(): void {
  stopClaudeUsagePoller();
  if (timer) clearInterval(timer);
  timer = null;
}
