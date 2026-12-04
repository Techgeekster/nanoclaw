/**
 * Provider usage monitor (fork module).
 *
 * Runs only when the host sets NANOCLAW_USAGE_MONITOR=1 (agent groups listed
 * in USAGE_MONITOR_GROUPS). Every 5 minutes — first run ~30 s after start —
 * it collects:
 *   - Claude subscription usage, by sending `/usage` to Claude Code in a
 *     separate, throwaway SDK query (never the agent's conversation; no
 *     settings, no persisted transcript, temp cwd). `/usage` is a local
 *     command: no model turn, no tokens.
 *   - ChatGPT (Codex) usage from chatgpt.com/backend-api/wham/usage through
 *     the credential gateway (HTTPS_PROXY + CA env; the gateway adds auth).
 *     Only `plan_type` and `rate_limit` are read from that response.
 * and reports them to the host as a `usage_update` system action, only when
 * the numbers changed since the last report.
 *
 * Several containers of one agent group may run at once; a small state file
 * in the group folder (shared by every session of the group) throttles them
 * to one collection per interval and carries the last-sent fingerprints.
 *
 * Telemetry only: every failure is logged once and swallowed. Nothing here
 * can affect the poll loop.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { writeMessageOut } from './db/messages-out.js';

function log(msg: string): void {
  console.error(`[usage-monitor] ${msg}`);
}

export const INTERVAL_MS = 5 * 60 * 1000;
const FIRST_RUN_MS = 30 * 1000;
/** Slack so this container's own interval jitter never skips its turn. */
const THROTTLE_SLACK_MS = 30 * 1000;
const CLAUDE_TIMEOUT_MS = 60 * 1000;
const CHATGPT_TIMEOUT_MS = 20 * 1000;
const WHAM_URL = 'https://chatgpt.com/backend-api/wham/usage';
const SHARED_STATE_PATH = '/workspace/agent/.usage-monitor-state.json';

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
  resetAt?: number;
  windowSeconds?: number;
  plan?: string;
}

export interface MonitorState {
  lastRunAt?: number;
  fingerprints?: { claude?: string; chatgpt?: string };
}

// ── Parsers ──

function parseLine(text: string, label: RegExp): ClaudeWindow | undefined {
  const re = new RegExp(`^\\s*${label.source}:\\s*(\\d+(?:\\.\\d+)?)%\\s*used(?:\\s*·\\s*resets\\s+(.+?))?\\s*$`, 'mi');
  const m = text.match(re);
  if (!m) return undefined;
  const percent = Number(m[1]);
  if (!Number.isFinite(percent)) return undefined;
  return m[2] ? { percent, resetsText: m[2].trim() } : { percent };
}

/**
 * Parse Claude Code's `/usage` text:
 *   Current session: 11% used · resets Dec 3, 10:59pm (America/Denver)
 *   Current week (all models): 14% used · resets Dec 8, 2:59am (America/Denver)
 *   Current week (Fable): 0% used · resets Dec 8, 3am (America/Denver)
 * Returns null when neither the session nor the all-models week line is found.
 */
export function parseClaudeUsage(text: string): ClaudeUsage | null {
  const session = parseLine(text, /Current session/);
  const week = parseLine(text, /Current week \(all models\)/);
  const fable = parseLine(text, /Current week \(Fable\)/);
  if (!session && !week) return null;
  const out: ClaudeUsage = {};
  if (session) out.session = session;
  if (week) out.week = week;
  if (fable) out.fable = fable;
  return out;
}

/** Parse the wham/usage JSON. Reads only `plan_type` and `rate_limit.primary_window`. */
export function parseWhamUsage(json: unknown): ChatgptUsage | null {
  if (!json || typeof json !== 'object') return null;
  const o = json as Record<string, unknown>;
  const rl = o.rate_limit as Record<string, unknown> | null | undefined;
  const w = rl?.primary_window as Record<string, unknown> | null | undefined;
  if (!w || typeof w !== 'object') return null;
  const percent = w.used_percent;
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  const out: ChatgptUsage = { percent };
  if (typeof w.reset_at === 'number') out.resetAt = w.reset_at;
  if (typeof w.limit_window_seconds === 'number') out.windowSeconds = w.limit_window_seconds;
  if (typeof o.plan_type === 'string') out.plan = o.plan_type.slice(0, 40);
  return out;
}

// ── Change detection ──

/** Stable fingerprint of a source's numbers (key order fixed). */
export function fingerprint(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v as object)
            .sort()
            .map((k) => [k, (v as Record<string, unknown>)[k]]),
        )
      : v,
  );
}

/** Which collected sources differ from the last-sent fingerprints. */
export function changedSources(
  collected: { claude?: ClaudeUsage | null; chatgpt?: ChatgptUsage | null },
  last: MonitorState['fingerprints'] = {},
): { claude?: string; chatgpt?: string } {
  const changed: { claude?: string; chatgpt?: string } = {};
  if (collected.claude) {
    const f = fingerprint(collected.claude);
    if (f !== last.claude) changed.claude = f;
  }
  if (collected.chatgpt) {
    const f = fingerprint(collected.chatgpt);
    if (f !== last.chatgpt) changed.chatgpt = f;
  }
  return changed;
}

// ── State (shared across the group's containers when possible) ──

export class StateStore {
  private memory: MonitorState = {};
  private warned = false;

  constructor(private filePath: string | null) {}

  read(): MonitorState {
    if (!this.filePath) return this.memory;
    try {
      return JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as MonitorState;
    } catch {
      return this.memory;
    }
  }

  write(state: MonitorState): void {
    this.memory = state;
    if (!this.filePath) return;
    try {
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      if (!this.warned) {
        this.warned = true;
        log(`state file not writable, throttling per container: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.filePath = null;
    }
  }
}

// ── One check ──

export interface CheckDeps {
  now: () => number;
  store: StateStore;
  collectClaude: () => Promise<ClaudeUsage | null>;
  collectChatgpt: () => Promise<ChatgptUsage | null>;
  send: (payload: Record<string, unknown>) => Promise<void>;
  intervalMs?: number;
}

/** Returns what happened, for tests. Never throws. */
export async function runUsageCheck(deps: CheckDeps): Promise<'throttled' | 'unchanged' | 'sent' | 'empty'> {
  const interval = deps.intervalMs ?? INTERVAL_MS;
  const now = deps.now();
  const state = deps.store.read();
  if (state.lastRunAt && now - state.lastRunAt < interval - THROTTLE_SLACK_MS) return 'throttled';
  // Claim the slot before the slow collection so siblings skip it.
  deps.store.write({ ...state, lastRunAt: now });

  const safe = async <T>(name: string, fn: () => Promise<T | null>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      log(`${name} collection failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };
  const [claude, chatgpt] = await Promise.all([
    safe('claude', deps.collectClaude),
    safe('chatgpt', deps.collectChatgpt),
  ]);
  if (!claude && !chatgpt) return 'empty';

  const latest = deps.store.read();
  const changed = changedSources({ claude, chatgpt }, latest.fingerprints);
  if (!changed.claude && !changed.chatgpt) return 'unchanged';

  const payload: Record<string, unknown> = { action: 'usage_update', observedAt: new Date(now).toISOString() };
  if (claude) payload.claude = claude;
  if (chatgpt) payload.chatgpt = chatgpt;
  try {
    await deps.send(payload);
  } catch (err) {
    log(`send failed: ${err instanceof Error ? err.message : String(err)}`);
    return 'empty';
  }
  deps.store.write({
    ...latest,
    lastRunAt: Math.max(latest.lastRunAt ?? 0, now),
    fingerprints: {
      claude: claude ? fingerprint(claude) : latest.fingerprints?.claude,
      chatgpt: chatgpt ? fingerprint(chatgpt) : latest.fingerprints?.chatgpt,
    },
  });
  return 'sent';
}

// ── Collectors (real) ──

async function collectClaude(): Promise<ClaudeUsage | null> {
  const { query: sdkQuery } = await import('@anthropic-ai/claude-agent-sdk');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'));
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), CLAUDE_TIMEOUT_MS);
  try {
    const q = sdkQuery({
      prompt: '/usage',
      options: {
        cwd,
        pathToClaudeCodeExecutable: '/pnpm/claude',
        env: { ...process.env },
        settingSources: [],
        persistSession: false,
        maxTurns: 1,
        abortController,
      },
    });
    let text: string | null = null;
    for await (const message of q) {
      if (message.type === 'result') {
        if (message.subtype === 'success' && typeof message.result === 'string') text = message.result;
        break;
      }
    }
    if (!text) {
      log('claude /usage returned no result text');
      return null;
    }
    const parsed = parseClaudeUsage(text);
    if (!parsed) {
      // Show the shape so the parser can be fixed; emails are scrubbed.
      const excerpt = text.slice(0, 400).replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>').replace(/\s+/g, ' ');
      log(`claude /usage text did not match the expected format: ${JSON.stringify(excerpt)}`);
    }
    return parsed;
  } finally {
    clearTimeout(timer);
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

let chatgptWarned = false;

async function collectChatgpt(): Promise<ChatgptUsage | null> {
  const res = await fetch(WHAM_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(CHATGPT_TIMEOUT_MS),
  });
  if (res.status !== 200) {
    if (!chatgptWarned) {
      chatgptWarned = true;
      log(`chatgpt usage unavailable (HTTP ${res.status}); skipping`);
    }
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const parsed = parseWhamUsage(await res.json());
  if (!parsed) log('chatgpt usage response did not match the expected format');
  return parsed;
}

function sharedStatePath(): string | null {
  try {
    fs.accessSync(path.dirname(SHARED_STATE_PATH), fs.constants.W_OK);
    return SHARED_STATE_PATH;
  } catch {
    return null;
  }
}

// ── Entry ──

let started = false;

export function startUsageMonitor(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NANOCLAW_USAGE_MONITOR !== '1' || started) return;
  started = true;
  const store = new StateStore(sharedStatePath());
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    runUsageCheck({
      now: Date.now,
      store,
      // Claude usage is collected on the host: in here /usage can't see the
      // subscription (gateway stand-in token) and prints a cost summary.
      collectClaude: async () => null,
      collectChatgpt,
      send: (payload) =>
        writeMessageOut({
          id: `usage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          kind: 'system',
          content: JSON.stringify(payload),
        }).then(() => undefined),
    })
      .then((result) => {
        if (result === 'sent') log('usage update sent');
      })
      .catch((err) => log(`check failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        running = false;
      });
  };
  setTimeout(() => {
    tick();
    setInterval(tick, INTERVAL_MS).unref?.();
  }, FIRST_RUN_MS).unref?.();
  log('started');
}
