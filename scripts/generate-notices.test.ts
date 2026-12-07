// THIRD_PARTY_NOTICES generation (scripts/lib/notices.mjs), on synthetic package directories in a temp dir, plus a
// consistency check of the committed file against the installed production tree.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { buildNotices, collectPackages, compareVersions, isPlatformSpecific, normalizeText, pickLicenseFile, pickNoticeFile } from './lib/notices.mjs';

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'odw-notices-')));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function pkgDir(id: string, version: string, files: Record<string, string>): string {
  const dir = join(tmp, 'node_modules', '.pnpm', `${id.replace('/', '+')}@${version}`, 'node_modules', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: id, version }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const zeta = pkgDir('zeta-synthetic', '1.0.0', { LICENSE: 'Zeta licence text\r\nsecond line   \r\n\r\n' });
const alpha = pkgDir('alpha-synthetic', '2.0.0', { 'license.md': '﻿Alpha licence (markdown)\n', NOTICE: 'Alpha NOTICE text\r\n' });
const scoped = pkgDir('@scope-synthetic/lib', '0.1.0', { 'LICENCE': 'Scoped British licence\n', 'COPYING': 'should not win over LICENCE\n' });
const multiOld = pkgDir('multi-synthetic', '1.14.1', { 'LICENSE.txt': 'multi one\n' });
const multiNew = pkgDir('multi-synthetic', '2.9.1', { 'LICENSE.txt': 'multi two\n' });
const peerA = pkgDir('peer-synthetic', '3.0.0', { LICENSE: 'peer licence\n' });
const bare = pkgDir('bare-synthetic', '5.0.0', {});

const prodList = {
  MIT: [
    { name: 'zeta-synthetic', versions: ['1.0.0'], paths: [zeta], license: 'MIT' },
    { name: 'alpha-synthetic', versions: ['2.0.0'], paths: [alpha], license: 'MIT' },
    // One version, two paths (peer-dependency variants): listed once.
    { name: 'peer-synthetic', versions: ['3.0.0'], paths: [peerA, peerA], license: 'MIT' },
  ],
  ISC: [{ name: '@scope-synthetic/lib', versions: ['0.1.0'], paths: [scoped], license: 'ISC' }],
  // Paths in the opposite order to versions: each version must still get its own text.
  '0BSD': [{ name: 'multi-synthetic', versions: ['1.14.1', '2.9.1'], paths: [multiNew, multiOld], license: '0BSD' }],
  'Apache-2.0': [{ name: 'bare-synthetic', versions: ['5.0.0'], paths: [bare], license: 'Apache-2.0' }],
};

describe('buildNotices', () => {
  const text = buildNotices(prodList);

  it('lists packages sorted by name (code-point order) and version', () => {
    const headings = [...text.matchAll(/^(\S+@\S+) — (\S+)$/gm)].map((m) => `${m[1]} ${m[2]}`);
    expect(headings).toEqual([
      '@scope-synthetic/lib@0.1.0 ISC',
      'alpha-synthetic@2.0.0 MIT',
      'bare-synthetic@5.0.0 Apache-2.0',
      'multi-synthetic@1.14.1 0BSD',
      'multi-synthetic@2.9.1 0BSD',
      'peer-synthetic@3.0.0 MIT',
      'zeta-synthetic@1.0.0 MIT',
    ]);
  });

  it('is deterministic: input order does not change the output', () => {
    const reversed = Object.fromEntries(Object.entries(prodList).reverse().map(([k, v]) => [k, [...v].reverse()]));
    expect(buildNotices(reversed)).toBe(text);
    expect(buildNotices(prodList)).toBe(text);
  });

  it('includes the licence text matched to each version and any NOTICE file', () => {
    expect(text).toMatch(/multi-synthetic@1\.14\.1 — 0BSD\n\nmulti one\n/);
    expect(text).toMatch(/multi-synthetic@2\.9\.1 — 0BSD\n\nmulti two\n/);
    expect(text).toContain('Alpha licence (markdown)\n\nNOTICE:\n\nAlpha NOTICE text\n');
    expect(text).toContain('Scoped British licence');
    expect(text).not.toContain('should not win over LICENCE');
    expect(text).toMatch(/bare-synthetic@5\.0\.0 — Apache-2\.0\n\nNo licence file is shipped in this package\./);
  });

  it('normalises CRLF, BOM and trailing whitespace', () => {
    expect(text).not.toContain('\r');
    expect(text).not.toContain('﻿');
    expect(text).toContain('Zeta licence text\nsecond line\n');
    expect(text.endsWith('\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
  });

  it('contains no path: not the temp dir, /Users/, /home/ nor the home directory', () => {
    expect(text).not.toContain(tmp);
    expect(text).not.toContain(tmpdir());
    expect(text).not.toContain(homedir());
    expect(text).not.toContain('/Users/');
    expect(text).not.toContain('/home/');
    expect(text).not.toContain('node_modules');
    expect(text).not.toMatch(/placeholder/i);
  });

  it('refuses an empty list', () => {
    expect(() => buildNotices({})).toThrow(/empty/);
  });
});

describe('helpers', () => {
  it('pickLicenseFile prefers exact names, then extensions, then suffixed variants', () => {
    expect(pickLicenseFile(['README.md', 'LICENSE', 'LICENSE.md'])).toBe('LICENSE');
    expect(pickLicenseFile(['licence', 'COPYING'])).toBe('licence');
    expect(pickLicenseFile(['COPYING', 'LICENSE.md'])).toBe('COPYING');
    expect(pickLicenseFile(['LICENSE.txt'])).toBe('LICENSE.txt');
    expect(pickLicenseFile(['LICENSE-MIT', 'index.js'])).toBe('LICENSE-MIT');
    expect(pickLicenseFile(['index.js', 'README.md'])).toBeUndefined();
  });

  it('pickNoticeFile finds NOTICE files case-insensitively', () => {
    expect(pickNoticeFile(['LICENSE', 'notice.txt'])).toBe('notice.txt');
    expect(pickNoticeFile(['LICENSE', 'NOTICE'])).toBe('NOTICE');
    expect(pickNoticeFile(['LICENSE', 'NOTICES.md'])).toBeUndefined();
  });

  it('compareVersions orders numerically', () => {
    expect(['2.10.0', '2.9.1', '1.14.1', '10.0.0'].sort(compareVersions)).toEqual(['1.14.1', '2.9.1', '2.10.0', '10.0.0']);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.0.0-beta', '1.0.0')).toBeGreaterThan(0);
  });

  it('normalizeText trims blank edges and trailing spaces', () => {
    expect(normalizeText('\r\n\r\n a  \r\nb\t\r\n\r\n')).toBe(' a\nb');
  });

  it('collectPackages falls back to the path at the same index when no package.json matches', () => {
    const pkgs = collectPackages({ MIT: [{ name: 'ghost-synthetic', versions: ['1.0.0', '2.0.0'], paths: [join(tmp, 'missing-a'), join(tmp, 'missing-b')], license: 'MIT' }] });
    expect(pkgs.map((p: { dir: string }) => p.dir)).toEqual([join(tmp, 'missing-a'), join(tmp, 'missing-b')]);
  });

  it('collectPackages skips platform-specific builds so every platform writes the same file', () => {
    const native = join(tmp, 'native-synthetic-linux-x64');
    const portable = join(tmp, 'native-synthetic');
    mkdirSync(native, { recursive: true });
    mkdirSync(portable, { recursive: true });
    writeFileSync(join(native, 'package.json'), JSON.stringify({ name: 'native-synthetic-linux-x64', version: '1.0.0', os: ['linux'], cpu: ['x64'] }));
    writeFileSync(join(portable, 'package.json'), JSON.stringify({ name: 'native-synthetic', version: '1.0.0' }));
    const pkgs = collectPackages({
      MIT: [
        { name: 'native-synthetic', versions: ['1.0.0'], paths: [portable], license: 'MIT' },
        { name: 'native-synthetic-linux-x64', versions: ['1.0.0'], paths: [native], license: 'MIT' },
      ],
    });
    expect(pkgs.map((p: { name: string }) => p.name)).toEqual(['native-synthetic']);
    expect(isPlatformSpecific({ libc: ['glibc'] })).toBe(true);
    expect(isPlatformSpecific({ os: [] })).toBe(false);
  });
});

describe('generate-notices CLI', () => {
  const script = fileURLToPath(new URL('generate-notices.mjs', import.meta.url));
  const prodFile = join(tmp, 'prod.json');
  const out = join(tmp, 'NOTICES.txt');
  writeFileSync(prodFile, JSON.stringify(prodList));
  const run = (...args: string[]) => spawnSync(process.execPath, [script, '--prod-file', prodFile, '--out', out, ...args], { encoding: 'utf8' });

  it('--check fails while the file is missing, passes after writing, and fails after an edit', () => {
    expect(run('--check').status).toBe(1);
    expect(run().status).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(buildNotices(prodList));
    expect(run('--check').status).toBe(0);
    writeFileSync(out, `${readFileSync(out, 'utf8')}edited\n`);
    const r = run('--check');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/out of date/);
  });

  it('--check accepts a CRLF checkout of an up-to-date file', () => {
    writeFileSync(out, buildNotices(prodList).replace(/\n/g, '\r\n'));
    expect(run('--check').status).toBe(0);
  });
});

describe('committed THIRD_PARTY_NOTICES', () => {
  const committed = readFileSync(new URL('../THIRD_PARTY_NOTICES', import.meta.url), 'utf8');

  it('is generated, not the hand-maintained placeholder, and holds no path', () => {
    expect(committed).toContain('generated by scripts/generate-notices.mjs');
    expect(committed).not.toMatch(/placeholder/i);
    expect(committed).not.toContain('/Users/');
    expect(committed).not.toContain('/home/');
    expect(committed).not.toContain('node_modules');
    expect(committed).not.toContain(homedir());
    expect(committed).not.toContain('\r');
  });

  it('lists the direct production dependencies', () => {
    for (const name of ['hono', '@hono/node-server', 'react', 'react-dom', 'react-router', 'better-sqlite3', 'drizzle-orm', 'croner', 'better-auth', '@better-auth/passkey', 'zod', 'pino']) {
      expect(committed, name).toMatch(new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}@\\S+ — `, 'm'));
    }
  });
});
