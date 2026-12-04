/**
 * Provider usage monitor — host-side configuration (fork module).
 *
 * Kept separate from `provider-usage.ts` so `container-runner.ts` can read the
 * allow-list without importing the delivery-action registration (and its
 * delivery/DB import graph).
 *
 * `.env` keys (service env wins, same precedence as the rest of the host):
 *   USAGE_MONITOR_GROUPS   comma-separated agent group folders whose
 *                          containers run the usage monitor and whose
 *                          `usage_update` reports the host accepts.
 *   USAGE_TOPIC_CHANNELS   comma-separated Discord channel names whose topic
 *                          shows the latest usage numbers.
 */
import { readEnvFile } from './env.js';

export const USAGE_MONITOR_ENV = 'NANOCLAW_USAGE_MONITOR';

function readList(key: string): string[] {
  const raw = process.env[key] ?? readEnvFile([key])[key] ?? '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Agent group folders allowed to run the usage monitor. */
export function usageMonitorGroups(): Set<string> {
  return new Set(readList('USAGE_MONITOR_GROUPS'));
}

/** Discord channel names (lowercased, leading `#` dropped) whose topic shows usage. */
export function usageTopicChannels(): Set<string> {
  return new Set(readList('USAGE_TOPIC_CHANNELS').map((n) => n.replace(/^#/, '').toLowerCase()));
}

/**
 * Container env contribution: `{ NANOCLAW_USAGE_MONITOR: '1' }` for allowed
 * groups, nothing otherwise. Spread into the container env at spawn.
 */
export function usageMonitorContainerEnv(folder: string): Record<string, string> {
  return usageMonitorGroups().has(folder) ? { [USAGE_MONITOR_ENV]: '1' } : {};
}
