/**
 * Provider fallback — container side (fork module; docs/plans/provider-fallback.md).
 *
 * The host turns this on per session with env vars (src/provider-fallback-core.ts):
 *   NANOCLAW_PROVIDER_FALLBACK=1      the group has fallback; report usage blocks
 *   NANOCLAW_FALLBACK_STAGE           claude | codex | cursor:premium | cursor:composer
 *   NANOCLAW_FALLBACK_PROVIDER/MODEL/EFFORT
 *                                     override container.json (which every session
 *                                     of the group shares) for this session only
 *   NANOCLAW_FALLBACK_SWITCH_ID       changes on every switch into a fallback; the
 *                                     provider's old thread is dropped so the session
 *                                     starts fresh with the history backfill
 *   NANOCLAW_MODEL_TIERS              tier → model on this stage, for task --model
 *
 * What it does:
 *   - classify provider errors: only usage limits (Claude rate_limit / quota /
 *     529 overload, Codex rate-limit / quota, Cursor usage-limit) count; auth
 *     errors, tool errors and timeouts never do,
 *   - report a block to the host as a `provider_blocked` system message and
 *     leave the batch pending (no failure notice) — the host restarts the
 *     session on the next provider and the message replays there,
 *   - wire rtk into Codex and Cursor hooks (Claude's is in settings.json).
 *
 * Without NANOCLAW_PROVIDER_FALLBACK nothing here changes behavior, except the
 * rtk hooks (guarded by `test -x`) and tier names in task --model on Claude.
 */
import fs from 'fs';
import path from 'path';

import type { RunnerConfig } from './config.js';
import { markProcessing } from './db/messages-in.js';
import { writeMessageOut } from './db/messages-out.js';
import { clearContinuation } from './db/session-state.js';
import { getAgentMailbox } from './mailbox/index.js';
import type { AgentQuery, ProviderEvent } from './providers/types.js';

function log(msg: string): void {
  console.error(`[provider-fallback] ${msg}`);
}

export function fallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NANOCLAW_PROVIDER_FALLBACK === '1';
}

// ── Config override ──

/**
 * Apply the host's per-session provider override to the loaded config, in
 * place (so `getConfig()` agrees). Returns the same object.
 */
export function applyProviderFallback(config: RunnerConfig, env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const provider = env.NANOCLAW_FALLBACK_PROVIDER;
  if (!provider) return config;
  config.provider = provider;
  config.model = env.NANOCLAW_FALLBACK_MODEL || undefined;
  config.effort = env.NANOCLAW_FALLBACK_EFFORT || undefined;
  config.speed = undefined;
  log(`Running on fallback provider ${provider} (model ${config.model ?? 'default'})`);
  return config;
}

const SWITCH_STATE_KEY = 'provider-fallback:switch-id';

/**
 * Startup step after the mailbox is up: on a new switch into a fallback
 * provider, drop that provider's stored thread so the session starts fresh
 * (the poll loop then prepends the history backfill), and wire rtk.
 */
export function prepareProviderFallback(providerName: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const switchId = env.NANOCLAW_FALLBACK_SWITCH_ID;
    if (switchId) {
      const ops = getAgentMailbox().operations;
      const key = `${SWITCH_STATE_KEY}:${providerName.toLowerCase()}`;
      if (ops.getState(key)?.value !== switchId) {
        clearContinuation(providerName);
        ops.setState(key, switchId);
        log(`New switch to ${providerName}: starting a fresh thread with recent history`);
      }
    }
  } catch (err) {
    log(`Switch bookkeeping failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  wireRtk(providerName);
}

/**
 * One paragraph appended to the runtime system prompt when this session runs
 * on a fallback provider, so the agent knows where it is and what differs.
 */
export function fallbackNote(providerName: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!env.NANOCLAW_FALLBACK_PROVIDER) return null;
  const model = env.NANOCLAW_FALLBACK_MODEL || 'default';
  const label =
    env.NANOCLAW_FALLBACK_STAGE === 'cursor:composer'
      ? 'Cursor Composer'
      : providerName[0].toUpperCase() + providerName.slice(1);
  const lines = [
    `You are running on ${label} (model ${model}) because Claude is out of usage; the host moves you back automatically when it resets.`,
    "Model tiers still apply: give tasks a tier (light, standard, heavy, premium) or haiku/sonnet/opus/fable and it resolves to this provider. Premium needs Tia's approval, as Fable does.",
  ];
  if (providerName === 'codex') {
    lines.push('This provider has no sub-agents: hand work you would give a sub-agent to an `ncl tasks` job instead.');
  }
  return lines.join(' ');
}

export function withFallbackNote(
  instructions: string,
  providerName: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const note = fallbackNote(providerName, env);
  return note ? `${instructions}\n\n${note}` : instructions;
}

// ── Tier resolution for task --model ──

const TIERS = ['light', 'standard', 'heavy', 'premium'] as const;
type Tier = (typeof TIERS)[number];
const ALIASES: Record<string, Tier> = { haiku: 'light', sonnet: 'standard', opus: 'heavy', fable: 'premium' };
const CLAUDE_MODELS: Record<Tier, string> = { light: 'haiku', standard: 'sonnet', heavy: 'opus', premium: 'fable' };

export function toTier(name: string): Tier | null {
  const n = name.trim().toLowerCase();
  if ((TIERS as readonly string[]).includes(n)) return n as Tier;
  return ALIASES[n] ?? null;
}

/**
 * A task's `--model` (haiku|sonnet|opus|fable or a tier name) → the model on
 * the provider this container runs. Codex takes its model from config.toml,
 * never per query, so it gets none. Unknown names pass through unchanged.
 */
export function resolveTaskModel(
  model: string | undefined,
  providerName: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!model) return undefined;
  const tier = toTier(model);
  if (!tier) return model;
  if (providerName === 'codex') return undefined;
  if (env.NANOCLAW_MODEL_TIERS) {
    try {
      const map = JSON.parse(env.NANOCLAW_MODEL_TIERS) as Partial<Record<Tier, string>>;
      if (map[tier]) return map[tier];
    } catch {
      /* fall through */
    }
  }
  return providerName === 'claude' ? CLAUDE_MODELS[tier] : model;
}

// ── Block classification ──

export interface DetectedBlock {
  kind: 'usage' | 'model_unavailable';
  /** rate_limit | quota | overloaded | usage */
  classification: string;
  /** Epoch ms. */
  resetsAt?: number;
  window?: string;
  detail: string;
}

const AUTH_RE =
  /\b(401|403)\b|unauthori[sz]ed|unauthenticated|authenticat|invalid[ _-]?api[ _-]?key|api key|not logged in|log ?in again|credential|forbidden|permission denied/i;
const USAGE_RE =
  /rate[ _-]?limit|usage[ _-]?limit|quota|too many requests|\b429\b|resource[ _-]?exhausted|out of credits|credits?_required|insufficient[ _-]?(quota|credits?)|limit (reached|exceeded)|hit (your|the) (usage )?limit|premium (requests?|usage|model usage)/i;
const OVERLOAD_RE = /overloaded|\b529\b/i;
const MODEL_UNAVAILABLE_RE =
  /invalid[ _-]?model|unknown model|model\b.{0,60}\b(not (available|found|supported|enabled)|unavailable|does not exist)/i;

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

/** Pull a reset time out of an error text: an ISO stamp, a `|<epoch>` suffix, or "try again in 2 hours 5 minutes". */
export function parseResetFromText(text: string, now: number = Date.now()): number | undefined {
  const iso = text.match(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/);
  if (iso) {
    const t = Date.parse(iso[1]);
    if (Number.isFinite(t) && t > now) return t;
  }
  const epoch = text.match(/\|(\d{10}|\d{13})\b/);
  if (epoch) {
    const n = Number(epoch[1]);
    const t = epoch[1].length === 10 ? n * 1000 : n;
    if (t > now) return t;
  }
  const rel = text.match(
    /(?:try again|resets?|available( again)?|retry)\s+in\s+((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?)+)/i,
  );
  if (rel) {
    let total = 0;
    for (const m of rel[2].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
      const unit = m[2].toLowerCase();
      const key = unit.startsWith('mo') ? null : unit.startsWith('mi') ? 'm' : unit[0];
      if (key && UNIT_MS[key]) total += Number(m[1]) * UNIT_MS[key];
    }
    if (total > 0) return now + total;
  }
  return undefined;
}

function eventText(event: ProviderEvent): { text: string; classification?: string } | null {
  if (event.type === 'error') return { text: event.message, classification: event.classification };
  if (event.type === 'result' && event.isError) return { text: event.error ?? event.text ?? '' };
  return null;
}

/**
 * Is this event a usage block that should move the session to the next
 * provider? `stage` tells Cursor's two stages apart: a model Cursor will not
 * serve is only a fallback reason on the premium stage.
 */
export function classifyProviderBlock(
  providerName: string,
  event: ProviderEvent,
  stage?: string,
  now: number = Date.now(),
): DetectedBlock | null {
  const src = eventText(event);
  if (!src) return null;
  const { text, classification } = src;
  const detail = text.slice(0, 300);
  if (classification === 'auth' || (AUTH_RE.test(text) && !USAGE_RE.test(text))) return null;

  if (providerName === 'claude') {
    // classifyRateLimitEvent (providers/claude.ts): "Rate limit [five_hour] (resets <ISO>)".
    if (event.type === 'error' && (classification === 'rate_limit' || classification === 'quota')) {
      const window = text.match(/\[([a-z0-9_]+)\]/i)?.[1];
      return { kind: 'usage', classification, resetsAt: parseResetFromText(text, now), window, detail };
    }
    if (event.type === 'result') {
      if (OVERLOAD_RE.test(text)) return { kind: 'usage', classification: 'overloaded', detail };
      if (USAGE_RE.test(text)) {
        return { kind: 'usage', classification: 'rate_limit', resetsAt: parseResetFromText(text, now), detail };
      }
    }
    return null;
  }

  if (providerName === 'codex') {
    if (classification === 'quota' || USAGE_RE.test(text)) {
      const cls = /credit|billing|insufficient/i.test(text) ? 'quota' : 'rate_limit';
      return { kind: 'usage', classification: cls, resetsAt: parseResetFromText(text, now), detail };
    }
    return null;
  }

  if (providerName === 'cursor') {
    if (stage !== 'cursor:composer' && (classification === 'invalid_model' || MODEL_UNAVAILABLE_RE.test(text))) {
      return { kind: 'model_unavailable', classification: 'model_unavailable', detail };
    }
    if (USAGE_RE.test(text) || /rate|resource_exhausted|quota|usage/i.test(classification ?? '')) {
      return { kind: 'usage', classification: 'usage', resetsAt: parseResetFromText(text, now), detail };
    }
    return null;
  }
  return null;
}

// ── Reporting ──

export class ProviderBlockedError extends Error {
  constructor(readonly block: DetectedBlock) {
    super(`Provider blocked (${block.classification}): ${block.detail}`);
    this.name = 'ProviderBlockedError';
  }
}

export function isProviderBlockedError(err: unknown): err is ProviderBlockedError {
  return err instanceof ProviderBlockedError;
}

/**
 * The query's unanswered inputs, oldest first: the opening batch, then each
 * follow-up push. Every result event answers the oldest. On a block these
 * are the messages to replay. Follow-ups are acked completed when pushed, so
 * they are re-claimed as processing (best effort: if the host already synced
 * the completion, that follow-up cannot be replayed).
 */
export class PendingInputs {
  private groups: Array<{ ids: string[]; followUp: boolean }> = [];
  constructor(initial: string[]) {
    if (initial.length) this.groups.push({ ids: [...initial], followUp: false });
  }
  pushed(ids: string[]): void {
    if (ids.length) this.groups.push({ ids: [...ids], followUp: true });
  }
  answered(): void {
    this.groups.shift();
  }
  ids(): string[] {
    return this.groups.flatMap((g) => g.ids);
  }
  followUpIds(): string[] {
    return this.groups.filter((g) => g.followUp).flatMap((g) => g.ids);
  }
}

/** Per-query tracker, set by the poll loop hook. */
let current: PendingInputs | null = null;

export function trackQueryInputs(initial: string[]): PendingInputs {
  current = new PendingInputs(initial);
  return current;
}

export function noteFollowUpPushed(ids: string[]): void {
  current?.pushed(ids);
}

export interface ReportDeps {
  write: (msg: { id: string; kind: string; content: string }) => Promise<unknown>;
  reclaim: (ids: string[]) => void;
  env: NodeJS.ProcessEnv;
}

const defaultReportDeps: ReportDeps = {
  write: (msg) => writeMessageOut(msg),
  reclaim: (ids) => markProcessing(ids),
  env: process.env,
};

/**
 * Hook called by processQuery for every provider event. Returns normally for
 * anything that is not a usage block (or when fallback is off). On a block:
 * reports it to the host, aborts the query and throws ProviderBlockedError,
 * which the poll loop treats as "leave the batch pending, send no notice".
 */
export async function checkProviderBlock(
  providerName: string,
  event: ProviderEvent,
  query: Pick<AgentQuery, 'abort'>,
  deps: ReportDeps = defaultReportDeps,
): Promise<void> {
  if (event.type === 'result' && !event.isError) {
    current?.answered();
    return;
  }
  if (!fallbackEnabled(deps.env)) return;
  const stage = deps.env.NANOCLAW_FALLBACK_STAGE;
  const block = classifyProviderBlock(providerName, event, stage);
  if (!block) {
    if (event.type === 'result') current?.answered();
    return;
  }
  const inputs = current;
  const messageIds = inputs?.ids() ?? [];
  try {
    const followUps = inputs?.followUpIds() ?? [];
    if (followUps.length) deps.reclaim(followUps);
  } catch (err) {
    log(`Re-claiming follow-ups failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  log(`Usage block on ${providerName} (${block.classification}) — handing ${messageIds.length} message(s) to the host`);
  await deps.write({
    id: `provider-blocked-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'system',
    content: JSON.stringify({
      action: 'provider_blocked',
      provider: providerName,
      stage: stage && stage.split(':')[0] === providerName ? stage : undefined,
      kind: block.kind,
      classification: block.classification,
      resetsAt: block.resetsAt,
      window: block.window,
      model: deps.env.NANOCLAW_FALLBACK_MODEL || undefined,
      messageIds,
      detail: block.detail,
    }),
  });
  try {
    query.abort();
  } catch {
    /* already closed */
  }
  throw new ProviderBlockedError(block);
}

/**
 * After a block: wait for the host to stop this container (it restarts the
 * session on the next provider). Returns when `signal` aborts (tests) or,
 * as a safety net, after `maxMs`; the runner then exits and the host's
 * due-message sweep wakes the session again.
 */
export async function parkForProviderSwitch(signal?: AbortSignal, maxMs = 5 * 60 * 1000): Promise<void> {
  log('Waiting for the host to switch providers');
  const deadline = Date.now() + maxMs;
  while (!signal?.aborted && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
  }
}

// ── rtk on Codex and Cursor ──

export const RTK_DIR = '/workspace/extra/rtk';
export const RTK_BIN = `${RTK_DIR}/rtk`;

/** Same guard as Claude's settings.json hook: a missing binary means commands run normally. */
export function rtkHookCommand(mode: 'codex' | 'cursor'): string {
  return `test -x ${RTK_BIN} && exec ${RTK_BIN} hook ${mode}; exit 0`;
}

function parseObject(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Codex `hooks.json`: add the rtk PreToolUse entry on Bash. The Codex
 * provider's own writer (reconcileCodexHooksJson) only replaces its memory
 * entry under SessionStart and keeps everything else, so this survives each
 * query's rewrite. Returns null when the file is not a JSON object (left alone).
 */
export function mergeCodexRtkHook(current: string): string | null {
  const doc = parseObject(current);
  if (!doc) return null;
  const hooks = (doc.hooks && typeof doc.hooks === 'object' ? doc.hooks : {}) as Record<string, unknown>;
  const command = rtkHookCommand('codex');
  const pre = Array.isArray(hooks.PreToolUse) ? (hooks.PreToolUse as unknown[]) : [];
  const has = pre.some((e) => JSON.stringify(e).includes(`${RTK_BIN} hook codex`));
  if (!has) pre.push({ matcher: 'Bash', hooks: [{ type: 'command', command, timeout: 10 }] });
  hooks.PreToolUse = pre;
  doc.hooks = hooks;
  return JSON.stringify(doc, null, 2) + '\n';
}

/**
 * Cursor `hooks.json` (user layer, ~/.cursor): add the rtk preToolUse entry on
 * Shell, the shape `rtk init --agent cursor` writes. The Cursor provider's
 * memory-hook merge keeps unrelated hooks.
 */
export function mergeCursorRtkHook(current: string): string | null {
  const doc = parseObject(current);
  if (!doc) return null;
  if (doc.version === undefined) doc.version = 1;
  const hooks = (doc.hooks && typeof doc.hooks === 'object' ? doc.hooks : {}) as Record<string, unknown>;
  const pre = Array.isArray(hooks.preToolUse) ? (hooks.preToolUse as unknown[]) : [];
  const has = pre.some((e) => JSON.stringify(e).includes(`${RTK_BIN} hook cursor`));
  if (!has) pre.push({ command: rtkHookCommand('cursor'), matcher: 'Shell' });
  hooks.preToolUse = pre;
  doc.hooks = hooks;
  return JSON.stringify(doc, null, 2) + '\n';
}

function writeMerged(filePath: string, merge: (current: string) => string | null): void {
  const current = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  const next = merge(current);
  if (next === null) {
    log(`Leaving ${filePath} alone: not a JSON object`);
    return;
  }
  if (next === current) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.rtk-${process.pid}.tmp`;
  fs.writeFileSync(tmp, next);
  fs.renameSync(tmp, filePath);
}

/**
 * Put rtk first on PATH (rewritten commands call `rtk` by name) and register
 * its hook for Codex or Cursor. Must run before the provider is created: the
 * provider copies process.env at construction. No-op for other providers or
 * when rtk is not mounted.
 */
export function wireRtk(
  providerName: string,
  opts: { env?: NodeJS.ProcessEnv; home?: string; rtkDir?: string } = {},
): boolean {
  const env = opts.env ?? process.env;
  const rtkDir = opts.rtkDir ?? RTK_DIR;
  if (providerName !== 'codex' && providerName !== 'cursor') return false;
  if (!fs.existsSync(path.join(rtkDir, 'rtk'))) return false;
  try {
    const parts = (env.PATH ?? '').split(':').filter(Boolean);
    if (parts[0] !== rtkDir) env.PATH = [rtkDir, ...parts.filter((p) => p !== rtkDir)].join(':');
    const home = opts.home ?? env.HOME ?? '/home/node';
    if (providerName === 'codex') writeMerged(path.join(home, '.codex', 'hooks.json'), mergeCodexRtkHook);
    else writeMerged(path.join(home, '.cursor', 'hooks.json'), mergeCursorRtkHook);
    log(`rtk hook wired for ${providerName}`);
    return true;
  } catch (err) {
    log(`rtk wiring failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}
