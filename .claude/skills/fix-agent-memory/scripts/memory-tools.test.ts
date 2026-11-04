import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { audit, sectionMap, sha256, split, SIZE_RULE_HEADING } from './memory-tools.js';

let root: string;
let source: string;
const doc = ['---', 'type: project', '---', '', '# P', '', '## A', 'a1', 'a2', '', '## B', 'b1', '', '## C', 'c1'].join(
  '\n',
);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-tools-'));
  fs.mkdirSync(path.join(root, 'memory', 'system'), { recursive: true });
  source = path.join(root, 'memory', 'big.md');
  fs.writeFileSync(source, doc);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const out = (file: string, sections: number[]) => ({ file, type: 'feature', description: 'd', title: file, sections });

describe('sectionMap', () => {
  it('finds each ## section and where it ends', () => {
    expect(sectionMap(doc).map((s) => [s.line, s.end, s.heading])).toEqual([
      [7, 10, '## A'],
      [11, 13, '## B'],
      [14, 15, '## C'],
    ]);
  });
});

describe('split', () => {
  it('moves every section verbatim and leaves the source untouched', () => {
    const outDir = path.join(root, 'memory', 'big');
    const result = split({
      source,
      outDir,
      sourceSha256: sha256(doc),
      requireAllSections: true,
      outputs: [out('one.md', [7, 14]), out('two.md', [11])],
    });
    expect(result.written).toHaveLength(2);
    const one = fs.readFileSync(path.join(outDir, 'one.md'), 'utf-8');
    expect(one).toContain('## A\na1\na2');
    expect(one).toContain('## C\nc1');
    expect(one.startsWith('---\ntype: feature')).toBe(true);
    expect(fs.readFileSync(path.join(outDir, 'two.md'), 'utf-8')).toContain('## B\nb1');
    expect(fs.readFileSync(source, 'utf-8')).toBe(doc);
  });

  it('moves line ranges verbatim', () => {
    const outDir = path.join(root, 'memory');
    split({
      source,
      outDir,
      outputs: [{ file: 'log.md', type: 'log', description: 'd', title: 'L', ranges: [[8, 9]] }],
    });
    expect(fs.readFileSync(path.join(outDir, 'log.md'), 'utf-8')).toContain('a1\na2');
  });

  it('refuses a section assigned twice', () => {
    expect(() =>
      split({ source, outDir: path.join(root, 'x'), outputs: [out('one.md', [7]), out('two.md', [7])] }),
    ).toThrow(/assigned to both/);
  });

  it('refuses an unassigned section when every section is required', () => {
    expect(() =>
      split({ source, outDir: path.join(root, 'x'), requireAllSections: true, outputs: [out('one.md', [7])] }),
    ).toThrow(/Unassigned sections: 11 ## B; 14 ## C/);
  });

  it('refuses a line that is not a section start', () => {
    expect(() => split({ source, outDir: path.join(root, 'x'), outputs: [out('one.md', [8])] })).toThrow(
      /not the start of a ## section/,
    );
  });

  it('aborts when the source changed since the audit, writing nothing', () => {
    const outDir = path.join(root, 'x');
    expect(() => split({ source, outDir, sourceSha256: 'stale', outputs: [out('one.md', [7])] })).toThrow(/changed/);
    expect(fs.existsSync(outDir)).toBe(false);
  });

  it('never overwrites an existing file', () => {
    const outDir = path.join(root, 'memory');
    fs.writeFileSync(path.join(outDir, 'one.md'), 'keep');
    expect(() => split({ source, outDir, outputs: [out('one.md', [7])] })).toThrow(/refusing to overwrite/);
    expect(fs.readFileSync(path.join(outDir, 'one.md'), 'utf-8')).toBe('keep');
  });
});

describe('audit', () => {
  it('flags oversized files with their section map and reports the missing size rule', () => {
    fs.writeFileSync(source, doc + '\n' + 'x'.repeat(25 * 1024));
    fs.writeFileSync(path.join(root, 'memory', 'small.md'), 'tiny');
    const report = audit(root);
    expect(report).toMatch(/OVER\s+\d+\s+big\.md/);
    expect(report).toMatch(/^\s+\d+\s+small\.md$/m);
    expect(report).toContain('## A');
    expect(report).toContain('Size rule in memory/system/definition.md: MISSING');
  });

  it('lists a type: log file as search-only history, not over the limit', () => {
    fs.writeFileSync(path.join(root, 'memory', 'log.md'), '---\ntype: log\n---\n' + 'z'.repeat(30 * 1024));
    const report = audit(root);
    expect(report).toMatch(/LOG\s+\d+\s+log\.md/);
    expect(report).not.toMatch(/OVER\s+\d+\s+log\.md/);
  });

  it('applies the tighter index limit and sees the size rule', () => {
    fs.writeFileSync(path.join(root, 'memory', 'index.md'), 'y'.repeat(12 * 1024));
    fs.writeFileSync(path.join(root, 'memory', 'system', 'definition.md'), `${SIZE_RULE_HEADING}\n`);
    const report = audit(root);
    expect(report).toMatch(/OVER\s+\d+\s+index\.md/);
    expect(report).toContain('Size rule in memory/system/definition.md: present');
  });
});
