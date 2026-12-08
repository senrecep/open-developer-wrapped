// Environment contract consistency (P6): every variable the server reads in apps/server/src/config.ts is documented in
// the docs/env-reference.md table and listed in .env.example, and every ODW_/APP_ name in .env.example is either read
// by the server or documented as compose-only or reserved. A variable added to config.ts without docs, or a stale
// name left in .env.example, fails here.
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { LOGIN_PROVIDER_IDS, loginProviderEnvName, PROVIDER_LOADERS, providerEnvName, SELF_MANAGED_CAPABLE } from '../apps/server/src/providers.js';

const root = new URL('../', import.meta.url);
const read = (rel: string) => readFileSync(new URL(rel, root), 'utf8');

const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

/**
 * Names config.ts reads: keys of the zod object schemas it parses the environment with (`z.object({ ODW_X: ... })`),
 * `env['X']` / `env["X"]` element access and `env.X` property access (also on `process.env`).
 */
function envNamesReadIn(source: string): Set<string> {
  const sf = ts.createSourceFile('config.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const names = new Set<string>();
  const isEnvObject = (e: ts.Expression) =>
    (ts.isIdentifier(e) && e.text === 'env') || (ts.isPropertyAccessExpression(e) && e.name.text === 'env' && ts.isIdentifier(e.expression) && e.expression.text === 'process');
  const visit = (node: ts.Node) => {
    if (ts.isElementAccessExpression(node) && isEnvObject(node.expression) && ts.isStringLiteralLike(node.argumentExpression) && ENV_NAME.test(node.argumentExpression.text)) {
      names.add(node.argumentExpression.text);
    } else if (ts.isPropertyAccessExpression(node) && isEnvObject(node.expression) && ENV_NAME.test(node.name.text)) {
      names.add(node.name.text);
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'object' &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'z'
    ) {
      const arg = node.arguments[0];
      if (arg !== undefined && ts.isObjectLiteralExpression(arg)) {
        for (const prop of arg.properties) {
          const name = prop.name;
          const text = name === undefined ? undefined : ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined;
          if (text !== undefined && ENV_NAME.test(text)) names.add(text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/** First-column cells of every Markdown table row: backticked names -> the whole row text. */
function documentedNames(markdown: string): Map<string, string> {
  const rows = new Map<string, string>();
  for (const line of markdown.split('\n')) {
    if (!line.startsWith('|')) continue;
    const first = line.split('|')[1] ?? '';
    for (const m of first.matchAll(/`([A-Z][A-Z0-9_]*)`/g)) rows.set(m[1] as string, line);
  }
  return rows;
}

/** Uncommented `NAME=` lines of an env file. */
function exampleNames(text: string): Set<string> {
  return new Set([...text.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1] as string));
}

const configNames = envNamesReadIn(read('apps/server/src/config.ts'));
// config.ts reads ODW_<ID>_CLIENT_ID / _SECRET for every known provider, and ODW_<ID>_BASE_URL and
// ODW_<ID>_EXTRA_BASE_URLS (P8-A31) for the self-managed-capable ones, through providerClientsFromEnv (providers.ts).
const providerNames = Object.keys(PROVIDER_LOADERS).flatMap((id) => [
  providerEnvName(id, 'CLIENT_ID'),
  providerEnvName(id, 'CLIENT_SECRET'),
  ...(SELF_MANAGED_CAPABLE.has(id) ? [providerEnvName(id, 'BASE_URL'), providerEnvName(id, 'EXTRA_BASE_URLS')] : []),
]);
// ...and ODW_<ID>_LOGIN_CLIENT_ID / _SECRET for the OAuth sign-in providers, through loginProvidersFromEnv (P1.5-e).
const loginNames = LOGIN_PROVIDER_IDS.flatMap((id) => [loginProviderEnvName(id, 'LOGIN_CLIENT_ID'), loginProviderEnvName(id, 'LOGIN_CLIENT_SECRET')]);
const readNames = new Set([...configNames, ...providerNames, ...loginNames]);
const docs = documentedNames(read('docs/env-reference.md'));
const example = exampleNames(read('.env.example'));

describe('envNamesReadIn', () => {
  it('finds schema keys, element access and property access, and ignores other identifiers', () => {
    const names = envNamesReadIn(
      "const s = z.object({ ODW_A: x, 'ODW_B': y, lower: z }); const a = env['ODW_C']; const b = env.ODW_D; const c = process.env.ODW_E; const d = other['ODW_F']; const e = env[key];",
    );
    expect([...names].sort()).toEqual(['ODW_A', 'ODW_B', 'ODW_C', 'ODW_D', 'ODW_E']);
  });
});

describe('environment contract (config.ts, docs/env-reference.md, .env.example)', () => {
  it('extracts a plausible set from config.ts', () => {
    for (const name of ['ODW_PUBLIC_URL', 'PORT', 'ODW_DATA_DIR', 'APP_ENCRYPTION_KEY', 'SESSION_SECRET']) expect(configNames, name).toContain(name);
    expect(providerNames.length).toBeGreaterThan(0);
    expect(providerNames.filter((n) => n.endsWith('_BASE_URL') && !n.endsWith('_EXTRA_BASE_URL'))).toHaveLength(SELF_MANAGED_CAPABLE.size);
    expect(providerNames.filter((n) => n.endsWith('_EXTRA_BASE_URLS'))).toHaveLength(SELF_MANAGED_CAPABLE.size);
  });

  it.each([...readNames].sort())('%s is documented in the env-reference table', (name) => {
    expect(docs.has(name), `${name} has no row in docs/env-reference.md`).toBe(true);
  });

  it.each([...readNames].sort())('%s is listed in .env.example', (name) => {
    expect(example.has(name), `${name}= is missing from .env.example`).toBe(true);
  });

  it.each([...example].sort())('.env.example name %s is documented in the env-reference table', (name) => {
    expect(docs.has(name), `${name} has no row in docs/env-reference.md`).toBe(true);
  });

  it.each([...example].filter((n) => /^(ODW|APP)_/.test(n)).sort())('.env.example name %s is read by the server or documented as compose-only or reserved', (name) => {
    const row = docs.get(name) ?? '';
    const accounted = readNames.has(name) || /compose[ -]only|reserved/i.test(row);
    expect(accounted, `${name} is in .env.example but config.ts does not read it and docs/env-reference.md does not mark it compose-only or reserved`).toBe(true);
  });
});
