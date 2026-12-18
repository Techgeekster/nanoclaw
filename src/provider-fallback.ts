/**
 * Provider fallback — host side (fork module; docs/plans/provider-fallback.md).
 *
 *   - `provider_blocked` delivery action: a container of a fallback-enabled
 *     group reports that its provider is out of usage (the message it was
 *     answering is left pending). The host records the block, then restarts
 *     the session so the spawn hook picks the next provider and the message
 *     replays there. When every provider is blocked, the message is queued
 *     until the earliest reset and the chat gets one notice.
 *   - Stage-change listener: posts the switch / back-on notices to the
 *     owner's DM and refreshes the usage topic's "on <provider>".
 *
 * Imported by `src/modules/index.ts`. Everything is logged and swallowed:
 * nothing here throws back into the delivery poll.
 */
import { TIMEZONE } from './config.js';
import { getAgentGroup } from './db/agent-groups.js';
import { getMessagingGroup } from './db/messaging-groups.js';
import { getDeliveryAdapter, registerDeliveryAction } from './delivery.js';
import { unguarded } from './guard/index.js';
import { log } from './log.js';
import { loadModelTiers, STAGES, stageLabel, stageProvider, type Stage } from './provider-fallback-config.js';
import {
  codexResetFromSnapshot,
  creditsActive,
  earliestReopen,
  isFallbackEnabled,
  loadFallbackState,
  onStageChange,
  readChatgptSnapshot,
  recordBlock,
  selectStage,
  sessionKind,
  stageIndex,
  UNAVAILABLE_MODEL_MS,
  updateFallbackState,
  type BlockRecord,
  type SessionRecord,
  type StageChange,
} from './provider-fallback-core.js';
import { primaryProviderOf, restartSessionForFallback, stopSessionForFallback } from './provider-fallback-runtime.js';
import { providerUsage, sendOwnerDm } from './provider-usage.js';
import { withExistingMailboxSession } from './session-manager.js';
import { formatLocalTime } from './timezone.js';
import type { Session } from './types.js';

/** Suppress a repeat of the same switch notice for one group within this window (several sessions switch together). */
const NOTICE_DEDUPE_MS = 15 * 60 * 1000;

// ── Report validation ──

export interface BlockReport {
  provider: string;
  stage: Stage;
  kind: 'usage' | 'model_unavailable';
  classification: string;
  /** Epoch ms. */
  resetsAt?: number;
  window?: string;
  model?: string;
  messageIds: string[];
}

function str(v: unknown, max = 120): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined;
}

/** Cursor's stage from the model it ran: composer models are the second stage. */
export function deriveStage(provider: string, model: string | undefined): Stage | null {
  if (provider === 'claude' || provider === 'codex') return provider;
  if (provider === 'cursor') return model && /composer/i.test(model) ? 'cursor:composer' : 'cursor:premium';
  return null;
}

export function sanitizeBlockReport(content: Record<string, unknown>): BlockReport | null {
  const provider = str(content.provider, 20)?.toLowerCase();
  if (!provider) return null;
  const model = str(content.model);
  const claimed = str(content.stage, 20) as Stage | undefined;
  const stage =
    claimed && (STAGES as readonly string[]).includes(claimed) && stageProvider(claimed) === provider
      ? claimed
      : deriveStage(provider, model);
  if (!stage) return null;
  const kind = content.kind === 'model_unavailable' ? 'model_unavailable' : 'usage';
  const resetsAt =
    typeof content.resetsAt === 'number' && Number.isFinite(content.resetsAt) ? content.resetsAt : undefined;
  const messageIds = Array.isArray(content.messageIds)
    ? content.messageIds
        .filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length < 200)
        .slice(0, 50)
    : [];
  return {
    provider,
    stage,
    kind,
    classification: str(content.classification, 40) ?? 'usage',
    resetsAt,
    window: str(content.window, 40),
    model,
    messageIds,
  };
}

// ── Notice text ──

function when(iso: string, timezone: string): string {
  return formatLocalTime(iso, timezone);
}

/** "5-hour", "weekly", "weekly Opus" from Claude's rateLimitType. */
export function windowLabel(window: string | undefined): string {
  if (!window) return '';
  const w = window.toLowerCase();
  if (w === 'five_hour') return '5-hour';
  if (w === 'seven_day') return 'weekly';
  const m = w.match(/^seven_day_(\w+)$/);
  if (m) return `weekly ${m[1][0].toUpperCase()}${m[1].slice(1)}`;
  return w.replace(/_/g, ' ');
}

/** Why `stage` was left, e.g. "Claude is out of its 5-hour usage until Dec 3, 2026, 4:00 PM." */
export function blockReason(stage: Stage, block: BlockRecord | undefined, timezone: string = TIMEZONE): string {
  const label = stageLabel(stage);
  if (!block) return '';
  const until = when(block.until, timezone);
  if (stage === 'cursor:premium') return `Cursor's premium-model usage is out; trying it again after ${until}.`;
  if (block.reason === 'forced') return `${label} is blocked for testing until ${until}.`;
  if (block.reason === 'overloaded') return `${label} is overloaded; trying it again after ${until}.`;
  if (block.reason === 'quota') return `${label} is out of credits; trying it again after ${until}.`;
  if (block.fromReset) {
    const w = windowLabel(block.window);
    return `${label} is out of ${w ? `its ${w} ` : ''}usage until ${until}.`;
  }
  return `${label} is out of usage; trying it again after ${until}.`;
}

/**
 * The owner-DM text for a stage change, or null when it is not worth a
 * message (first spawn on the primary).
 */
export function switchNotice(
  change: Pick<StageChange, 'from' | 'to' | 'primary'> & { groupName: string },
  blocks: Partial<Record<Stage, BlockRecord>>,
  timezone: string = TIMEZONE,
): string | null {
  const { from, to, primary, groupName } = change;
  // fork (Tia, 2026-12-18): only a provider/stage change is news. A new model
  // or tier on the same stage (a task naming another model) is not a switch.
  if (from && from.stage === to.stage) return null;
  const toLabel = stageLabel(to.stage);
  const better = !from || stageIndex(to.stage, primary) < stageIndex(from.stage, primary);
  if (from && better) {
    return `${groupName} is back on **${toLabel}** (\`${to.model}\`).`;
  }
  if (!from && stageIndex(to.stage, primary) === 0) return null;
  const reasons: string[] = [];
  // Every stage ahead of the new one that is blocked explains the switch.
  for (const s of STAGES) {
    const i = stageIndex(s, primary);
    if (i < 0 || i >= stageIndex(to.stage, primary)) continue;
    const r = blockReason(s, blocks[s], timezone);
    if (r) reasons.push(r);
  }
  const head = `${groupName} switched to **${toLabel}** (model \`${to.model}\`, ${to.tier} tier).`;
  return reasons.length ? `${head} ${reasons.join(' ')}` : head;
}

export function creditsEndedNotice(untilIso: string | undefined, timezone: string = TIMEZONE): string {
  const after = untilIso ? ` Falling back until ${when(untilIso, timezone)}.` : ' Falling back.';
  return `Claude refused again while you were using usage credits: extra usage may be off or used up.${after}`;
}

export function allBlockedNotice(earliestIso: string, timezone: string = TIMEZONE): string {
  return `All providers are out of usage until ${when(earliestIso, timezone)}. Your message is queued and will run then.`;
}

// ── Notices ──

/** True (and records it) when `key` has not fired within `windowMs`. */
function claimNotice(key: string, now: Date, windowMs: number): boolean {
  return updateFallbackState((state) => {
    const last = state.notices[key];
    if (last && now.getTime() - Date.parse(last) < windowMs) return false;
    state.notices[key] = now.toISOString();
    return true;
  });
}

function handleStageChange(change: StageChange): void {
  const now = new Date();
  const blocks = loadFallbackState().blocks;
  const text = switchNotice({ ...change, groupName: change.agentGroup.name }, blocks);
  void providerUsage.setProvider(change.agentGroup.id, change.to.provider);
  if (!text) return;
  const key = `switch|${change.agentGroup.id}|${change.from?.stage ?? '-'}>${change.to.stage}|${change.to.model}`;
  if (!claimNotice(key, now, NOTICE_DEDUPE_MS)) return;
  void sendOwnerDm(text)
    .then(() => log.info('provider-fallback: switch notice sent', { text }))
    .catch((err) =>
      log.warn('provider-fallback: switch notice failed', { err: err instanceof Error ? err.message : String(err) }),
    );
}

/** The session's own chat (with its thread), or null for task / agent sessions. */
async function postToSessionChat(session: Session, text: string): Promise<boolean> {
  const adapter = getDeliveryAdapter();
  if (!adapter || !session.messaging_group_id) return false;
  const mg = await getMessagingGroup(session.messaging_group_id);
  if (!mg) return false;
  await adapter.deliver(
    mg.channel_type,
    mg.platform_id,
    session.thread_id,
    'chat',
    JSON.stringify({ text }),
    undefined,
    mg.instance,
  );
  return true;
}

// ── Delivery action ──

export async function handleProviderBlocked(content: Record<string, unknown>, session: Session): Promise<void> {
  const group = await getAgentGroup(session.agent_group_id);
  if (!group || !isFallbackEnabled(group.folder)) {
    log.warn('provider-fallback: provider_blocked from a group not in PROVIDER_FALLBACK_GROUPS, ignored', {
      agentGroupId: session.agent_group_id,
    });
    return;
  }
  const report = sanitizeBlockReport(content);
  if (!report) {
    log.warn('provider-fallback: malformed provider_blocked report, ignored', { sessionId: session.id });
    return;
  }
  const now = new Date();
  let creditsEnded = false;
  const record = updateFallbackState((state) => {
    // Claude refused while Tia said she was using credits: they are not on,
    // or they ran out. Credits mode ends here and the block applies as usual.
    if (report.stage === 'claude' && report.kind === 'usage' && creditsActive(state, now)) {
      delete state.credits;
      creditsEnded = true;
    }
    if (report.kind === 'model_unavailable' && report.model && report.stage === 'cursor:premium') {
      state.unavailableModels[report.model] = new Date(now.getTime() + UNAVAILABLE_MODEL_MS).toISOString();
      return null;
    }
    let resetsAtMs = report.resetsAt;
    if (resetsAtMs === undefined && report.stage === 'codex') {
      resetsAtMs = codexResetFromSnapshot(readChatgptSnapshot(), now);
    }
    return recordBlock(state, report.stage, { resetsAtMs, reason: report.classification, window: report.window }, now);
  });
  log.info('provider-fallback: provider blocked', {
    sessionId: session.id,
    stage: report.stage,
    kind: report.kind,
    classification: report.classification,
    until: record?.until,
    model: report.model,
    messages: report.messageIds.length,
  });
  if (creditsEnded) {
    const text = creditsEndedNotice(record?.until);
    void sendOwnerDm(text)
      .then(() => log.info('provider-fallback: credits-ended notice sent', { text }))
      .catch((err) =>
        log.warn('provider-fallback: credits-ended notice failed', {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
  }

  const primary = await primaryProviderOf(group.id);
  const table = loadModelTiers();
  const plan = readChatgptSnapshot().plan;
  const kind = sessionKind(session);
  const state = loadFallbackState();
  const selection = selectStage({ state, kind, plan, table, primary, now, folder: group.folder });
  if (selection) {
    await restartSessionForFallback(session, `provider-fallback:${report.stage}`);
    return;
  }

  // Everything this session may use is blocked: queue the message until the
  // earliest reset (the due-message sweep wakes it then) and say so once.
  const earliest =
    earliestReopen({ state, kind, plan, table, primary, folder: group.folder }) ??
    new Date(now.getTime() + 15 * 60 * 1000).toISOString();
  const delaySec = Math.max(60, Math.ceil((Date.parse(earliest) - now.getTime()) / 1000));
  await withExistingMailboxSession(session.agent_group_id, session.id, (mb) => {
    for (const id of report.messageIds) mb.retryWithBackoff(id, delaySec);
  });
  stopSessionForFallback(session.id, 'provider-fallback:all-blocked');
  if (!claimNotice(`all|${session.id}|${earliest}`, now, Number.POSITIVE_INFINITY)) return;
  const text = allBlockedNotice(earliest);
  try {
    const posted = await postToSessionChat(session, text);
    if (!posted) await sendOwnerDm(text);
    log.info('provider-fallback: all providers blocked — message queued', { sessionId: session.id, until: earliest });
  } catch (err) {
    log.warn('provider-fallback: all-blocked notice failed', { err: err instanceof Error ? err.message : String(err) });
  }
}

onStageChange(handleStageChange);

registerDeliveryAction(
  'provider_blocked',
  async (content, session: Session) => {
    try {
      await handleProviderBlocked(content, session);
    } catch (err) {
      log.warn('provider-fallback: provider_blocked failed', {
        sessionId: session.id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  },
  unguarded(
    'scoped to the reporting session: records an install-wide usage block and restarts only that session; accepted only from PROVIDER_FALLBACK_GROUPS',
  ),
);

export type { SessionRecord };
