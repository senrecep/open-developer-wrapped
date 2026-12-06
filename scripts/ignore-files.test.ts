// Local runtime state (database, master key, backups) must never reach git or the image build context. `pnpm dev`
// runs the server from apps/server, so its default ./data and ./secrets sit there, not at the repository root (OPS-4).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const hasGit = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, encoding: 'utf8' }).status === 0;

const RUNTIME = ['data/odw.db', 'secrets/odw.key', 'backups/odw-1.db', 'apps/server/data/odw.db', 'apps/server/data/setup-token', 'apps/server/secrets/odw.key', 'apps/server/backups/odw-1.db'];
const SOURCE = ['apps/server/src/secrets/new-module.ts', 'packages/db/src/data/new-module.ts'];

function ignored(path: string): boolean {
  return spawnSync('git', ['check-ignore', '-q', '--no-index', path], { cwd: root }).status === 0;
}

/** Docker's .dockerignore matching for the patterns used here: `*` matches within one path segment. */
function dockerIgnored(path: string, patterns: readonly string[]): boolean {
  let out = false;
  for (const raw of patterns) {
    const neg = raw.startsWith('!');
    const p = (neg ? raw.slice(1) : raw).replace(/^\//, '');
    const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '(?:.*/)?').replace(/\*\*/g, '.*').replace(/(?<!\.)\*/g, '[^/]*')}(?:/.*)?$`);
    if (re.test(path)) out = !neg;
  }
  return out;
}

const dockerPatterns = readFileSync(new URL('../.dockerignore', import.meta.url), 'utf8')
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l !== '' && !l.startsWith('#'));

describe.runIf(hasGit)('.gitignore', () => {
  it.each(RUNTIME)('ignores %s', (path) => expect(ignored(path)).toBe(true));
  it.each(SOURCE)('does not ignore source file %s', (path) => expect(ignored(path)).toBe(false));
});

describe('.dockerignore', () => {
  it.each(RUNTIME)('keeps %s out of the build context', (path) => expect(dockerIgnored(path, dockerPatterns)).toBe(true));
  it.each(SOURCE)('keeps source file %s in the build context', (path) => expect(dockerIgnored(path, dockerPatterns)).toBe(false));
});
