// Markdown tables in the docs must render every row: GFM drops cells beyond the header's count, so two rows joined
// on one line (a lost newline) silently hide the second row. No row of a table has more cells than its header (a
// shorter row is padded with empty cells and loses nothing).
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? markdownFiles(join(dir, e.name)) : e.name.endsWith('.md') ? [join(dir, e.name)] : [],
  );
}

/** Cells of a table row: split on pipes not escaped with a backslash, without the outer pipes. */
function cells(line: string): number {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).length;
}

/** Tables outside code fences: runs of consecutive lines that start with a pipe, with their 1-based line numbers. */
function tables(markdown: string): { line: number; text: string }[][] {
  const out: { line: number; text: string }[][] = [];
  let fenced = false;
  let current: { line: number; text: string }[] = [];
  markdown.split('\n').forEach((text, i) => {
    if (/^\s*(```|~~~)/.test(text)) fenced = !fenced;
    if (!fenced && text.trimStart().startsWith('|')) {
      current.push({ line: i + 1, text });
      return;
    }
    if (current.length > 0) out.push(current);
    current = [];
  });
  if (current.length > 0) out.push(current);
  return out;
}

const files = [...markdownFiles(join(root, 'docs')), join(root, 'README.md'), join(root, 'CHANGELOG.md')];

describe('markdown tables', () => {
  it.each(files.map((f) => [relative(root, f), f]))('%s: no row has more cells than its header', (_name, file) => {
    const bad: string[] = [];
    for (const table of tables(readFileSync(file, 'utf8'))) {
      const width = cells(table[0]!.text);
      for (const row of table) if (cells(row.text) > width) bad.push(`line ${row.line}: ${cells(row.text)} cells, header ${width}`);
    }
    expect(bad).toEqual([]);
  });

  it('docs/security.md §11.1 keeps the "rotate keys" re-authentication row as its own row', () => {
    const doc = readFileSync(join(root, 'docs/security.md'), 'utf8');
    expect(doc.split('\n').filter((l) => l.startsWith('| E: re-authentication for "rotate keys" |'))).toHaveLength(1);
  });
});
