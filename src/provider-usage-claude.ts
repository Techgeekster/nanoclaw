/**
 * Fork: Claude subscription usage, collected on the HOST.
 *
 * Inside agent containers Claude Code authenticates through the credential
 * gateway with a stand-in token, so its `/usage` cannot see the subscription
 * and prints a cost summary instead (checked 2026-12-03). The host instead runs
 * the operator's own `claude -p /usage` — same claude.ai account as NanoClaw's
 * gateway login, so the numbers are the shared pool (Tia confirmed the combined
 * total is what they want). Zero tokens, zero turns, no transcript kept.
 *
 * Every 5 minutes, only while USAGE_MONITOR_GROUPS is set. The result feeds the
 * same alerts and channel topics as the container's ChatGPT numbers. Failures
 * log a warning and never throw.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { getAgentGroupByFolder } from './db/agent-groups.js';
import { log } from './log.js';
import { usageMonitorGroups } from './provider-usage-config.js';
import { providerUsage } from './provider-usage.js';

export interface ClaudeWindow {
  percent: number;
  resetsText?: string;
}

export interface ClaudeUsage {
  session?: ClaudeWindow;
  week?: ClaudeWindow;
  fable?: ClaudeWindow;
}

const INTERVAL_MS = 5 * 60 * 1000;
const FIRST_RUN_MS = 30 * 1000;
const TIMEOUT_MS = 60 * 1000;

function parseLine(text: string, label: RegExp): ClaudeWindow | undefined {
  // Extra "· …" parts between "used" and "resets" ("· 1h 42m of 5h", "· day 7 of 7",
  // added in Claude Code 2.1.34x) are skipped.
  const re = new RegExp(`^\\s*${label.source}:\\s*(\\d+(?:\\.\\d+)?)%\\s*used\\b(.*)$`, 'mi');
  const m = text.match(re);
  if (!m) return undefined;
  const percent = Number(m[1]);
  if (!Number.isFinite(percent)) return undefined;
  const resets = m[2].match(/·\s*resets\s+(.+?)\s*$/);
  return resets ? { percent, resetsText: resets[1].trim() } : { percent };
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

/** The operator's `claude` binary: CLAUDE_BIN, else ~/.local/bin/claude, else PATH. */
export function claudeBinary(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  const local = path.join(os.homedir(), '.local', 'bin', 'claude');
  return fs.existsSync(local) ? local : 'claude';
}

export type RunUsage = () => Promise<string>;

/** Run `claude -p /usage` in a scratch dir and return its result text. */
export const runClaudeUsage: RunUsage = () =>
  new Promise((resolve, reject) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-usage-'));
    execFile(
      claudeBinary(),
      ['-p', '/usage', '--output-format', 'json', '--no-session-persistence'],
      { cwd, timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        fs.rmSync(cwd, { recursive: true, force: true });
        if (err) return reject(err);
        try {
          const out = JSON.parse(stdout) as { result?: unknown };
          resolve(typeof out.result === 'string' ? out.result : '');
        } catch {
          reject(new Error('claude /usage did not return JSON'));
        }
      },
    );
  });

export interface PollDeps {
  run: RunUsage;
  groups: () => Set<string>;
  groupIdFor: (folder: string) => Promise<string | undefined>;
  handle: (content: Record<string, unknown>, agentGroupId: string) => Promise<void>;
  now: () => Date;
}

const defaultDeps: PollDeps = {
  run: runClaudeUsage,
  groups: usageMonitorGroups,
  groupIdFor: async (folder) => (await getAgentGroupByFolder(folder))?.id,
  handle: (content, id) => providerUsage.handle(content, id),
  now: () => new Date(),
};

let lastFingerprint: string | undefined;

/** One collection. Returns what happened, for tests and logs. */
export async function pollClaudeUsage(deps: PollDeps = defaultDeps): Promise<'off' | 'failed' | 'unchanged' | 'sent'> {
  const folders = [...deps.groups()];
  if (folders.length === 0) return 'off';
  let text: string;
  try {
    text = await deps.run();
  } catch (err) {
    log.warn('provider-usage: claude /usage failed', { err: err instanceof Error ? err.message : String(err) });
    return 'failed';
  }
  const claude = parseClaudeUsage(text);
  if (!claude) {
    log.warn('provider-usage: claude /usage text did not match the expected format', {
      excerpt: text.slice(0, 200).replace(/\s+/g, ' '),
    });
    return 'failed';
  }
  const fingerprint = JSON.stringify(claude);
  if (fingerprint === lastFingerprint) return 'unchanged';
  // Any monitored group works as the reporter: the numbers are account-wide.
  const groupId = await deps.groupIdFor(folders[0]);
  if (!groupId) return 'failed';
  await deps.handle({ observedAt: deps.now().toISOString(), claude }, groupId);
  lastFingerprint = fingerprint;
  return 'sent';
}

/** Test hook. */
export function resetClaudeUsagePoller(): void {
  lastFingerprint = undefined;
}

let timer: NodeJS.Timeout | null = null;
let first: NodeJS.Timeout | null = null;

export function startClaudeUsagePoller(): void {
  if (timer || first) return;
  // Also refresh topics every tick so Cursor block changes show up (unchanged text is skipped).
  const tick = () =>
    void pollClaudeUsage()
      .then(() => providerUsage.refreshTopics())
      .catch(() => {});
  first = setTimeout(tick, FIRST_RUN_MS);
  first.unref();
  timer = setInterval(tick, INTERVAL_MS);
  timer.unref();
}

export function stopClaudeUsagePoller(): void {
  if (first) clearTimeout(first);
  if (timer) clearInterval(timer);
  first = null;
  timer = null;
}
