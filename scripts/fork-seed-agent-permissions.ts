/**
 * Seed `data/agent-permissions.json` from the agent groups in the central DB
 * (fork; FORK-README "Per-agent network permissions").
 *
 *   pnpm exec tsx scripts/fork-seed-agent-permissions.ts              # print the seed
 *   pnpm exec tsx scripts/fork-seed-agent-permissions.ts --inventory  # also list observed hosts (stderr)
 *   pnpm exec tsx scripts/fork-seed-agent-permissions.ts --write      # write it (refuses to replace a file)
 *
 * Options: --db <path> (default data/v2.db, opened read-only), --out <path>
 * (default data/agent-permissions.json), --inventory [<path>] (default
 * ~/.local/share/nanoclaw-egress-inventory/hosts.json; host names only).
 *
 * Robert gets `unlisted: never` and allow rules only for Gmail, Drive, Google
 * sign-in and Anthropic. Every other agent gets `unlisted: ask` and no rules
 * yet: Tia reviews the egress inventory before adding any.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { parsePermissions, type PermissionRule, type PermissionsFile } from '../src/agent-permissions.js';

const ROBERT_RULES: PermissionRule[] = [
  { host: 'gmail.googleapis.com', methods: ['*'], level: 'allow', label: 'Gmail API' },
  { host: 'www.googleapis.com', methods: ['*'], level: 'allow', label: 'Google Drive API' },
  { host: 'oauth2.googleapis.com', methods: ['*'], level: 'allow', label: 'Google OAuth token refresh' },
  { host: 'accounts.google.com', methods: ['*'], level: 'allow', label: 'Google sign-in' },
  { host: 'api.anthropic.com', methods: ['*'], level: 'allow', label: 'Anthropic model API' },
];

function option(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i < 0) return undefined;
  const value = process.argv[i + 1];
  return value && !value.startsWith('--') ? value : '';
}

export function seed(groups: Array<{ folder: string; name: string }>): PermissionsFile {
  const agents: PermissionsFile['agents'] = {};
  for (const group of [...groups].sort((a, b) => a.folder.localeCompare(b.folder))) {
    agents[group.folder] =
      group.folder === 'robert' ? { unlisted: 'never', rules: ROBERT_RULES } : { unlisted: 'ask', rules: [] };
  }
  return parsePermissions({ version: 1, agents, research: [] });
}

function printInventory(file: string): void {
  if (!fs.existsSync(file)) {
    console.error(`No inventory at ${file}`);
    return;
  }
  const pairs =
    (JSON.parse(fs.readFileSync(file, 'utf8')) as { pairs?: Record<string, { count?: number }> }).pairs ?? {};
  const byAgent = new Map<string, string[]>();
  for (const [key, value] of Object.entries(pairs)) {
    const [agent, host] = key.split('\t');
    if (!host) continue;
    byAgent.set(agent, [...(byAgent.get(agent) ?? []), `${host} (${value.count ?? 0})`]);
  }
  console.error(`Observed hosts by agent (${file}):`);
  for (const [agent, hosts] of [...byAgent].sort()) console.error(`  ${agent}: ${hosts.sort().join(', ')}`);
}

function main(): void {
  const root = process.cwd();
  const dbPath = option('--db') || path.join(root, 'data', 'v2.db');
  const out = option('--out') || path.join(root, 'data', 'agent-permissions.json');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  let groups: Array<{ folder: string; name: string }>;
  try {
    groups = db.prepare('SELECT folder, name FROM agent_groups').all() as Array<{ folder: string; name: string }>;
  } finally {
    db.close();
  }
  const data = seed(groups);
  const inventory = option('--inventory');
  if (inventory !== undefined)
    printInventory(inventory || path.join(os.homedir(), '.local/share/nanoclaw-egress-inventory/hosts.json'));

  const text = JSON.stringify(data, null, 2) + '\n';
  if (!process.argv.includes('--write')) {
    process.stdout.write(text);
    return;
  }
  if (fs.existsSync(out)) {
    console.error(`${out} already exists; not replacing it. Edit it with ncl permissions, or move it away first.`);
    process.exit(1);
  }
  const temporary = `${out}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text, { mode: 0o600 });
  fs.renameSync(temporary, out);
  console.error(`Wrote ${out}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
