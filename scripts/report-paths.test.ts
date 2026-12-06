// The P5 amendments name source files that hold pinned decisions (thresholds, view-model types). A wrong path sends
// a reviewer to a file that does not exist (P5-R1-06), so every repository path the section names must exist.
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const report = readFileSync(new URL('docs/RESEARCH_AND_ARCHITECTURE_REPORT.md', root), 'utf8');
const start = report.indexOf('\n## P5 amendments');
const next = report.indexOf('\n## ', start + 1);
const p5 = report.slice(start, next === -1 ? undefined : next);
const paths = [...new Set([...p5.matchAll(/`((?:packages|apps|scripts|docker)\/[^`\s]+\.(?:ts|tsx|mjs|cjs|sql|sh|json))`/g)].map((m) => m[1] as string))];

describe('P5 amendments file paths', () => {
  it('the section exists and names source files', () => {
    expect(start).toBeGreaterThan(-1);
    expect(paths).toContain('packages/analytics/src/story/thresholds.ts');
  });

  it.each(paths)('%s exists', (path) => {
    expect(existsSync(new URL(path, root))).toBe(true);
  });
});
