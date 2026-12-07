// Licence policy (scripts/lib/licenses.mjs) and the check-licenses CLI, on synthetic pnpm licence lists only.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { auditLicenses, DEV_ALLOWED, flattenLicenseList, isLicenseAllowed, listLicenses, parseLicenseOutput, PROD_ALLOWED } from './lib/licenses.mjs';

type Entry = { name: string; versions: string[]; paths: string[]; license: string };

/** A pnpm-shaped licence list: object keyed by licence, entries with name/versions/paths/license. */
function list(...pkgs: Array<[name: string, version: string, license: string]>): Record<string, Entry[]> {
  const out: Record<string, Entry[]> = {};
  for (const [name, version, license] of pkgs) {
    (out[license] ??= []).push({ name, versions: [version], paths: [`/synthetic/node_modules/${name}`], license });
  }
  return out;
}

const script = fileURLToPath(new URL('check-licenses.mjs', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'odw-licenses-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function runCli(prod: unknown, dev: unknown) {
  const prodFile = join(tmp, `prod-${Math.random().toString(36).slice(2)}.json`);
  const devFile = join(tmp, `dev-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(prodFile, JSON.stringify(prod));
  writeFileSync(devFile, JSON.stringify(dev));
  return spawnSync(process.execPath, [script, '--prod-file', prodFile, '--dev-file', devFile], { encoding: 'utf8' });
}

describe('isLicenseAllowed', () => {
  it.each(PROD_ALLOWED as readonly string[])('allows %s in production and development', (id) => {
    expect(isLicenseAllowed(id, 'prod')).toBe(true);
    expect(isLicenseAllowed(id, 'dev')).toBe(true);
  });

  it.each(['OFL-1.1', 'MPL-2.0'])('allows %s in production (unmodified fonts and the prebuilt resvg binary)', (id) => {
    expect(PROD_ALLOWED).toContain(id);
    expect(isLicenseAllowed(id, 'prod')).toBe(true);
  });

  it.each(['CC-BY-4.0'])('allows %s in development only', (id) => {
    expect(DEV_ALLOWED).toContain(id);
    expect(isLicenseAllowed(id, 'dev')).toBe(true);
    expect(isLicenseAllowed(id, 'prod')).toBe(false);
  });

  it.each([
    'GPL-3.0',
    'GPL-2.0-only',
    'GPL-3.0-or-later',
    'GPL-2.0+',
    'LGPL-2.1',
    'LGPL-3.0-only',
    'AGPL-3.0',
    'AGPL-3.0-or-later',
    'SSPL-1.0',
    'BUSL-1.1',
    'UNKNOWN',
    'Unknown',
    'UNLICENSED',
    'SEE LICENSE IN LICENSE.md',
    'LicenseRef-Proprietary',
    'MIT+',
    'Apache 2.0',
    'BSD',
    '',
    '   ',
  ])('rejects %j in both scopes', (id) => {
    expect(isLicenseAllowed(id, 'prod')).toBe(false);
    expect(isLicenseAllowed(id, 'dev')).toBe(false);
  });

  it('rejects non-string licences', () => {
    expect(isLicenseAllowed(undefined, 'prod')).toBe(false);
    expect(isLicenseAllowed(42, 'dev')).toBe(false);
  });

  it('matches identifiers and operators case-insensitively', () => {
    expect(isLicenseAllowed('mit', 'prod')).toBe(true);
    expect(isLicenseAllowed('apache-2.0 or gpl-3.0', 'prod')).toBe(true);
  });

  it('OR passes when any option passes', () => {
    expect(isLicenseAllowed('(MIT OR CC0-1.0)', 'prod')).toBe(true);
    expect(isLicenseAllowed('MIT OR GPL-3.0', 'prod')).toBe(true);
    expect(isLicenseAllowed('GPL-3.0 OR Apache-2.0', 'prod')).toBe(true);
    expect(isLicenseAllowed('GPL-3.0 OR AGPL-3.0', 'prod')).toBe(false);
    expect(isLicenseAllowed('(CC-BY-4.0 OR GPL-3.0)', 'prod')).toBe(false);
    expect(isLicenseAllowed('(CC-BY-4.0 OR GPL-3.0)', 'dev')).toBe(true);
  });

  it('AND needs every part', () => {
    expect(isLicenseAllowed('MIT AND ISC', 'prod')).toBe(true);
    expect(isLicenseAllowed('MIT AND GPL-3.0', 'prod')).toBe(false);
    expect(isLicenseAllowed('(MIT AND BSD-3-Clause) AND Apache-2.0', 'prod')).toBe(true);
  });

  it('AND binds tighter than OR, and parentheses override it', () => {
    // MIT OR (GPL AND ISC) -> true; (MIT OR GPL) AND GPL -> false.
    expect(isLicenseAllowed('MIT OR GPL-3.0 AND ISC', 'prod')).toBe(true);
    expect(isLicenseAllowed('GPL-3.0 AND ISC OR MIT', 'prod')).toBe(true);
    expect(isLicenseAllowed('(MIT OR GPL-3.0) AND GPL-3.0', 'prod')).toBe(false);
    expect(isLicenseAllowed('(MIT OR GPL-3.0) AND (ISC OR AGPL-3.0)', 'prod')).toBe(true);
    expect(isLicenseAllowed('((MIT))', 'prod')).toBe(true);
  });

  it('fails closed on WITH exceptions', () => {
    expect(isLicenseAllowed('Apache-2.0 WITH LLVM-exception', 'prod')).toBe(false);
    expect(isLicenseAllowed('GPL-2.0-only WITH Classpath-exception-2.0', 'dev')).toBe(false);
    expect(isLicenseAllowed('MIT OR (GPL-2.0-only WITH Classpath-exception-2.0)', 'prod')).toBe(true);
  });

  it.each(['(MIT', 'MIT)', 'MIT OR', 'OR MIT', 'MIT AND', '()', 'MIT ISC', 'MIT OR (ISC', 'MIT WITH', '(MIT OR ISC))'])('rejects the malformed expression %j', (expr) => {
    expect(isLicenseAllowed(expr, 'prod')).toBe(false);
    expect(isLicenseAllowed(expr, 'dev')).toBe(false);
  });

  it('throws on an unknown scope', () => {
    expect(() => isLicenseAllowed('MIT', 'test')).toThrow(/unknown scope/);
  });
});

describe('auditLicenses', () => {
  it('flags GPL-3.0 in production', () => {
    const prod = list(['left-pad-synthetic', '1.0.0', 'MIT'], ['copyleft-synthetic', '2.1.0', 'GPL-3.0']);
    const result = auditLicenses(prod, prod);
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([{ name: 'copyleft-synthetic', version: '2.1.0', license: 'GPL-3.0', scope: 'prod' }]);
  });

  it("accepts '(MIT OR CC0-1.0)'", () => {
    const prod = list(['dual-synthetic', '3.0.0', '(MIT OR CC0-1.0)']);
    expect(auditLicenses(prod, prod)).toEqual({ ok: true, violations: [] });
  });

  it('allows CC-BY-4.0 in dev but not in prod', () => {
    const devOnly = list(['axe-synthetic', '4.0.0', 'CC-BY-4.0']);
    expect(auditLicenses(list(['react-synthetic', '19.0.0', 'MIT']), { ...list(['react-synthetic', '19.0.0', 'MIT']), ...devOnly }).ok).toBe(true);
    const inProd = auditLicenses(devOnly, devOnly);
    expect(inProd.ok).toBe(false);
    expect(inProd.violations).toEqual([{ name: 'axe-synthetic', version: '4.0.0', license: 'CC-BY-4.0', scope: 'prod' }]);
  });

  it('flags UNKNOWN in dev', () => {
    const result = auditLicenses(list(['ok-synthetic', '1.0.0', 'ISC']), list(['ok-synthetic', '1.0.0', 'ISC'], ['mystery-synthetic', '0.0.1', 'UNKNOWN']));
    expect(result.violations).toEqual([{ name: 'mystery-synthetic', version: '0.0.1', license: 'UNKNOWN', scope: 'dev' }]);
  });

  it('reports a production violation once even though the dev list repeats it', () => {
    const prod = list(['copyleft-synthetic', '1.0.0', 'AGPL-3.0']);
    expect(auditLicenses(prod, prod).violations).toHaveLength(1);
  });

  it('reports every version of a multi-version package and sorts production first', () => {
    const prod = { 'GPL-2.0': [{ name: 'zeta-synthetic', versions: ['1.0.0', '2.0.0'], paths: [], license: 'GPL-2.0' }] };
    const dev = { ...prod, SSPL: [{ name: 'alpha-synthetic', versions: ['1.0.0'], paths: [], license: 'SSPL' }] };
    const result = auditLicenses(prod, dev);
    expect(result.violations.map((v) => `${v.scope}:${v.name}@${v.version}`)).toEqual(['prod:zeta-synthetic@1.0.0', 'prod:zeta-synthetic@2.0.0', 'dev:alpha-synthetic@1.0.0']);
  });

  it('uses the object key when an entry has no license field', () => {
    const prod = { 'BUSL-1.1': [{ name: 'bsl-synthetic', versions: ['1.0.0'], paths: [] }] };
    expect(auditLicenses(prod, prod).violations[0]).toMatchObject({ license: 'BUSL-1.1', scope: 'prod' });
  });

  it('rejects input that is not the pnpm shape', () => {
    expect(() => flattenLicenseList([])).toThrow(TypeError);
    expect(() => flattenLicenseList({ MIT: {} })).toThrow(TypeError);
    expect(() => flattenLicenseList({ MIT: [{ versions: ['1.0.0'] }] })).toThrow(TypeError);
  });
});

describe('listLicenses', () => {
  it('always passes -r (without it pnpm prints {} at the root) and --prod only for production', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const exec = (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      return '{"MIT":[]}';
    };
    await listLicenses('/synthetic-root', { prod: true }, exec);
    await listLicenses('/synthetic-root', { prod: false }, exec);
    expect(calls[0]).toEqual({ cmd: 'npx', args: ['-y', 'pnpm@12.26.0', '-r', 'licenses', 'list', '--prod', '--json'] });
    expect(calls[1]).toEqual({ cmd: 'npx', args: ['-y', 'pnpm@12.26.0', '-r', 'licenses', 'list', '--json'] });
  });

  it('parses JSON that follows other output', () => {
    expect(parseLicenseOutput('npm warn something\n{"MIT":[]}')).toEqual({ MIT: [] });
    expect(() => parseLicenseOutput('no json here')).toThrow(/no JSON/);
  });
});

describe('check-licenses CLI', () => {
  it('exits 0 for an allowed tree', () => {
    const prod = list(['hono-synthetic', '4.0.0', 'MIT'], ['split-synthetic', '4.2.0', 'ISC']);
    const r = runCli(prod, { ...prod, ...list(['axe-synthetic', '4.0.0', 'CC-BY-4.0']) });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/check-licenses: ok/);
  });

  it('exits 1 for a fixture containing GPL-3.0 and names the package', () => {
    const prod = list(['hono-synthetic', '4.0.0', 'MIT'], ['copyleft-synthetic', '2.1.0', 'GPL-3.0']);
    const r = runCli(prod, prod);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('copyleft-synthetic@2.1.0');
    expect(r.stderr).toContain('GPL-3.0');
  });

  it('exits 1 for an empty production list (pnpm licenses list without -r)', () => {
    const r = runCli({}, list(['hono-synthetic', '4.0.0', 'MIT']));
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/empty/);
  });

  it('exits 1 for malformed input', () => {
    const r = runCli([], {});
    expect(r.status).toBe(1);
  });
});
