// The P7 gate's classifier and argument builders are pure: these tests never run git, so they pass in shallow CI clones
// where the P7 commits do not exist.
import { describe, expect, it } from 'vitest';
import {
  classifyP7Path,
  DEFAULT_P7_BASE,
  DEFAULT_P7_HEAD,
  evaluateP7Gate,
  isSafeRevision,
  normalizeP7Path,
  parseNulList,
  rangeDiffArgs,
} from './check-p7-gate.mjs';

const FORBIDDEN = [
  'packages/sync/src/x.ts',
  'packages/provider-sdk/src/testkit/a.ts',
  'packages/provider-bitbucket/src/a.ts',
  'apps/web/src/screens/A.tsx',
  'apps/server/src/connections/service.ts',
  'scripts/check-provider-literals.mjs',
];

const ALLOWED = [
  'packages/provider-gitlab/src/a.ts',
  'packages/provider-github/src/a.ts',
  'apps/web/src/capability-presentation/index.ts',
  'apps/server/src/providers.ts',
  'apps/server/src/sync-e2e/harness.ts',
  'apps/server/src/sync-e2e/fixtures/gitlab-world.ts',
  'apps/server/src/foo.test.ts',
  'docs/x.md',
  'tsconfig.json',
  'pnpm-lock.yaml',
];

describe('classifyP7Path: the brief examples', () => {
  it.each(FORBIDDEN)('%s is forbidden', (path) => {
    const r = classifyP7Path(path);
    expect(r.ok).toBe(false);
    expect(r.rule).not.toBe('');
  });

  it.each(ALLOWED)('%s is allowed', (path) => {
    expect(classifyP7Path(path).ok).toBe(true);
  });
});

describe('classifyP7Path: packages', () => {
  it.each(['analytics', 'domain', 'reports', 'db', 'sync', 'provider-sdk', 'provider-bitbucket'])(
    'every file of packages/%s is forbidden, sources and manifests alike',
    (name) => {
      for (const file of ['src/index.ts', 'package.json', 'tsconfig.json', 'fixtures/a.json', 'README.md']) {
        expect(classifyP7Path(`packages/${name}/${file}`)).toEqual({ ok: false, rule: `forbidden-package:${name}` });
      }
    },
  );

  it('a package that does not exist yet is forbidden too (only the two P7 packages may change)', () => {
    expect(classifyP7Path('packages/provider-gitea/src/a.ts').ok).toBe(false);
  });

  it('look-alike package names do not inherit the allow-list', () => {
    expect(classifyP7Path('packages/provider-gitlab-extra/src/a.ts').ok).toBe(false);
    expect(classifyP7Path('packages/provider-githubx/package.json').ok).toBe(false);
    expect(classifyP7Path('packages/provider/src/a.ts').ok).toBe(false);
  });

  it('every file in the two P7 packages is allowed, fixtures and manifests included', () => {
    for (const p of [
      'packages/provider-gitlab/package.json',
      'packages/provider-gitlab/tsconfig.json',
      'packages/provider-gitlab/fixtures/ce/projects.json',
      'packages/provider-github/src/ghes/graphql.ts',
    ]) {
      expect(classifyP7Path(p).ok, p).toBe(true);
    }
  });

  it('a file directly under packages/ belongs to no package', () => {
    expect(classifyP7Path('packages/README.md')).toEqual({ ok: true, rule: 'outside-packages' });
  });
});

describe('classifyP7Path: apps/web', () => {
  it('capability-presentation, at any depth, is allowed', () => {
    expect(classifyP7Path('apps/web/src/capability-presentation/gitlab.ts').ok).toBe(true);
    expect(classifyP7Path('apps/web/src/capability-presentation/nested/copy.test.ts').ok).toBe(true);
  });

  it('a look-alike folder name is not capability-presentation', () => {
    expect(classifyP7Path('apps/web/src/capability-presentation-x/a.ts').ok).toBe(false);
    expect(classifyP7Path('apps/web/src/capability-presentation.ts').ok).toBe(false);
  });

  it('tests elsewhere in apps/web/src are forbidden too', () => {
    expect(classifyP7Path('apps/web/src/screens/DashboardScreen.test.ts').ok).toBe(false);
    expect(classifyP7Path('apps/web/src/main.tsx')).toEqual({ ok: false, rule: 'forbidden-web-src' });
  });

  it('apps/web outside src is allowed (e2e specs, configs)', () => {
    for (const p of ['apps/web/package.json', 'apps/web/e2e/30-gitlab.spec.ts', 'apps/web/vite.config.ts']) {
      expect(classifyP7Path(p).ok, p).toBe(true);
    }
  });
});

describe('classifyP7Path: apps/server', () => {
  it.each(['providers.ts', 'config.ts', 'bootstrap.ts'])('apps/server/src/%s is an allowed source', (file) => {
    expect(classifyP7Path(`apps/server/src/${file}`)).toEqual({ ok: true, rule: 'server-allowed-source' });
  });

  it('the three allowed names are only allowed at the top of src', () => {
    expect(classifyP7Path('apps/server/src/connections/config.ts').ok).toBe(false);
    expect(classifyP7Path('apps/server/src/http/providers.ts').ok).toBe(false);
  });

  it('every other server source is forbidden', () => {
    for (const p of [
      'apps/server/src/connections/deps-factory.ts',
      'apps/server/src/read-model/dashboard.ts',
      'apps/server/src/main.ts',
      'apps/server/src/http/routes/connections.ts',
    ]) {
      expect(classifyP7Path(p), p).toEqual({ ok: false, rule: 'forbidden-server-source' });
    }
  });

  it('test files anywhere under src are allowed', () => {
    for (const p of ['apps/server/src/connections/x.test.ts', 'apps/server/src/http/routes/providers.test.ts']) {
      expect(classifyP7Path(p), p).toEqual({ ok: true, rule: 'server-test' });
    }
  });

  it('test-only directories are allowed whatever the file', () => {
    for (const p of [
      'apps/server/src/read-e2e/gitlab-persona.ts',
      'apps/server/src/test-support/gitlab-world.ts',
      'apps/server/src/sync-e2e/fixtures/ghes/meta.json',
    ]) {
      expect(classifyP7Path(p), p).toEqual({ ok: true, rule: 'server-test' });
    }
  });

  it('a non-test file that only looks like a test is forbidden', () => {
    expect(classifyP7Path('apps/server/src/connections/test.ts').ok).toBe(false);
    expect(classifyP7Path('apps/server/src/connections/x.test.tsx').ok).toBe(false);
    expect(classifyP7Path('apps/server/src/sync-e2e-helpers/a.ts').ok).toBe(false);
  });

  it('apps/server outside src is allowed (package.json, tsconfig.json)', () => {
    expect(classifyP7Path('apps/server/package.json').ok).toBe(true);
    expect(classifyP7Path('apps/server/tsconfig.json').ok).toBe(true);
  });
});

describe('classifyP7Path: guard scripts and everything else', () => {
  it.each([
    'scripts/check-provider-literals.mjs',
    'scripts/check-no-fetch.mjs',
    'scripts/ci-credential-guard.mjs',
    'scripts/check-fixtures.mjs',
  ])('%s may not be changed', (path) => {
    expect(classifyP7Path(path)).toEqual({ ok: false, rule: 'forbidden-guard-script' });
  });

  it('other scripts, including the gate itself and the guard tests, are allowed', () => {
    for (const p of [
      'scripts/check-p7-gate.mjs',
      'scripts/check-p7-gate.test.ts',
      'scripts/env-reference.test.ts',
      'scripts/guards.test.ts',
    ]) {
      expect(classifyP7Path(p).ok, p).toBe(true);
    }
  });

  it('root configs, docs, docker and fixtures are allowed', () => {
    for (const p of [
      'package.json',
      '.dependency-cruiser.cjs',
      'vitest.config.ts',
      '.env.example',
      'README.md',
      'CHANGELOG.md',
      'docs/RESEARCH_AND_ARCHITECTURE_REPORT.md',
      'docker/Dockerfile',
      'fixtures/gitlab/user.json',
    ]) {
      expect(classifyP7Path(p).ok, p).toBe(true);
    }
  });
});

describe('normalizeP7Path', () => {
  it('turns backslashes into slashes and drops leading ./ and /', () => {
    expect(normalizeP7Path('packages\\sync\\src\\x.ts')).toBe('packages/sync/src/x.ts');
    expect(normalizeP7Path('./apps/web/src/a.tsx')).toBe('apps/web/src/a.tsx');
    expect(normalizeP7Path('/packages/db/src/a.ts')).toBe('packages/db/src/a.ts');
  });

  it('so classification cannot be dodged by spelling', () => {
    expect(classifyP7Path('.\\packages\\sync\\src\\x.ts').ok).toBe(false);
    expect(classifyP7Path('./scripts/check-fixtures.mjs').ok).toBe(false);
  });
});

describe('evaluateP7Gate', () => {
  it('returns no violation for the allowed examples', () => {
    expect(evaluateP7Gate(ALLOWED)).toEqual({ violations: [] });
  });

  it('returns every forbidden path with its rule, sorted by path', () => {
    const { violations } = evaluateP7Gate([...ALLOWED, ...FORBIDDEN]);
    expect(violations.map((v) => v.path)).toEqual([...FORBIDDEN].sort());
    expect(violations.find((v) => v.path === 'packages/sync/src/x.ts')?.rule).toBe('forbidden-package:sync');
    expect(violations.find((v) => v.path === 'apps/web/src/screens/A.tsx')?.rule).toBe('forbidden-web-src');
    expect(violations.find((v) => v.path === 'apps/server/src/connections/service.ts')?.rule).toBe('forbidden-server-source');
    expect(violations.find((v) => v.path === 'scripts/check-provider-literals.mjs')?.rule).toBe('forbidden-guard-script');
  });

  it('ignores duplicates and empty entries', () => {
    const { violations } = evaluateP7Gate(['packages/db/src/a.ts', '', 'packages/db/src/a.ts', './packages/db/src/a.ts']);
    expect(violations).toEqual([{ path: 'packages/db/src/a.ts', rule: 'forbidden-package:db' }]);
  });

  it('accepts any iterable and an empty change set', () => {
    expect(evaluateP7Gate(new Set(['packages/sync/src/x.ts'])).violations).toHaveLength(1);
    expect(evaluateP7Gate([])).toEqual({ violations: [] });
  });
});

describe('git output helpers', () => {
  it('parseNulList splits -z output and keeps paths with spaces or newlines intact', () => {
    expect(parseNulList('a.ts\0docs/with space.md\0odd\nname.ts\0')).toEqual(['a.ts', 'docs/with space.md', 'odd\nname.ts']);
    expect(parseNulList('')).toEqual([]);
  });

  it('isSafeRevision refuses empty values, options and whitespace', () => {
    expect(isSafeRevision('b758eaa')).toBe(true);
    expect(isSafeRevision('main~3')).toBe(true);
    expect(isSafeRevision('')).toBe(false);
    expect(isSafeRevision('--output=/tmp/x')).toBe(false);
    expect(isSafeRevision('a b')).toBe(false);
  });

  it('rangeDiffArgs compares the committed range base..head, NUL-terminated, without rename pairing', () => {
    expect(rangeDiffArgs('b758eaa', '1b7021a')).toEqual(['diff', '--name-only', '--no-renames', '-z', 'b758eaa..1b7021a', '--']);
  });

  it('the default range is pinned to commit ids, not to a moving ref', () => {
    expect(DEFAULT_P7_BASE).toBe('b758eaa');
    expect(DEFAULT_P7_HEAD).toBe('1b7021a');
    expect(isSafeRevision(DEFAULT_P7_HEAD)).toBe(true);
    expect(rangeDiffArgs(DEFAULT_P7_BASE, DEFAULT_P7_HEAD)).toContain('b758eaa..1b7021a');
  });
});
