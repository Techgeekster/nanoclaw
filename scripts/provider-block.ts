/**
 * Provider fallback debug switch (fork): force or clear a usage block without
 * waiting for a real limit. Writes data/provider-fallback.json, the same
 * registry the host reads at every spawn — no ncl, no DB, no restart needed.
 *
 *   pnpm exec tsx scripts/provider-block.ts show
 *   pnpm exec tsx scripts/provider-block.ts set claude [--minutes 30]
 *   pnpm exec tsx scripts/provider-block.ts set cursor:premium --minutes 5
 *   pnpm exec tsx scripts/provider-block.ts clear claude      (or: clear all)
 *
 * Stages: claude, codex, cursor:premium, cursor:composer ("cursor" = cursor:premium).
 *
 * A block only affects the next spawn. To move a running session now, stop its
 * container (it respawns on the next message); to come back, clear the block —
 * the host's 60 s switch-back sweep stops idle fallback containers.
 */
import { STAGES, type Stage } from '../src/provider-fallback-config.js';
import { clearBlock, loadFallbackState, updateFallbackState } from '../src/provider-fallback-core.js';

export function parseStage(arg: string | undefined): Stage | 'all' | null {
  if (!arg) return null;
  const a = arg.toLowerCase();
  if (a === 'all') return 'all';
  if (a === 'cursor') return 'cursor:premium';
  return (STAGES as readonly string[]).includes(a) ? (a as Stage) : null;
}

export function parseMinutes(args: string[]): number {
  const i = args.indexOf('--minutes');
  const n = i >= 0 ? Number(args[i + 1]) : 30;
  if (!Number.isFinite(n) || n <= 0 || n > 60 * 24 * 31) throw new Error('--minutes must be between 0 and 44640');
  return n;
}

export function run(argv: string[], now: Date = new Date()): string {
  const [cmd, stageArg, ...rest] = argv;
  if (cmd === 'show' || !cmd) {
    const state = loadFallbackState();
    return JSON.stringify(
      { blocks: state.blocks, unavailableModels: state.unavailableModels, sessions: state.sessions },
      null,
      2,
    );
  }
  const stage = parseStage(stageArg);
  if (!stage) throw new Error(`unknown stage: ${stageArg ?? '(none)'} — use ${STAGES.join(', ')} or all`);
  if (cmd === 'set') {
    if (stage === 'all') throw new Error('set needs one stage');
    const minutes = parseMinutes(rest);
    const until = new Date(now.getTime() + minutes * 60_000).toISOString();
    updateFallbackState((state) => {
      state.blocks[stage] = { until, reason: 'forced', fromReset: true, strikes: 0, setAt: now.toISOString() };
    });
    return `${stage} blocked until ${until}`;
  }
  if (cmd === 'clear') {
    updateFallbackState((state) => {
      if (stage === 'all') state.blocks = {};
      else clearBlock(state, stage);
    });
    return `${stage} cleared`;
  }
  throw new Error(`unknown command: ${cmd} (show | set <stage> [--minutes N] | clear <stage|all>)`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    console.log(run(process.argv.slice(2)));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
