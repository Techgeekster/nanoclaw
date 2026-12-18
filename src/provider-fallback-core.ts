/**
 * Provider fallback — block registry, chain selection and the spawn hook
 * (fork module; see docs/plans/provider-fallback.md).
 *
 * Kept free of delivery imports so `container-runner.ts` and `delivery.ts`
 * can call into it. The delivery action, notices and switch-back sweep live
 * in `provider-fallback.ts`, which registers itself as the stage-change
 * listener.
 *
 * State (install-wide, because subscriptions are per account, not per agent)
 * is one JSON file, `data/provider-fallback.json`, written atomically:
 *   blocks             blocked-until per stage (claude, codex, cursor:premium,
 *                      cursor:composer) with the reason and a strike count
 *                      for the no-reset backoff (15 min doubling, max 2 h)
 *   unavailableModels  Cursor models Cursor said are unavailable → until
 *   sessions           the stage/model each fallback-enabled session last
 *                      spawned on (drives the reply tag, notices, switch-back)
 *   notices            dedupe keys for owner/channel notices
 *   credits            Claude usage credits Tia said she is using, until the
 *                      window that blocked Claude resets (`ncl claude-credits`)
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { DATA_DIR, DEFAULT_MODEL } from './config.js';
import type { ContainerConfig } from './container-config.js';
import { log } from './log.js';
import {
  loadModelTiers,
  planAllowsCodexCoding,
  providerFallbackGroups,
  providerFallbackSkip,
  resolveTierModel,
  STAGES,
  stageLabel,
  stageProvider,
  TIERS,
  type ModelTierTable,
  type Stage,
  type Tier,
  type TierModel,
} from './provider-fallback-config.js';
import type { AgentGroup, Session } from './types.js';

// ── State ──

export interface BlockRecord {
  /** ISO time the stage may be tried again. */
  until: string;
  /** rate_limit | quota | overloaded | usage | forced */
  reason: string;
  /** Claude's rateLimitType (five_hour, seven_day, …) when known. */
  window?: string;
  /** True when `until` came from the provider (a real reset), false for backoff. */
  fromReset: boolean;
  /** Consecutive no-reset blocks, for the doubling backoff. */
  strikes: number;
  setAt: string;
}

export interface SessionRecord {
  agentGroupId: string;
  stage: Stage;
  provider: string;
  model: string;
  effort?: string;
  tier: Tier;
  /** Changes on every switch into a fallback stage; the container starts that provider's thread fresh when it changes. */
  switchId: string;
  since: string;
  seenAt: string;
  /** Set by the sweep when it stopped the idle container so the next spawn moves provider. */
  movePending?: boolean;
}

/**
 * Tia is paying for Claude usage past her plan's limit (extra usage credits).
 * Set by `ncl claude-credits on`, which clears the Claude block; lasts until
 * the block it cleared would have ended, i.e. the limit's own reset.
 */
export interface CreditsRecord {
  since: string;
  /** When the limit that blocked Claude resets; credits mode ends then. */
  until: string;
  /** Claude's rateLimitType of the block that was cleared, when known. */
  window?: string;
}

export interface FallbackState {
  blocks: Partial<Record<Stage, BlockRecord>>;
  unavailableModels: Record<string, string>;
  sessions: Record<string, SessionRecord>;
  notices: Record<string, string>;
  credits?: CreditsRecord;
}

export const STATE_PATH = path.join(DATA_DIR, 'provider-fallback.json');
export const USAGE_SNAPSHOT_PATH = path.join(DATA_DIR, 'provider-usage.json');

export const BACKOFF_BASE_MS = 15 * 60 * 1000;
export const BACKOFF_MAX_MS = 2 * 60 * 60 * 1000;
/** A provider reset further out than this is treated as bogus and capped. */
const MAX_RESET_MS = 35 * 24 * 60 * 60 * 1000;
/** A new no-reset block within this long of the previous one's expiry doubles the backoff. */
const STRIKE_MEMORY_MS = 6 * 60 * 60 * 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const NOTICE_TTL_MS = 3 * 24 * 60 * 60 * 1000;
export const UNAVAILABLE_MODEL_MS = 24 * 60 * 60 * 1000;

let statePath = STATE_PATH;
let usageSnapshotPath = USAGE_SNAPSHOT_PATH;

/** Test seam: point the registry at temp files. */
export function _setFallbackPathsForTesting(paths: { state?: string; usage?: string }): void {
  statePath = paths.state ?? STATE_PATH;
  usageSnapshotPath = paths.usage ?? USAGE_SNAPSHOT_PATH;
}

export function emptyState(): FallbackState {
  return { blocks: {}, unavailableModels: {}, sessions: {}, notices: {} };
}

export function loadFallbackState(): FallbackState {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Partial<FallbackState>;
    return {
      blocks: raw.blocks ?? {},
      unavailableModels: raw.unavailableModels ?? {},
      sessions: raw.sessions ?? {},
      notices: raw.notices ?? {},
      ...(raw.credits ? { credits: raw.credits } : {}),
    };
  } catch {
    return emptyState();
  }
}

export function saveFallbackState(state: FallbackState): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, statePath);
}

/** Read-modify-write. Everything here is synchronous, so one process never interleaves two updates. */
export function updateFallbackState<T>(fn: (state: FallbackState) => T): T {
  const state = loadFallbackState();
  const out = fn(state);
  saveFallbackState(state);
  return out;
}

/** Drop expired bookkeeping. Blocks are kept a while after expiry so strikes can double. */
export function pruneState(state: FallbackState, now: Date): void {
  const t = now.getTime();
  for (const [stage, b] of Object.entries(state.blocks) as Array<[Stage, BlockRecord]>) {
    if (Date.parse(b.until) + STRIKE_MEMORY_MS < t) delete state.blocks[stage];
  }
  for (const [model, until] of Object.entries(state.unavailableModels)) {
    if (Date.parse(until) < t) delete state.unavailableModels[model];
  }
  for (const [id, s] of Object.entries(state.sessions)) {
    if (Date.parse(s.seenAt) + SESSION_TTL_MS < t) delete state.sessions[id];
  }
  for (const [key, at] of Object.entries(state.notices)) {
    if (Date.parse(at) + NOTICE_TTL_MS < t) delete state.notices[key];
  }
  if (state.credits && !creditsActive(state, now)) delete state.credits;
}

// ── Blocks ──

export function isBlocked(state: FallbackState, stage: Stage, now: Date): boolean {
  const b = state.blocks[stage];
  return !!b && Date.parse(b.until) > now.getTime();
}

export function backoffMs(strikes: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, strikes - 1), BACKOFF_MAX_MS);
}

export interface BlockInput {
  /** Epoch ms of the provider's reset, if it gave one. */
  resetsAtMs?: number;
  reason: string;
  window?: string;
}

/** Record (or extend) a block. Returns the record written. */
export function recordBlock(state: FallbackState, stage: Stage, input: BlockInput, now: Date): BlockRecord {
  const t = now.getTime();
  const prev = state.blocks[stage];
  const reset =
    input.resetsAtMs !== undefined && Number.isFinite(input.resetsAtMs) && input.resetsAtMs > t
      ? Math.min(input.resetsAtMs, t + MAX_RESET_MS)
      : undefined;
  let record: BlockRecord;
  if (reset !== undefined) {
    record = {
      until: new Date(reset).toISOString(),
      reason: input.reason,
      window: input.window,
      fromReset: true,
      strikes: 0,
      setAt: now.toISOString(),
    };
  } else {
    // Still blocked by an earlier report (several sessions hit the same
    // limit at once): keep it rather than doubling once per session.
    if (prev && Date.parse(prev.until) > t) return prev;
    const recent = prev && !prev.fromReset && Date.parse(prev.until) + STRIKE_MEMORY_MS > t;
    const strikes = recent ? prev.strikes + 1 : 1;
    record = {
      until: new Date(t + backoffMs(strikes)).toISOString(),
      reason: input.reason,
      window: input.window,
      fromReset: false,
      strikes,
      setAt: now.toISOString(),
    };
  }
  // Never shorten a longer block that is still in force.
  if (prev && Date.parse(prev.until) > Date.parse(record.until)) return prev;
  state.blocks[stage] = record;
  return record;
}

export function clearBlock(state: FallbackState, stage: Stage): void {
  delete state.blocks[stage];
}

// ── Claude usage credits (`ncl claude-credits`) ──

export function creditsActive(state: FallbackState, now: Date): boolean {
  return !!state.credits && Date.parse(state.credits.until) > now.getTime();
}

/** Block reasons that paying for extra usage gets past. Overload and test blocks are not. */
const CREDIT_REASONS = new Set(['quota', 'rate_limit']);

export type CreditsOnResult =
  | { status: 'on'; credits: CreditsRecord }
  | { status: 'already_on'; credits: CreditsRecord }
  | { status: 'not_blocked' }
  | { status: 'not_usage'; block: BlockRecord };

/**
 * Tia says she is using Claude usage credits: clear the Claude usage block so
 * sessions go back to Claude (the sweep moves idle ones within a minute), and
 * remember the limit's reset as the end of credits mode. If the credits are
 * not really on or run out, Claude refuses again and the normal block returns.
 */
export function startClaudeCredits(state: FallbackState, now: Date): CreditsOnResult {
  const block = state.blocks.claude;
  if (!block || Date.parse(block.until) <= now.getTime()) {
    if (state.credits && creditsActive(state, now)) return { status: 'already_on', credits: state.credits };
    return { status: 'not_blocked' };
  }
  if (!CREDIT_REASONS.has(block.reason)) return { status: 'not_usage', block };
  const credits: CreditsRecord = { since: now.toISOString(), until: block.until, window: block.window };
  state.credits = credits;
  clearBlock(state, 'claude');
  return { status: 'on', credits };
}

/**
 * Stop using credits before the limit resets: put the Claude block back until
 * that reset, so sessions move to the fallback again. Null when credits were off.
 */
export function stopClaudeCredits(state: FallbackState, now: Date): CreditsRecord | null {
  const credits = state.credits;
  delete state.credits;
  if (!credits || Date.parse(credits.until) <= now.getTime()) return null;
  state.blocks.claude = {
    until: credits.until,
    reason: 'quota',
    window: credits.window,
    fromReset: true,
    strikes: 0,
    setAt: now.toISOString(),
  };
  return credits;
}

// ── Usage snapshot (written by provider-usage.ts) ──

export interface ChatgptSnapshot {
  plan?: string;
  percent?: number;
  /** Epoch seconds. */
  resetAt?: number;
}

export function readChatgptSnapshot(): ChatgptSnapshot {
  try {
    const raw = JSON.parse(fs.readFileSync(usageSnapshotPath, 'utf8')) as { chatgpt?: ChatgptSnapshot };
    return raw.chatgpt ?? {};
  } catch {
    return {};
  }
}

/**
 * A Codex block with no reset time: when the saved ChatGPT snapshot shows the
 * window is (nearly) used up, its reset is the real answer; otherwise back off.
 */
export function codexResetFromSnapshot(snapshot: ChatgptSnapshot, now: Date): number | undefined {
  if (snapshot.percent === undefined || snapshot.percent < 95 || !snapshot.resetAt) return undefined;
  const ms = snapshot.resetAt * 1000;
  return ms > now.getTime() ? ms : undefined;
}

// ── Selection ──

export type SessionKind = 'chat' | 'work';

/** Ruby's own conversations are chat; scheduled tasks and agent-to-agent/sub-agent sessions are work. */
export function sessionKind(session: Pick<Session, 'messaging_group_id'>): SessionKind {
  return session.messaging_group_id ? 'chat' : 'work';
}

/**
 * The fixed chain, with the group's own provider moved to the front and any
 * provider in PROVIDER_FALLBACK_SKIP left out (never the group's own).
 */
export function chainFor(primaryProvider: string, skip: Set<string> = providerFallbackSkip()): Stage[] {
  const p = primaryProvider.toLowerCase();
  const first = STAGES.filter((s) => stageProvider(s) === p);
  const rest = STAGES.filter((s) => !first.includes(s) && !skip.has(stageProvider(s)));
  return [...first, ...rest];
}

/**
 * Fallback chain for one session. Ruby and Pawsie (`cursorOpusFolders`) keep
 * orchestrator chats on Cursor premium (Opus) but send task / sub-agent work
 * straight to Composer to spare premium quota.
 */
export function chainForSession(args: {
  primary: string;
  skip?: Set<string>;
  kind: SessionKind;
  folder?: string;
  table: ModelTierTable;
}): Stage[] {
  const chain = chainFor(args.primary, args.skip ?? providerFallbackSkip());
  if (args.kind === 'work' && args.folder && args.table.cursorOpusFolders.includes(args.folder)) {
    return chain.filter((s) => s !== 'cursor:premium');
  }
  return chain;
}

export interface Selection {
  stage: Stage;
  codexCoding: boolean;
}

let loggedPlanFallback = false;

export function _resetLoggedPlanFallbackForTesting(): void {
  loggedPlanFallback = false;
}

/**
 * Whether a stage may serve this kind of session. Codex serves work (tasks,
 * sub-agents) only on a Plus/Pro plan whose coding column has been filled
 * and approved; Go and unknown plans keep Codex for chat.
 */
export function stageServes(
  stage: Stage,
  kind: SessionKind,
  plan: string | undefined,
  table: ModelTierTable,
): { ok: boolean; codexCoding: boolean } {
  if (stage !== 'codex' || kind === 'chat') return { ok: true, codexCoding: false };
  if (!planAllowsCodexCoding(plan)) return { ok: false, codexCoding: false };
  if (!table.codex.coding) {
    if (!loggedPlanFallback) {
      loggedPlanFallback = true;
      log.warn(
        'provider-fallback: ChatGPT plan allows Codex for coding work, but config/model-tiers.json has no approved codex.coding column — treating the plan as Go (Codex for chat only)',
        { plan },
      );
    }
    return { ok: false, codexCoding: false };
  }
  return { ok: true, codexCoding: true };
}

/** First usable stage of the chain, or null when every one is blocked. */
export function selectStage(args: {
  state: FallbackState;
  kind: SessionKind;
  plan: string | undefined;
  table: ModelTierTable;
  primary: string;
  now: Date;
  folder?: string;
}): Selection | null {
  for (const stage of chainForSession(args)) {
    const serves = stageServes(stage, args.kind, args.plan, args.table);
    if (!serves.ok) continue;
    if (isBlocked(args.state, stage, args.now)) continue;
    return { stage, codexCoding: serves.codexCoding };
  }
  return null;
}

/** Earliest time any stage this session may use reopens (ISO), or null if none is blocked. */
export function earliestReopen(args: {
  state: FallbackState;
  kind: SessionKind;
  plan: string | undefined;
  table: ModelTierTable;
  primary: string;
  folder?: string;
}): string | null {
  let best: number | null = null;
  for (const stage of chainForSession(args)) {
    if (!stageServes(stage, args.kind, args.plan, args.table).ok) continue;
    const b = args.state.blocks[stage];
    if (!b) continue;
    const t = Date.parse(b.until);
    if (best === null || t < best) best = t;
  }
  return best === null ? null : new Date(best).toISOString();
}

export function stageIndex(stage: Stage, primary: string): number {
  return chainFor(primary).indexOf(stage);
}

// ── Effective model ──

export interface EffectiveChoice {
  stage: Stage;
  provider: string;
  model: string;
  effort?: string;
  speed?: string;
  tier: Tier;
  /** False on the group's own provider: no override, no tag. */
  isFallback: boolean;
  /** Tier → model for the stage's column; the container resolves task --model with it. */
  tierModels: Record<Tier, string>;
}

export function sessionTier(kind: SessionKind, table: ModelTierTable): Tier {
  return kind === 'chat' ? table.chatTier : table.workTier;
}

function unavailableSet(state: FallbackState, now: Date): Set<string> {
  const t = now.getTime();
  return new Set(
    Object.entries(state.unavailableModels)
      .filter(([, u]) => Date.parse(u) > t)
      .map(([m]) => m),
  );
}

export function effectiveChoice(args: {
  selection: Selection;
  kind: SessionKind;
  table: ModelTierTable;
  state: FallbackState;
  primary: string;
  primaryModel: string | undefined;
  /** Agent-group folder. Cursor Opus pin applies only to cursorOpusFolders. */
  folder?: string;
  now: Date;
}): EffectiveChoice {
  const { selection, table } = args;
  const isFallback =
    stageProvider(selection.stage) !== args.primary.toLowerCase() || selection.stage === 'cursor:composer';
  // Ruby and Pawsie orchestrator chats stay on Opus on Cursor premium; their
  // task sessions skip premium (chainForSession) and use workTier on Composer.
  const tier =
    isFallback &&
    selection.stage === 'cursor:premium' &&
    args.kind === 'chat' &&
    !!args.folder &&
    table.cursorOpusFolders.includes(args.folder)
      ? 'heavy'
      : sessionTier(args.kind, table);
  const opts = { codexCoding: selection.codexCoding, unavailableModels: unavailableSet(args.state, args.now) };
  const tierModels = {} as Record<Tier, string>;
  for (const t of TIERS) {
    const m = resolveTierModel(table, selection.stage, t, opts);
    tierModels[t] = m?.model ?? '';
  }
  if (!isFallback) {
    // The group's own provider and model, untouched.
    return {
      stage: selection.stage,
      provider: stageProvider(selection.stage),
      model: args.primaryModel || resolveTierModel(table, selection.stage, tier, opts)?.model || '',
      tier,
      isFallback: false,
      tierModels,
    };
  }
  const m = resolveTierModel(table, selection.stage, tier, opts) as TierModel;
  return {
    stage: selection.stage,
    provider: stageProvider(selection.stage),
    model: m.model,
    effort: m.effort,
    speed: m.speed,
    tier,
    isFallback: true,
    tierModels,
  };
}

// ── Stage-change listener (notices live in provider-fallback.ts) ──

export interface StageChange {
  session: Session;
  agentGroup: AgentGroup;
  from: SessionRecord | undefined;
  to: SessionRecord;
  primary: string;
}

type StageChangeListener = (change: StageChange) => void;
let stageChangeListener: StageChangeListener | null = null;

export function onStageChange(listener: StageChangeListener | null): void {
  stageChangeListener = listener;
}

// ── Spawn hook ──

/** Per-process: what the last spawn of each session chose (feeds the container env). */
const spawnChoices = new Map<string, { choice: EffectiveChoice; switchId: string }>();

export function isFallbackEnabled(folder: string): boolean {
  return providerFallbackGroups().has(folder);
}

/**
 * Called by `spawnContainer` with the freshly materialized group config.
 * Returns the config this session's container should run with: unchanged for
 * groups without fallback and for sessions on their own provider, otherwise a
 * copy with the fallback provider/model/effort. The on-disk container.json
 * (shared by every session of the group) is never changed — the container
 * learns the override from its env (`providerFallbackContainerEnv`).
 * Never throws: a failure here logs and spawns on the configured provider.
 */
export function applyProviderFallbackAtSpawn(
  session: Session,
  agentGroup: AgentGroup,
  config: ContainerConfig,
  now: Date = new Date(),
): ContainerConfig {
  spawnChoices.delete(session.id);
  try {
    if (!isFallbackEnabled(agentGroup.folder)) return config;
    // An explicit per-session provider pin wins over fallback.
    if (session.agent_provider) return config;
    const table = loadModelTiers();
    const primary = (config.provider || 'claude').toLowerCase();
    const kind = sessionKind(session);
    const plan = readChatgptSnapshot().plan;
    const result = updateFallbackState((state) => {
      pruneState(state, now);
      const selection = selectStage({ state, kind, plan, table, primary, now, folder: agentGroup.folder }) ?? {
        // Everything is blocked: run on the group's own provider. It will be
        // rejected at once, report the block, and the message gets queued
        // until the earliest reset.
        stage: chainFor(primary)[0],
        codexCoding: false,
      };
      const choice = effectiveChoice({
        selection,
        kind,
        table,
        state,
        primary,
        primaryModel: config.model || DEFAULT_MODEL || undefined,
        folder: agentGroup.folder,
        now,
      });
      // Ruby and Pawsie keep their own configured effort (medium) on every
      // provider; a fallback tier never raises it (Tia, 2026-12-18).
      if (config.effort && table.cursorOpusFolders.includes(agentGroup.folder)) choice.effort = config.effort;
      const prev = state.sessions[session.id];
      const changed = !prev || prev.stage !== choice.stage || prev.model !== choice.model;
      const switchId = changed && choice.isFallback ? crypto.randomUUID() : (prev?.switchId ?? '');
      const record: SessionRecord = {
        agentGroupId: agentGroup.id,
        stage: choice.stage,
        provider: choice.provider,
        model: choice.model,
        effort: choice.effort,
        tier: choice.tier,
        switchId,
        since: changed ? now.toISOString() : (prev?.since ?? now.toISOString()),
        seenAt: now.toISOString(),
      };
      state.sessions[session.id] = record;
      return { choice, prev, record, changed, switchId };
    });
    spawnChoices.set(session.id, { choice: result.choice, switchId: result.switchId });
    // A first spawn on the primary is not a switch; anything else that moved is.
    const isSwitch = result.prev ? result.changed : result.choice.isFallback;
    if (isSwitch && stageChangeListener) {
      try {
        stageChangeListener({ session, agentGroup, from: result.prev, to: result.record, primary });
      } catch (err) {
        log.warn('provider-fallback: stage-change listener failed', { err });
      }
    }
    if (!result.choice.isFallback) return config;
    log.info('provider-fallback: spawning on fallback provider', {
      sessionId: session.id,
      stage: result.choice.stage,
      model: result.choice.model,
      tier: result.choice.tier,
    });
    const next: ContainerConfig = {
      ...config,
      provider: result.choice.provider,
      model: result.choice.model,
      effort: result.choice.effort,
    };
    // Claude's speed tier means nothing to the fallback provider.
    delete next.speed;
    delete next.fastMode;
    return next;
  } catch (err) {
    log.warn('provider-fallback: spawn hook failed — using the configured provider', {
      sessionId: session.id,
      err: err instanceof Error ? err.message : String(err),
    });
    return config;
  }
}

/** Container env for the session's last spawn choice (empty for groups without fallback). */
export function providerFallbackContainerEnv(sessionId: string): Record<string, string> {
  const entry = spawnChoices.get(sessionId);
  if (!entry) return {};
  const { choice, switchId } = entry;
  const env: Record<string, string> = {
    NANOCLAW_PROVIDER_FALLBACK: '1',
    NANOCLAW_FALLBACK_STAGE: choice.stage,
    NANOCLAW_MODEL_TIERS: JSON.stringify(choice.tierModels),
  };
  if (choice.isFallback) {
    env.NANOCLAW_FALLBACK_PROVIDER = choice.provider;
    env.NANOCLAW_FALLBACK_MODEL = choice.model;
    if (choice.effort) env.NANOCLAW_FALLBACK_EFFORT = choice.effort;
    if (switchId) env.NANOCLAW_FALLBACK_SWITCH_ID = switchId;
  }
  return env;
}

// ── Reply tag ──

/** `(via Codex · gpt-6-luna)` for sessions on a fallback stage, else null. */
export function fallbackTagFor(record: SessionRecord | undefined, primary = 'claude'): string | null {
  if (!record) return null;
  const isFallback = record.provider !== primary || record.stage === 'cursor:composer';
  if (!isFallback) return null;
  return `(via ${stageLabel(record.stage)} · ${record.model})`;
}

/**
 * Append the fallback tag to a plain text post. Called by delivery with the
 * final content string; returns it unchanged for anything else. On Discord
 * the tag uses subtext (`-# `) so it renders small.
 */
export function tagFallbackReply(session: Pick<Session, 'id'>, channelType: string, deliveredContent: string): string {
  try {
    const record = loadFallbackState().sessions[session.id];
    if (!record) return deliveredContent;
    const tag = fallbackTagFor(record, primaryOfRecord(record));
    if (!tag) return deliveredContent;
    const content = JSON.parse(deliveredContent) as Record<string, unknown>;
    if (typeof content.text !== 'string' || !content.text || content.type !== undefined) return deliveredContent;
    if (content.operation !== undefined) return deliveredContent;
    if (content.text.includes(tag)) return deliveredContent;
    const line = channelType === 'discord' ? `-# ${tag}` : tag;
    return JSON.stringify({ ...content, text: `${content.text}\n${line}` });
  } catch {
    return deliveredContent;
  }
}

/** Records only exist for fallback-enabled groups whose primary is Claude today; keep the hook general. */
function primaryOfRecord(_record: SessionRecord): string {
  return 'claude';
}

/** The provider the group's most recently spawned session is on, or null when none is tracked. */
export function effectiveProviderForGroup(agentGroupId: string): string | null {
  const state = loadFallbackState();
  let best: SessionRecord | undefined;
  for (const s of Object.values(state.sessions)) {
    if (s.agentGroupId !== agentGroupId) continue;
    if (!best || Date.parse(s.seenAt) > Date.parse(best.seenAt)) best = s;
  }
  return best?.provider ?? null;
}

/** Test seam. */
export function _getSpawnChoiceForTesting(sessionId: string): EffectiveChoice | undefined {
  return spawnChoices.get(sessionId)?.choice;
}
