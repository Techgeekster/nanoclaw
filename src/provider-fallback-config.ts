/**
 * Provider fallback — configuration (fork module).
 *
 * Pure helpers with no delivery/DB imports, so `container-runner.ts` can use
 * them at spawn without pulling in the delivery graph.
 *
 * `.env` key (service env wins, same precedence as the rest of the host):
 *   PROVIDER_FALLBACK_GROUPS  comma-separated agent group folders that fall
 *                             back Claude → Codex → Cursor (premium) →
 *                             Cursor (composer) when a provider is out of
 *                             usage. Empty (default) = off everywhere.
 *
 * The tier table lives in config/model-tiers.json (see that file's comment).
 */
import fs from 'fs';
import path from 'path';

import { readEnvFile } from './env.js';
import { log } from './log.js';

export const TIERS = ['light', 'standard', 'heavy', 'premium'] as const;
export type Tier = (typeof TIERS)[number];

/** The fixed chain. Cursor runs in two stages: premium (Anthropic models billed to Cursor), then composer. */
export const STAGES = ['claude', 'codex', 'cursor:premium', 'cursor:composer'] as const;
export type Stage = (typeof STAGES)[number];

export interface TierModel {
  model: string;
  effort?: string;
  speed?: string;
}

export type TierColumn = Record<Tier, TierModel>;

export interface ModelTierTable {
  tiers: Tier[];
  aliases: Record<string, Tier>;
  chatTier: Tier;
  workTier: Tier;
  /**
   * Agent-group folders whose Cursor premium fallback runs the heavy (Opus)
   * model for the session, including a task that does not name a tier.
   * Other groups keep chatTier / workTier. A named tier still resolves
   * through the Cursor column.
   */
  cursorOpusFolders: string[];
  claude: TierColumn;
  codex: { chat: TierColumn; coding: TierColumn | null };
  cursor: { premium: TierColumn; gptFallback: TierColumn; composer: TierColumn };
}

export const MODEL_TIERS_PATH = path.resolve(process.cwd(), 'config', 'model-tiers.json');

function readList(key: string): string[] {
  const raw = process.env[key] ?? readEnvFile([key])[key] ?? '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Agent group folders with provider fallback turned on. */
export function providerFallbackGroups(): Set<string> {
  return new Set(readList('PROVIDER_FALLBACK_GROUPS'));
}

/**
 * Providers left out of the fallback chain (PROVIDER_FALLBACK_SKIP, e.g. "codex").
 * A group's own provider is never skipped. Added 2026-12-16: Codex on the Go plan
 * couldn't handle Ruby's work, so Tia wants Claude → Cursor only.
 */
export function providerFallbackSkip(): Set<string> {
  return new Set(readList('PROVIDER_FALLBACK_SKIP').map((s) => s.toLowerCase()));
}

export function stageProvider(stage: Stage): string {
  return stage.startsWith('cursor') ? 'cursor' : stage;
}

/** "Codex", "Cursor", "Claude". */
export function providerLabel(provider: string): string {
  return provider ? provider[0].toUpperCase() + provider.slice(1) : provider;
}

/** "Cursor (premium models)" style label used in notices. */
export function stageLabel(stage: Stage): string {
  if (stage === 'cursor:premium') return 'Cursor';
  if (stage === 'cursor:composer') return 'Cursor Composer';
  return providerLabel(stage);
}

function readFolderList(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x.trim() === '')) {
    throw new Error('model tiers: cursorOpusFolders must be a list of agent-group folders');
  }
  return v.map((x: string) => x.trim());
}

function isTierColumn(v: unknown): v is TierColumn {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return TIERS.every((t) => {
    const e = o[t] as Record<string, unknown> | undefined;
    return !!e && typeof e.model === 'string' && e.model.length > 0;
  });
}

/** Validate a parsed table. Throws with the first problem found. */
export function validateModelTiers(raw: unknown): ModelTierTable {
  if (!raw || typeof raw !== 'object') throw new Error('model tier table must be an object');
  const t = raw as Record<string, unknown>;
  const codex = t.codex as Record<string, unknown> | undefined;
  const cursor = t.cursor as Record<string, unknown> | undefined;
  if (!isTierColumn(t.claude)) throw new Error('model tiers: claude column is incomplete');
  if (!codex || !isTierColumn(codex.chat)) throw new Error('model tiers: codex.chat column is incomplete');
  if (codex.coding !== null && codex.coding !== undefined && !isTierColumn(codex.coding)) {
    throw new Error('model tiers: codex.coding must be null or a complete column');
  }
  if (!cursor || !isTierColumn(cursor.premium) || !isTierColumn(cursor.gptFallback) || !isTierColumn(cursor.composer)) {
    throw new Error('model tiers: cursor columns (premium, gptFallback, composer) are incomplete');
  }
  const aliases = (t.aliases && typeof t.aliases === 'object' ? t.aliases : {}) as Record<string, Tier>;
  const chatTier = TIERS.includes(t.chatTier as Tier) ? (t.chatTier as Tier) : 'heavy';
  const workTier = TIERS.includes(t.workTier as Tier) ? (t.workTier as Tier) : 'standard';
  const cursorOpusFolders = readFolderList(t.cursorOpusFolders);
  return {
    tiers: [...TIERS],
    aliases,
    chatTier,
    workTier,
    cursorOpusFolders,
    claude: t.claude as TierColumn,
    codex: { chat: codex.chat as TierColumn, coding: (codex.coding as TierColumn | null | undefined) ?? null },
    cursor: {
      premium: cursor.premium as TierColumn,
      gptFallback: cursor.gptFallback as TierColumn,
      composer: cursor.composer as TierColumn,
    },
  };
}

/** Built-in copy of the approved table, used when config/model-tiers.json is missing or invalid. */
export const DEFAULT_MODEL_TIERS: ModelTierTable = {
  tiers: [...TIERS],
  aliases: { haiku: 'light', sonnet: 'standard', opus: 'heavy', fable: 'premium' },
  chatTier: 'heavy',
  workTier: 'standard',
  cursorOpusFolders: ['dm-with-tia', 'pawsavvy'],
  claude: {
    light: { model: 'haiku' },
    standard: { model: 'sonnet' },
    heavy: { model: 'opus' },
    premium: { model: 'fable' },
  },
  codex: {
    chat: {
      light: { model: 'gpt-6-luna', effort: 'low' },
      standard: { model: 'gpt-6-luna', effort: 'medium' },
      heavy: { model: 'gpt-6-luna', effort: 'high' },
      premium: { model: 'gpt-6-luna', effort: 'xhigh' },
    },
    coding: null,
  },
  cursor: {
    premium: {
      light: { model: 'claude-haiku-5-5' },
      standard: { model: 'claude-sonnet-5-5' },
      heavy: { model: 'claude-opus-5-5' },
      premium: { model: 'claude-fable-5-2' },
    },
    gptFallback: {
      light: { model: 'gpt-6.2-sol', effort: 'low' },
      standard: { model: 'gpt-6.2-sol', effort: 'medium' },
      heavy: { model: 'gpt-6.2-sol', effort: 'high' },
      premium: { model: 'gpt-6.2-sol', effort: 'xhigh' },
    },
    composer: {
      light: { model: 'composer-2.5', speed: 'fast' },
      standard: { model: 'composer-2.5' },
      heavy: { model: 'composer-2.5' },
      premium: { model: 'composer-2.5' },
    },
  },
};

let warnedTable = false;

/** Load config/model-tiers.json (read on every call — it is small and edits should apply on the next spawn). */
export function loadModelTiers(filePath: string = MODEL_TIERS_PATH): ModelTierTable {
  try {
    return validateModelTiers(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch (err) {
    if (!warnedTable) {
      warnedTable = true;
      log.warn('provider-fallback: config/model-tiers.json unreadable — using the built-in table', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    return DEFAULT_MODEL_TIERS;
  }
}

/** `haiku|sonnet|opus|fable` or a tier name → tier; anything else → null. */
export function toTier(name: string | null | undefined, table: ModelTierTable = DEFAULT_MODEL_TIERS): Tier | null {
  if (!name) return null;
  const n = name.trim().toLowerCase();
  if ((TIERS as readonly string[]).includes(n)) return n as Tier;
  return table.aliases[n] ?? null;
}

/**
 * The column a stage uses. `codexCoding` selects the Plus/Pro coding column
 * for non-chat work (only reached when that column exists).
 */
export function stageColumn(
  table: ModelTierTable,
  stage: Stage,
  opts: { codexCoding?: boolean } = {},
): TierColumn | null {
  switch (stage) {
    case 'claude':
      return table.claude;
    case 'codex':
      return opts.codexCoding ? table.codex.coding : table.codex.chat;
    case 'cursor:premium':
      return table.cursor.premium;
    case 'cursor:composer':
      return table.cursor.composer;
  }
}

/**
 * The model for a tier on a stage. On Cursor premium, a model Cursor reported
 * unavailable is replaced by the GPT equivalent of the same tier.
 */
export function resolveTierModel(
  table: ModelTierTable,
  stage: Stage,
  tier: Tier,
  opts: { codexCoding?: boolean; unavailableModels?: ReadonlySet<string> } = {},
): TierModel | null {
  const column = stageColumn(table, stage, opts);
  if (!column) return null;
  const entry = column[tier];
  if (stage === 'cursor:premium' && opts.unavailableModels?.has(entry.model)) {
    return table.cursor.gptFallback[tier];
  }
  return entry;
}

/** Plan types that get Codex for coding work (scheduled tasks, sub-agents). */
export function planAllowsCodexCoding(plan: string | null | undefined): boolean {
  const p = (plan ?? '').toLowerCase();
  return p === 'plus' || p === 'pro';
}
