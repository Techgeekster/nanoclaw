/**
 * Fork (Claude connectors, 2026-12-19): claude.ai connectors (Claude Docs) for
 * chosen agent groups.
 *
 * Claude Code loads claude.ai connectors only from a login FILE
 * (`~/.claude/.credentials.json` with connector scopes), never from the
 * `CLAUDE_CODE_OAUTH_TOKEN` env token the gateway hands every container. So
 * for a group in CLAUDE_CONNECTOR_GROUPS:
 *   - a placeholder login file goes into the group's `.claude-shared` dir
 *     (mounted at /home/node/.claude); it holds no secret;
 *   - the env token is dropped, so Claude Code reads the file.
 * The gateway (OneCLI) still swaps every placeholder for a real credential:
 * the long-lived model token on api.anthropic.com, and the agents' own
 * claude.ai login (scripts/agents-claude-login.sh, refreshed hourly) on the
 * connector addresses (mcp-proxy.anthropic.com, /v1/mcp_servers*, /api/*,
 * /v1/pages/*). A lapsed agents' login only switches connectors off.
 */
import fs from 'fs';
import path from 'path';

import { readEnvFile } from './env.js';

export const CONNECTOR_STUB = {
  claudeAiOauth: {
    accessToken: 'placeholder',
    refreshToken: null,
    // Far future: Claude Code must never try to refresh the placeholder itself.
    expiresAt: 4102444800000,
    scopes: ['user:inference', 'user:mcp_servers', 'user:profile', 'user:sessions:claude_code'],
    subscriptionType: 'max',
  },
};

export function claudeConnectorGroups(): Set<string> {
  const raw =
    process.env.CLAUDE_CONNECTOR_GROUPS ?? readEnvFile(['CLAUDE_CONNECTOR_GROUPS']).CLAUDE_CONNECTOR_GROUPS ?? '';
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/**
 * Write (or remove) the placeholder login file for a group, before spawn.
 * Returns whether the group uses connectors.
 */
export function syncConnectorLoginFile(claudeDir: string, folder: string, groups = claudeConnectorGroups()): boolean {
  const file = path.join(claudeDir, '.credentials.json');
  if (!groups.has(folder)) {
    // Only ever remove our own placeholder, never a real login.
    try {
      const current = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (current?.claudeAiOauth?.accessToken === 'placeholder') fs.rmSync(file);
    } catch {
      /* absent or not ours */
    }
    return false;
  }
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(CONNECTOR_STUB), { mode: 0o600 });
  return true;
}

/** Drop the env token so Claude Code reads the login file instead. */
export function withoutEnvToken(env: Record<string, string>): Record<string, string> {
  const { CLAUDE_CODE_OAUTH_TOKEN: _dropped, ...rest } = env;
  return rest;
}
