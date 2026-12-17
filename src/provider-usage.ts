/**
 * Provider usage monitor — host side (fork module).
 *
 * Containers of agent groups listed in USAGE_MONITOR_GROUPS run
 * `container/agent-runner/src/usage-monitor.ts`, which reports Claude
 * subscription and ChatGPT (Codex) usage as a `usage_update` system action.
 * This module:
 *   - accepts reports only from allow-listed agent groups,
 *   - persists the latest numbers + alert/topic bookkeeping in
 *     data/provider-usage.json (atomic write),
 *   - DMs the owner once when a usage window first reaches 75% (re-armed by
 *     the window's next reset),
 *   - writes a one-line summary into the topic of the Discord channels named
 *     in USAGE_TOPIC_CHANNELS (only when the text changed, at most once per
 *     5 minutes per channel — Discord allows 2 topic edits per 10 minutes).
 *
 * Telemetry only: every failure is logged and swallowed, nothing throws back
 * into the delivery poll.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR, DEFAULT_AGENT_PROVIDER, GROUPS_DIR, TIMEZONE } from './config.js';
import { getAgentGroup } from './db/agent-groups.js';
import { getContainerConfig } from './db/container-configs.js';
import { getMessagingGroupsByChannel } from './db/messaging-groups.js';
import { getDeliveryAdapter, registerDeliveryAction } from './delivery.js';
import { readEnvFile } from './env.js';
import { unguarded } from './guard/index.js';
import { log } from './log.js';
import { getOwners } from './modules/permissions/db/user-roles.js';
import { ensureUserDm } from './modules/permissions/user-dm.js';
import { effectiveProviderForGroup, isBlocked, loadFallbackState } from './provider-fallback-core.js';
import { usageMonitorGroups, usageTopicChannels } from './provider-usage-config.js';
import { resolveTimezone } from './timezone.js';
import type { Session } from './types.js';

// ── Types ──

export interface ClaudeWindow {
  percent: number;
  resetsText?: string;
}

export interface ClaudeUsage {
  session?: ClaudeWindow;
  week?: ClaudeWindow;
  fable?: ClaudeWindow;
}

export interface ChatgptUsage {
  percent: number;
  /** Epoch seconds. */
  resetAt?: number;
  windowSeconds?: number;
  plan?: string;
}

export interface UsageUpdate {
  observedAt: string;
  claude?: ClaudeUsage;
  chatgpt?: ChatgptUsage;
}

export interface AlertRecord {
  reset: string;
  percent: number;
  at: string;
}

export interface TopicRecord {
  text: string;
  /** ISO time of the last successful PATCH. */
  at: string;
  instance?: string;
}

export interface UsageState {
  claude?: ClaudeUsage & { observedAt: string };
  chatgpt?: ChatgptUsage & { observedAt: string };
  provider?: string;
  /** Per alert window: the reset key it last fired for. */
  alerts: Record<string, AlertRecord>;
  /** Per Discord channel id. */
  topics: Record<string, TopicRecord>;
}

export const ALERT_THRESHOLD = 75;
export const TOPIC_MIN_INTERVAL_MS = 5 * 60 * 1000;
const CHANNEL_NAME_TTL_MS = 6 * 60 * 60 * 1000;
const DISCORD_API = 'https://discord.com/api/v10';
const HTTP_TIMEOUT_MS = 15_000;

// ── Validation ──

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function str(v: unknown, max = 200): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined;
}

function claudeWindow(v: unknown): ClaudeWindow | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const percent = num(o.percent);
  if (percent === undefined) return undefined;
  const resetsText = str(o.resetsText);
  return resetsText ? { percent, resetsText } : { percent };
}

/**
 * Keep only the fields this module knows, with the right types. Anything else
 * the container sent is dropped here and never persisted or logged.
 */
export function sanitizeUsageUpdate(content: Record<string, unknown>): UsageUpdate | null {
  const observedAt = str(content.observedAt, 40) ?? new Date().toISOString();
  const out: UsageUpdate = { observedAt };
  if (content.claude && typeof content.claude === 'object') {
    const c = content.claude as Record<string, unknown>;
    const claude: ClaudeUsage = {};
    const session = claudeWindow(c.session);
    const week = claudeWindow(c.week);
    const fable = claudeWindow(c.fable);
    if (session) claude.session = session;
    if (week) claude.week = week;
    if (fable) claude.fable = fable;
    if (session || week || fable) out.claude = claude;
  }
  if (content.chatgpt && typeof content.chatgpt === 'object') {
    const g = content.chatgpt as Record<string, unknown>;
    const percent = num(g.percent);
    if (percent !== undefined) {
      const chatgpt: ChatgptUsage = { percent };
      const resetAt = num(g.resetAt);
      const windowSeconds = num(g.windowSeconds);
      const plan = str(g.plan, 40);
      if (resetAt !== undefined) chatgpt.resetAt = resetAt;
      if (windowSeconds !== undefined) chatgpt.windowSeconds = windowSeconds;
      if (plan) chatgpt.plan = plan;
      out.chatgpt = chatgpt;
    }
  }
  return out.claude || out.chatgpt ? out : null;
}

// ── Formatting ──

/** "Dec 3, 10:59pm (America/Denver)" → "Dec 3, 10:59pm". */
export function stripTzSuffix(text: string): string {
  return text.replace(/\s*\([^)]*\)\s*$/, '').trim();
}

/**
 * A stable key for a Claude reset text, rounded to the nearest hour so the
 * "2:59am" / "3am" jitter Claude Code shows does not look like a new window.
 */
export function claudeResetKey(text: string | undefined): string {
  if (!text) return '';
  const t = stripTzSuffix(text).toLowerCase();
  const m = t.match(/(?:([a-z]{3})\s+(\d{1,2}),?\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/);
  if (!m) return t;
  const hour = (Number(m[3]) % 12) + (m[5] === 'pm' ? 12 : 0);
  const minutes = hour * 60 + (m[4] ? Number(m[4]) : 0);
  const rounded = Math.round(minutes / 60);
  const day = m[1] ? `${m[1]} ${m[2]}` : '';
  return `${day}${rounded >= 24 ? '+1' : ''}@${rounded % 24}`;
}

/** Short window label for the topic: 2592000 s → "mo". */
export function windowShort(seconds: number | undefined): string {
  if (!seconds) return '';
  const days = seconds / 86400;
  if (days >= 27 && days <= 32) return 'mo';
  if (Math.abs(days - 7) < 0.5) return 'wk';
  if (days >= 1) return `${Math.round(days)}d`;
  return `${Math.round(seconds / 3600)}h`;
}

function windowLong(seconds: number | undefined): string {
  const short = windowShort(seconds);
  if (short === 'mo') return 'monthly';
  if (short === 'wk') return 'weekly';
  return short ? `${short}` : '';
}

/** Epoch seconds → "Sat Jan 2, 3:15 PM" in the install timezone. */
export function formatResetAt(epochSeconds: number, timezone: string = TIMEZONE): string {
  return new Date(epochSeconds * 1000).toLocaleString('en-US', {
    timeZone: resolveTimezone(timezone),
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

const pct = (n: number): string => `${Math.round(n)}%`;

/**
 * Cursor availability for the topic, from the provider-fallback block registry.
 * Cursor has no usage API for individual plans (checked 2026-12-17: `/v1/me`
 * returns only the key name, user id and email), so the topic shows whether it
 * is usable rather than a percentage. ISO times; absent = not blocked.
 */
export interface CursorStatus {
  premiumUntil?: string;
  composerUntil?: string;
}

/** "9pm" / "9:30pm" today, "Dec 18 9pm" otherwise, in the install timezone. */
export function shortTime(iso: string, now: Date, timezone: string = TIMEZONE): string {
  const tz = resolveTimezone(timezone);
  const d = new Date(iso);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  const time = `${parts.hour}${parts.minute === '00' ? '' : `:${parts.minute}`}${String(parts.dayPeriod).toLowerCase()}`;
  const day = (x: Date) => x.toLocaleDateString('en-US', { timeZone: tz, month: 'short', day: 'numeric' });
  return day(d) === day(now) ? time : `${day(d)} ${time}`;
}

/** "Cursor ok" · "Cursor premium out until 9pm" · "Cursor out until 9pm". */
export function formatCursor(status: CursorStatus, now: Date, timezone: string = TIMEZONE): string {
  if (!status.premiumUntil) return 'Cursor ok';
  if (!status.composerUntil) return `Cursor premium out until ${shortTime(status.premiumUntil, now, timezone)}`;
  const first =
    Date.parse(status.composerUntil) < Date.parse(status.premiumUntil) ? status.composerUntil : status.premiumUntil;
  return `Cursor out until ${shortTime(first, now, timezone)}`;
}

/** Cursor's blocks right now, from data/provider-fallback.json. */
export function cursorStatusFromFallback(now: Date): CursorStatus {
  const state = loadFallbackState();
  const out: CursorStatus = {};
  if (isBlocked(state, 'cursor:premium', now)) out.premiumUntil = state.blocks['cursor:premium']!.until;
  if (isBlocked(state, 'cursor:composer', now)) out.composerUntil = state.blocks['cursor:composer']!.until;
  return out;
}

/**
 * `Claude 5h 11% · wk 14% · ChatGPT 22%/mo · Cursor ok · on Claude` (missing parts omitted).
 * The Cursor part appears only when `cursor` is given.
 */
export function formatTopic(
  state: Pick<UsageState, 'claude' | 'chatgpt' | 'provider'>,
  cursor?: { status: CursorStatus; now: Date; timezone?: string },
): string {
  const parts: string[] = [];
  const c = state.claude;
  if (c && (c.session || c.week)) {
    const bits: string[] = [];
    if (c.session) bits.push(`5h ${pct(c.session.percent)}`);
    if (c.week) bits.push(`wk ${pct(c.week.percent)}`);
    parts.push(`Claude ${bits.join(' · ')}`);
  }
  const g = state.chatgpt;
  if (g) {
    const w = windowShort(g.windowSeconds);
    parts.push(`ChatGPT ${pct(g.percent)}${w ? `/${w}` : ''}`);
  }
  if (cursor) parts.push(formatCursor(cursor.status, cursor.now, cursor.timezone));
  if (state.provider) parts.push(`on ${capitalize(state.provider)}`);
  return parts.join(' · ');
}

// ── Alerts ──

interface AlertCandidate {
  window: string;
  percent: number;
  resetKey: string;
  message: string;
}

function alertCandidates(update: UsageUpdate, timezone: string): AlertCandidate[] {
  const out: AlertCandidate[] = [];
  const claudeWindows: Array<[keyof ClaudeUsage, string]> = [
    ['session', 'Claude 5-hour'],
    ['week', 'Claude weekly'],
    ['fable', 'Claude Fable weekly'],
  ];
  for (const [key, label] of claudeWindows) {
    const w = update.claude?.[key];
    if (!w) continue;
    const resets = w.resetsText ? ` — resets ${stripTzSuffix(w.resetsText)}` : '';
    out.push({
      window: `claude.${key}`,
      percent: w.percent,
      resetKey: claudeResetKey(w.resetsText),
      message: `⚠️ ${label} usage at ${pct(w.percent)}${resets}`,
    });
  }
  const g = update.chatgpt;
  if (g) {
    const long = windowLong(g.windowSeconds);
    const resets = g.resetAt ? ` — resets ${formatResetAt(g.resetAt, timezone)}` : '';
    out.push({
      window: 'chatgpt',
      percent: g.percent,
      // Rounded to the minute: the epoch is fixed per window, but tolerate drift.
      resetKey: g.resetAt ? String(Math.round(g.resetAt / 60)) : '',
      message: `⚠️ ChatGPT (Codex)${long ? ` ${long}` : ''} usage at ${pct(g.percent)}${resets}`,
    });
  }
  return out;
}

/**
 * Decide which alerts fire for this update and record them in `alerts`
 * (mutated). A window fires once per reset key: it re-arms when the reset
 * moves on (a new window).
 */
export function evaluateAlerts(
  alerts: Record<string, AlertRecord>,
  update: UsageUpdate,
  now: Date,
  timezone: string = TIMEZONE,
  threshold = ALERT_THRESHOLD,
): string[] {
  const messages: string[] = [];
  for (const c of alertCandidates(update, timezone)) {
    if (c.percent < threshold) continue;
    if (alerts[c.window]?.reset === c.resetKey) continue;
    alerts[c.window] = { reset: c.resetKey, percent: c.percent, at: now.toISOString() };
    messages.push(c.message);
  }
  return messages;
}

// ── Topic rate limiting ──

export type TopicDecision = { kind: 'skip' } | { kind: 'patch' } | { kind: 'wait'; ms: number };

export function topicDecision(prev: TopicRecord | undefined, text: string, now: number): TopicDecision {
  if (prev?.text === text) return { kind: 'skip' };
  if (!prev) return { kind: 'patch' };
  const elapsed = now - Date.parse(prev.at);
  if (Number.isFinite(elapsed) && elapsed < TOPIC_MIN_INTERVAL_MS) {
    return { kind: 'wait', ms: TOPIC_MIN_INTERVAL_MS - elapsed };
  }
  return { kind: 'patch' };
}

// ── Discord ──

export function discordTokenEnvKey(instance: string): string | null {
  if (instance === 'discord') return 'DISCORD_BOT_TOKEN';
  if (instance.startsWith('discord-')) {
    return `DISCORD_BOT_TOKEN_${instance.slice('discord-'.length).toUpperCase().replace(/-/g, '_')}`;
  }
  return null;
}

function discordToken(instance: string): string | undefined {
  const key = discordTokenEnvKey(instance);
  return key ? readEnvFile([key])[key] : undefined;
}

/** `discord:<guild>:<channel>` (not DMs) → channel id. */
export function discordChannelId(platformId: string): string | null {
  const m = platformId.match(/^discord:([^:]+):(\d+)$/);
  if (!m || m[1] === '@me') return null;
  return m[2];
}

// ── Service ──

export interface ProviderUsageDeps {
  statePath: string;
  now: () => Date;
  timezone: string;
  fetch: typeof fetch;
  allowedFolder: (agentGroupId: string) => Promise<boolean>;
  providerOf: (agentGroupId: string) => Promise<string>;
  sendOwnerDm: (text: string) => Promise<void>;
  /** Cursor's current blocks for the topic; omitted = no Cursor part. */
  cursorStatus?: () => CursorStatus;
  /** Discord channel id → instances that have a messaging group for it. */
  discordChannels: () => Promise<Map<string, string[]>>;
  topicChannelNames: () => Set<string>;
  tokenFor: (instance: string) => string | undefined;
  /** Schedule a deferred topic retry; returns nothing. Tests stub this. */
  schedule: (ms: number, fn: () => void) => void;
  /** When set, each save also writes `<groupsDir>/<folder>/.usage.json` for every agent group. */
  groupsDir?: string;
}

/** File name of the agent-readable usage copy (`/workspace/agent/.usage.json` in the container). */
export const AGENT_USAGE_FILE = '.usage.json';

/**
 * Fork: give every agent the current subscription usage (Claude 5-hour, week and Fable-week windows
 * with reset times, ChatGPT, active provider) so it can plan big runs, e.g. the `hld` skill's Fable
 * routing. Only numbers and reset times; no alert or topic bookkeeping. Best-effort: a failed write
 * never breaks the usage pipeline.
 */
export function writeAgentUsage(groupsDir: string, state: UsageState): void {
  const body =
    JSON.stringify(
      { claude: state.claude ?? null, chatgpt: state.chatgpt ?? null, provider: state.provider ?? null },
      null,
      2,
    ) + '\n';
  let folders: string[];
  try {
    folders = fs
      .readdirSync(groupsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return;
  }
  for (const folder of folders) {
    const target = path.join(groupsDir, folder, AGENT_USAGE_FILE);
    try {
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, target);
    } catch (err) {
      log.warn('provider-usage: agent usage copy failed', {
        folder,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export class ProviderUsageService {
  private queue: Promise<void> = Promise.resolve();
  private channelNames = new Map<string, { name: string; at: number }>();
  private workingInstance = new Map<string, string>();
  private retryPending = new Set<string>();

  constructor(private deps: ProviderUsageDeps) {}

  loadState(): UsageState {
    try {
      const raw = JSON.parse(fs.readFileSync(this.deps.statePath, 'utf8')) as Partial<UsageState>;
      return { ...raw, alerts: raw.alerts ?? {}, topics: raw.topics ?? {} };
    } catch {
      return { alerts: {}, topics: {} };
    }
  }

  saveState(state: UsageState): void {
    const dir = path.dirname(this.deps.statePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.deps.statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
    fs.renameSync(tmp, this.deps.statePath);
    if (this.deps.groupsDir) writeAgentUsage(this.deps.groupsDir, state);
  }

  /** Serialized entry point for a `usage_update` from `agentGroupId`. */
  handle(content: Record<string, unknown>, agentGroupId: string): Promise<void> {
    const run = this.queue.then(() => this.process(content, agentGroupId));
    this.queue = run.catch(() => {});
    return run.catch((err) => {
      log.warn('provider-usage: update failed', { err: err instanceof Error ? err.message : String(err) });
    });
  }

  private async process(content: Record<string, unknown>, agentGroupId: string): Promise<void> {
    if (!(await this.deps.allowedFolder(agentGroupId))) {
      log.warn('provider-usage: usage_update from a group not in USAGE_MONITOR_GROUPS, ignored', { agentGroupId });
      return;
    }
    const update = sanitizeUsageUpdate(content);
    if (!update) return;

    const state = this.loadState();
    if (update.claude) state.claude = { ...state.claude, ...update.claude, observedAt: update.observedAt };
    if (update.chatgpt) state.chatgpt = { ...update.chatgpt, observedAt: update.observedAt };
    try {
      state.provider = await this.deps.providerOf(agentGroupId);
    } catch {
      /* keep the last known provider */
    }

    const messages = evaluateAlerts(state.alerts, update, this.deps.now(), this.deps.timezone);
    this.saveState(state);

    for (const text of messages) {
      try {
        await this.deps.sendOwnerDm(text);
        log.info('provider-usage: alert sent', { text });
      } catch (err) {
        log.warn('provider-usage: alert delivery failed', { err: err instanceof Error ? err.message : String(err) });
      }
    }

    await this.updateTopics();
  }

  /**
   * Provider fallback switched a session of `agentGroupId` to `provider`:
   * refresh the topic's "on <provider>" (serialized with usage updates).
   * Only for groups that run the usage monitor.
   */
  setProvider(agentGroupId: string, provider: string): Promise<void> {
    const run = this.queue.then(async () => {
      if (!(await this.deps.allowedFolder(agentGroupId))) return;
      const state = this.loadState();
      if (state.provider === provider) return;
      state.provider = provider;
      this.saveState(state);
      await this.updateTopics();
    });
    this.queue = run.catch(() => {});
    return run.catch((err) => {
      log.warn('provider-usage: provider update failed', { err: err instanceof Error ? err.message : String(err) });
    });
  }

  /** Queue a topic refresh (e.g. after a provider block changes). Unchanged text is a no-op. */
  refreshTopics(): Promise<void> {
    const run = this.queue.then(() => this.updateTopics());
    this.queue = run.catch(() => {});
    return run.catch((err) => {
      log.warn('provider-usage: topic refresh failed', { err: err instanceof Error ? err.message : String(err) });
    });
  }

  /** Bring every configured channel's topic up to date (rate-limited). */
  async updateTopics(): Promise<void> {
    const wanted = this.deps.topicChannelNames();
    if (wanted.size === 0) return;
    const state = this.loadState();
    const cursor = this.deps.cursorStatus
      ? { status: this.deps.cursorStatus(), now: this.deps.now(), timezone: this.deps.timezone }
      : undefined;
    // Cursor alone (no Claude/ChatGPT numbers yet) is not worth a topic.
    if (!formatTopic(state)) return;
    const text = formatTopic(state, cursor);

    let channels: Map<string, string[]>;
    try {
      channels = await this.deps.discordChannels();
    } catch (err) {
      log.warn('provider-usage: listing Discord channels failed', {
        err: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let dirty = false;
    for (const [channelId, instances] of channels) {
      const name = await this.channelName(channelId, instances);
      if (!name || !wanted.has(name.toLowerCase())) continue;

      const decision = topicDecision(state.topics[channelId], text, this.deps.now().getTime());
      if (decision.kind === 'skip') continue;
      if (decision.kind === 'wait') {
        this.scheduleRetry(channelId, decision.ms);
        continue;
      }
      const result = await this.patchTopic(channelId, instances, text);
      if (result.ok) {
        state.topics[channelId] = { text, at: this.deps.now().toISOString(), instance: result.instance };
        dirty = true;
      } else if (result.retryMs !== undefined) {
        this.scheduleRetry(channelId, result.retryMs);
      }
    }
    if (dirty) {
      // Re-read so a concurrent snapshot write is not clobbered (calls are serialized, but be safe).
      const fresh = this.loadState();
      fresh.topics = { ...fresh.topics, ...state.topics };
      this.saveState(fresh);
    }
  }

  private scheduleRetry(channelId: string, ms: number): void {
    if (this.retryPending.has(channelId)) return;
    this.retryPending.add(channelId);
    this.deps.schedule(ms + 1000, () => {
      this.retryPending.delete(channelId);
      const run = this.queue.then(() => this.updateTopics());
      this.queue = run.catch(() => {});
      void run.catch((err) =>
        log.warn('provider-usage: topic retry failed', { err: err instanceof Error ? err.message : String(err) }),
      );
    });
  }

  private orderedInstances(channelId: string, instances: string[]): string[] {
    const preferred = this.workingInstance.get(channelId);
    return preferred && instances.includes(preferred)
      ? [preferred, ...instances.filter((i) => i !== preferred)]
      : instances;
  }

  private async discordRequest(
    method: 'GET' | 'PATCH',
    channelId: string,
    token: string,
    body?: unknown,
  ): Promise<Response> {
    return this.deps.fetch(`${DISCORD_API}/channels/${channelId}`, {
      method,
      headers: {
        Authorization: `Bot ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  }

  private async channelName(channelId: string, instances: string[]): Promise<string | null> {
    const cached = this.channelNames.get(channelId);
    const now = this.deps.now().getTime();
    if (cached && now - cached.at < CHANNEL_NAME_TTL_MS) return cached.name;
    for (const instance of this.orderedInstances(channelId, instances)) {
      const token = this.deps.tokenFor(instance);
      if (!token) continue;
      try {
        const res = await this.discordRequest('GET', channelId, token);
        if (!res.ok) continue;
        const data = (await res.json()) as { name?: unknown };
        if (typeof data.name !== 'string') continue;
        this.channelNames.set(channelId, { name: data.name, at: now });
        return data.name;
      } catch (err) {
        log.warn('provider-usage: Discord channel lookup failed', {
          channelId,
          instance,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return cached?.name ?? null;
  }

  private async patchTopic(
    channelId: string,
    instances: string[],
    text: string,
  ): Promise<{ ok: true; instance: string } | { ok: false; retryMs?: number }> {
    for (const instance of this.orderedInstances(channelId, instances)) {
      const token = this.deps.tokenFor(instance);
      if (!token) continue;
      try {
        const res = await this.discordRequest('PATCH', channelId, token, { topic: text });
        if (res.ok) {
          this.workingInstance.set(channelId, instance);
          log.info('provider-usage: channel topic updated', { channelId, instance, topic: text });
          return { ok: true, instance };
        }
        if (res.status === 401 || res.status === 403 || res.status === 404) continue;
        if (res.status === 429) {
          let retryMs = TOPIC_MIN_INTERVAL_MS;
          try {
            const body = (await res.json()) as { retry_after?: unknown };
            if (typeof body.retry_after === 'number') retryMs = Math.ceil(body.retry_after * 1000);
          } catch {
            /* default */
          }
          log.warn('provider-usage: Discord rate-limited the topic edit', { channelId, retryMs });
          return { ok: false, retryMs };
        }
        log.warn('provider-usage: Discord topic edit failed', { channelId, instance, status: res.status });
        return { ok: false };
      } catch (err) {
        log.warn('provider-usage: Discord topic edit failed', {
          channelId,
          instance,
          err: err instanceof Error ? err.message : String(err),
        });
        return { ok: false };
      }
    }
    log.warn('provider-usage: no bot could edit the channel topic', { channelId, instances });
    return { ok: false };
  }
}

// ── Production wiring ──

export async function sendOwnerDm(text: string): Promise<void> {
  const adapter = getDeliveryAdapter();
  if (!adapter) throw new Error('no delivery adapter');
  for (const owner of await getOwners()) {
    const mg = await ensureUserDm(owner.user_id);
    if (!mg) continue;
    await adapter.deliver(
      mg.channel_type,
      mg.platform_id,
      null,
      'chat-sdk',
      JSON.stringify({ text }),
      undefined,
      mg.instance,
    );
    return;
  }
  throw new Error('no reachable owner DM');
}

async function discordChannels(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (const mg of await getMessagingGroupsByChannel('discord')) {
    const id = discordChannelId(mg.platform_id);
    if (!id) continue;
    const instance = mg.instance ?? mg.channel_type;
    const list = out.get(id) ?? [];
    if (!list.includes(instance)) list.push(instance);
    out.set(id, list);
  }
  return out;
}

export const providerUsage = new ProviderUsageService({
  statePath: path.join(DATA_DIR, 'provider-usage.json'),
  groupsDir: GROUPS_DIR,
  now: () => new Date(),
  timezone: TIMEZONE,
  fetch: (...args) => fetch(...args),
  allowedFolder: async (agentGroupId) => {
    const group = await getAgentGroup(agentGroupId);
    return !!group && usageMonitorGroups().has(group.folder);
  },
  // Provider fallback: the provider the group's latest session actually runs on.
  providerOf: async (agentGroupId) =>
    effectiveProviderForGroup(agentGroupId) ??
    ((await getContainerConfig(agentGroupId))?.provider || DEFAULT_AGENT_PROVIDER),
  sendOwnerDm,
  // Cursor has no usage API; show whether the fallback registry has it blocked.
  cursorStatus: () => cursorStatusFromFallback(new Date()),
  discordChannels,
  topicChannelNames: usageTopicChannels,
  tokenFor: discordToken,
  schedule: (ms, fn) => {
    setTimeout(fn, ms).unref();
  },
});

registerDeliveryAction(
  'usage_update',
  async (content, session: Session) => {
    await providerUsage.handle(content, session.agent_group_id);
  },
  unguarded('telemetry — read-only usage numbers; accepted only from USAGE_MONITOR_GROUPS'),
);
