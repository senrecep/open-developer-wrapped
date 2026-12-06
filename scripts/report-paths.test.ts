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

// P6 amendments: the same guarantee for the operations and release section, which also names compose overlays,
// workflow files, docs and root files such as THIRD_PARTY_NOTICES. Directory names, globs and placeholders such as
// `<file>` are not paths to check; a `:line` or `#anchor` suffix is stripped.
const P6_FILE = /^(?:(?:packages|apps|scripts|docker|docs|\.github)\/[^\s*{}<>]+\.(?:ts|tsx|mjs|cjs|js|sql|sh|json|yaml|yml|md)|(?:packages|apps|scripts|docker|docs|\.github)\/(?:[^\s*{}<>]+\/)?(?:Dockerfile|Caddyfile)|THIRD_PARTY_NOTICES|LICENSE|README\.md|SECURITY\.md|CHANGELOG\.md|\.env\.example)$/;

function sectionPaths(heading: string): { found: boolean; paths: string[] } {
  const at = report.indexOf(`\n${heading}`);
  if (at === -1) return { found: false, paths: [] };
  const end = report.indexOf('\n## ', at + 1);
  const body = report.slice(at, end === -1 ? undefined : end);
  const names = [...body.matchAll(/`([^`\s]+)`/g)].map((m) => (m[1] as string).replace(/(?::\d+(?:-\d+)?|#[\w-]+)$/, ''));
  return { found: true, paths: [...new Set(names.filter((n) => P6_FILE.test(n)))].sort() };
}

const p6 = sectionPaths('## P6 amendments');

describe('P6 amendments file paths', () => {
  it('the section exists and names files', () => {
    expect(p6.found).toBe(true);
    expect(p6.paths).toEqual(expect.arrayContaining(['docker/compose.backup.yaml', 'scripts/restore-drill.sh']));
  });

  it('the path filter keeps files and drops directories, globs and placeholders', () => {
    for (const p of ['docker/compose.litestream.yaml', 'docker/Dockerfile', '.github/workflows/ci.yml', 'THIRD_PARTY_NOTICES', 'docs/env-reference.md']) expect(P6_FILE.test(p), p).toBe(true);
    for (const p of ['packages/reports', 'story/', 'apps/*/src/x.ts', 'docker/compose.{a,b}.yaml', '/backups/odw-<date>.db', 'package.json']) expect(P6_FILE.test(p), p).toBe(false);
  });

  it.each(p6.paths)('%s exists', (path) => {
    expect(existsSync(new URL(path, root))).toBe(true);
  });
});
