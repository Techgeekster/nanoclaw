/**
 * Helpers for /fix-agent-memory: audit an agent group's memory sizes, and
 * split an oversized memory file into smaller files without losing text.
 *
 *   pnpm exec tsx .claude/skills/fix-agent-memory/scripts/memory-tools.ts audit <group-dir>
 *   pnpm exec tsx .claude/skills/fix-agent-memory/scripts/memory-tools.ts split <spec.json>
 *
 * The split never edits or deletes the source file. It builds every output in
 * memory, checks that every moved line landed exactly once, and only then
 * writes, refusing to overwrite an existing file.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Concept files over this size are flagged for splitting. */
export const FILE_LIMIT_BYTES = 20 * 1024;
/** Index files over this size are flagged; they load on most turns. */
export const INDEX_LIMIT_BYTES = 10 * 1024;
/** Standing instructions over this size are reported; they load on every turn. */
export const INSTRUCTIONS_WARN_BYTES = 30 * 1024;
/** The heading the size rule lives under in memory/system/definition.md. */
export const SIZE_RULE_HEADING = '## Size limits';

export interface Section {
  /** 1-based line number of the `## ` heading. */
  line: number;
  /** 1-based last line of the section, inclusive. */
  end: number;
  heading: string;
  bytes: number;
}

/** `## ` sections of a markdown file, each running to the line before the next one. */
export function sectionMap(text: string): Section[] {
  const lines = text.split('\n');
  const starts = lines.flatMap((l, i) => (l.startsWith('## ') ? [i + 1] : []));
  return starts.map((line, i) => {
    const end = i + 1 < starts.length ? starts[i + 1] - 1 : lines.length;
    const bytes = Buffer.byteLength(lines.slice(line - 1, end).join('\n'));
    return { line, end, heading: lines[line - 1], bytes };
  });
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** The frontmatter `type`, or null when the file has none. */
export function frontmatterType(text: string): string | null {
  const match = /^---\n([\s\S]*?)\n---/.exec(text);
  const line = match?.[1].split('\n').find((l) => l.startsWith('type:'));
  return line ? line.slice('type:'.length).trim() : null;
}

function isIndexFile(rel: string): boolean {
  const base = path.basename(rel);
  return base === 'index.md' || base === 'projects.md';
}

function walkMarkdown(dir: string, root = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walkMarkdown(full, root);
    return entry.name.endsWith('.md') ? [path.relative(root, full)] : [];
  });
}

/** Human-readable audit of `<group-dir>/memory` plus the group's standing instructions. */
export function audit(groupDir: string): string {
  const memoryDir = path.join(groupDir, 'memory');
  if (!fs.existsSync(memoryDir)) throw new Error(`No memory directory at ${memoryDir}`);
  const out: string[] = [`Memory audit: ${memoryDir}`, ''];
  const flagged: string[] = [];
  const rows = walkMarkdown(memoryDir)
    .map((rel) => ({ rel, bytes: fs.statSync(path.join(memoryDir, rel)).size }))
    .sort((a, b) => b.bytes - a.bytes);
  for (const { rel, bytes } of rows) {
    // A `type: log` file is history the agent searches rather than reads, so size is expected.
    if (frontmatterType(fs.readFileSync(path.join(memoryDir, rel), 'utf-8')) === 'log') {
      out.push(`LOG  ${String(bytes).padStart(8)}  ${rel}  (history: search only)`);
      continue;
    }
    const limit = isIndexFile(rel) ? INDEX_LIMIT_BYTES : FILE_LIMIT_BYTES;
    const over = bytes > limit;
    if (over) flagged.push(rel);
    out.push(`${over ? 'OVER ' : '     '}${String(bytes).padStart(8)}  ${rel}${over ? `  (limit ${limit})` : ''}`);
  }

  for (const rel of flagged) {
    const text = fs.readFileSync(path.join(memoryDir, rel), 'utf-8');
    out.push('', `## ${rel}  sha256=${sha256(text)}`, `lines=${text.split('\n').length}`);
    const sections = sectionMap(text);
    if (sections.length === 0) out.push('  (no ## sections: split by line ranges instead)');
    for (const s of sections) {
      out.push(
        `  ${String(s.line).padStart(5)}-${String(s.end).padEnd(5)} ${String(s.bytes).padStart(7)}  ${s.heading.slice(0, 110)}`,
      );
    }
  }

  out.push('');
  for (const name of ['instructions.prepend.md', 'CLAUDE.md']) {
    const file = path.join(groupDir, name);
    if (!fs.existsSync(file)) continue;
    const bytes = fs.statSync(file).size;
    const warn = bytes > INSTRUCTIONS_WARN_BYTES ? '  (loads every turn; consider trimming)' : '';
    out.push(`Standing instructions ${name}: ${bytes} bytes${warn}`);
  }
  const definition = path.join(memoryDir, 'system', 'definition.md');
  const hasRule = fs.existsSync(definition) && fs.readFileSync(definition, 'utf-8').includes(SIZE_RULE_HEADING);
  out.push(`Size rule in memory/system/definition.md: ${hasRule ? 'present' : 'MISSING'}`);
  out.push(flagged.length ? `\n${flagged.length} file(s) over the limit.` : '\nNo files over the limit.');
  return out.join('\n');
}

export interface SplitOutput {
  /** Path relative to the spec's outDir. */
  file: string;
  type: string;
  description: string;
  title: string;
  /** Start lines of `## ` sections to move whole. */
  sections?: number[];
  /** Inclusive 1-based line ranges to move verbatim. */
  ranges?: [number, number][];
}

export interface SplitSpec {
  /** Source markdown file. Never modified. */
  source: string;
  /** Directory the outputs are written under. */
  outDir: string;
  /** When set, the source must still hash to this (from the audit), so a concurrent write aborts the split. */
  sourceSha256?: string;
  /** When true, every `## ` section of the source must be assigned to some output. */
  requireAllSections?: boolean;
  outputs: SplitOutput[];
}

export interface SplitResult {
  written: { file: string; bytes: number }[];
  movedLines: number;
}

/** Plan, verify, then write a split. Throws before writing anything if the plan is unsafe. */
export function split(spec: SplitSpec): SplitResult {
  const text = fs.readFileSync(spec.source, 'utf-8');
  if (spec.sourceSha256 && sha256(text) !== spec.sourceSha256) {
    throw new Error(`${spec.source} changed since the audit (sha256 mismatch). Re-run the audit and update the spec.`);
  }
  const lines = text.split('\n');
  const sections = new Map(sectionMap(text).map((s) => [s.line, s]));
  const owner = new Map<number, string>();

  const claim = (line: number, file: string) => {
    if (line < 1 || line > lines.length) throw new Error(`${file}: line ${line} is outside ${spec.source}`);
    const prior = owner.get(line);
    if (prior) throw new Error(`Line ${line} is assigned to both ${prior} and ${file}`);
    owner.set(line, file);
  };

  const planned = spec.outputs.map((output) => {
    const blocks: [number, number][] = [];
    for (const start of output.sections ?? []) {
      const s = sections.get(start);
      if (!s) throw new Error(`${output.file}: line ${start} is not the start of a ## section`);
      blocks.push([s.line, s.end]);
    }
    blocks.push(...(output.ranges ?? []));
    if (blocks.length === 0) throw new Error(`${output.file}: no sections or ranges`);
    blocks.sort((a, b) => a[0] - b[0]);
    for (const [a, b] of blocks) {
      if (b < a) throw new Error(`${output.file}: range ${a}-${b} is backwards`);
      for (let n = a; n <= b; n++) claim(n, output.file);
    }
    const body = blocks
      .map(([a, b]) =>
        lines
          .slice(a - 1, b)
          .join('\n')
          .replace(/\n+$/, ''),
      )
      .join('\n\n');
    const content = [
      '---',
      `type: ${output.type}`,
      `description: ${output.description}`,
      '---',
      '',
      `# ${output.title}`,
      '',
      body,
      '',
    ].join('\n');
    return { output, content, blocks };
  });

  if (spec.requireAllSections) {
    const missing = [...sections.values()].filter((s) => !owner.has(s.line));
    if (missing.length) {
      throw new Error(`Unassigned sections: ${missing.map((s) => `${s.line} ${s.heading}`).join('; ')}`);
    }
  }

  // Every non-blank moved line must appear in its output, in order.
  for (const { output, content, blocks } of planned) {
    let cursor = 0;
    for (const [a, b] of blocks) {
      for (let n = a; n <= b; n++) {
        const line = lines[n - 1];
        if (!line.trim()) continue;
        const at = content.indexOf(line, cursor);
        if (at < 0) throw new Error(`${output.file}: line ${n} missing from planned output`);
        cursor = at + line.length;
      }
    }
  }

  for (const { output } of planned) {
    const target = path.join(spec.outDir, output.file);
    if (fs.existsSync(target)) throw new Error(`${target} already exists; refusing to overwrite`);
  }

  const written = planned.map(({ output, content }) => {
    const target = path.join(spec.outDir, output.file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return { file: target, bytes: Buffer.byteLength(content) };
  });
  return { written, movedLines: owner.size };
}

function main(argv: string[]): void {
  const [command, arg] = argv;
  if (command === 'audit' && arg) {
    console.log(audit(arg));
    return;
  }
  if (command === 'split' && arg) {
    const result = split(JSON.parse(fs.readFileSync(arg, 'utf-8')) as SplitSpec);
    for (const w of result.written) console.log(`wrote ${w.bytes.toString().padStart(8)}  ${w.file}`);
    console.log(`moved ${result.movedLines} lines, all verified present`);
    return;
  }
  console.error('Usage: memory-tools.ts audit <group-dir> | split <spec.json>');
  process.exit(2);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
