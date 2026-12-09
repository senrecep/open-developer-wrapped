// Logging hygiene (plan §11, report §11.6). Two checks on top of logger.test.ts:
// 1. Redaction: a log line built from the sensitive names (token, access_token, refresh_token, code, password,
//    email, cookie), as merge-object keys, `name=value` text and interpolated values, carries none of their values.
// 2. A repository scan: no logger call in server or package code passes a value read from a variable or property with
//    one of those names (merge object, message or template interpolation). Exceptions: an error's own `code`
//    (`err.code`, an error class such as SQLITE_BUSY, not an OAuth code) and a plain field read off such a name
//    (`setupToken.path`, the file the token was written to).
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const LOG_METHODS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
/** `logger`, `this.logger`, `deps.log`, `sdkLogger`, `o.logger`… */
const LOGGER_RECEIVER = /(?:^|\.)(?:[A-Za-z]*[lL]ogger|log)$/;
const FORBIDDEN = /^(?:.*token|code|password|.*email|cookies?|.*cookie)$/;
/** Receivers whose `.code` is an error code, not a secret. */
const ERROR_RECEIVER = /^(?:err|error|e|cause|failure)$/;

const normalise = (name: string) => name.replace(/[_-]/g, '').toLowerCase();
const forbiddenName = (name: string) => FORBIDDEN.test(normalise(name));

/** `a.b.c`: identifiers and property reads only. */
function isPlainChain(node: ts.Node): boolean {
  return ts.isIdentifier(node) || node.kind === ts.SyntaxKind.ThisKeyword || (ts.isPropertyAccessExpression(node) && isPlainChain(node.expression));
}

function isErrorCode(node: ts.Node): boolean {
  return ts.isPropertyAccessExpression(node) && node.name.text === 'code' && ts.isIdentifier(node.expression) && ERROR_RECEIVER.test(node.expression.text);
}

/** Names of forbidden values one logger call reads, with their line numbers. */
function violationsIn(source: ts.SourceFile): string[] {
  const out: string[] = [];
  const line = (n: ts.Node) => source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1;
  const inspect = (node: ts.Node): void => {
    if (isErrorCode(node)) return;
    // `deps.setupToken.path` reads a harmless field of an object with a sensitive name, not the object itself.
    if (ts.isPropertyAccessExpression(node) && !forbiddenName(node.name.text) && isPlainChain(node.expression)) return;
    if (ts.isPropertyAssignment(node)) {
      // `{ code: err.code }` is fine; `{ token: x }` is not, whatever `x` is.
      const key = node.name.getText(source).replace(/['"]/g, '');
      if (forbiddenName(key) && !isErrorCode(node.initializer)) out.push(`${line(node)}: key ${key}`);
      inspect(node.initializer);
      return;
    }
    if (ts.isShorthandPropertyAssignment(node) && forbiddenName(node.name.text)) out.push(`${line(node)}: ${node.name.text}`);
    else if (ts.isPropertyAccessExpression(node) && forbiddenName(node.name.text)) out.push(`${line(node)}: .${node.name.text}`);
    else if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && forbiddenName(node.argumentExpression.text)) out.push(`${line(node)}: ['${node.argumentExpression.text}']`);
    else if (ts.isIdentifier(node) && forbiddenName(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) out.push(`${line(node)}: ${node.text}`);
    ts.forEachChild(node, inspect);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && LOG_METHODS.has(node.expression.name.text)) {
      const receiver = node.expression.expression.getText(source).replace(/\?$/, '');
      if (LOGGER_RECEIVER.test(receiver)) for (const arg of node.arguments) inspect(arg);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!['node_modules', 'dist', 'test-support', 'fixtures', 'e2e'].includes(e.name)) sourceFiles(join(dir, e.name), out);
    } else if (/\.(?:ts|tsx|mts)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) {
      out.push(join(dir, e.name));
    }
  }
  return out;
}

const parse = (name: string, text: string) => ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

describe('logger call scan', () => {
  it('flags every way a forbidden value can reach a logger call', () => {
    const bad = [
      'logger.info({ token }, "x")',
      'logger.info({ accessToken: t }, "x")',
      'this.logger.warn({ refresh_token: r }, "x")',
      'deps.log.error(`failed for ${user.email}`)',
      'logger.debug({ value: req.cookie }, "x")',
      'sdkLogger.info({ v: body["password"] }, "x")',
      'logger.info({ c: params.code }, "oauth")',
      'logger.info("code %s", code)',
      'o.logger?.warn({ code: query.code }, "x")',
      'logger.info({ v: deps.setupToken }, "x")',
    ];
    for (const snippet of bad) expect(violationsIn(parse('bad.ts', snippet)), snippet).not.toEqual([]);
    const fine = [
      'logger.info({ event: "token.refreshed", connectionId }, "token refreshed")',
      'logger.warn({ event: "x", code: err.code }, err.message)',
      'logger.error({ err }, "failed")',
      'other.info({ token })', // not a logger
      'logger.warn({ path: deps.setupToken.path }, "setup token written")',
    ];
    for (const snippet of fine) expect(violationsIn(parse('fine.ts', snippet)), snippet).toEqual([]);
  });

  it('finds no logger call in server or package code that passes a token, code, password, email or cookie', () => {
    const roots = [join(ROOT, 'apps/server/src'), ...readdirSync(join(ROOT, 'packages')).map((p) => join(ROOT, 'packages', p, 'src'))];
    const files = roots.flatMap((r) => {
      try {
        return sourceFiles(r);
      } catch {
        return [];
      }
    });
    expect(files.length).toBeGreaterThan(100);
    const found: string[] = [];
    for (const file of files) {
      for (const v of violationsIn(parse(file, readFileSync(file, 'utf8')))) found.push(`${relative(ROOT, file)}:${v}`);
    }
    expect(found).toEqual([]);
  });
});

describe('log redaction', () => {
  it('writes none of the sensitive values, whether keyed, paired in text or interpolated', () => {
    const lines: string[] = [];
    const logger = createLogger({ level: 'trace', destination: { write: (s: string) => void lines.push(s) } });
    const v = {
      token: 'tok-octocat-1a2b3c4d5e',
      access_token: 'acc-octocat-1a2b3c4d5e',
      refresh_token: 'ref-octocat-1a2b3c4d5e',
      code: 'oauthcode-1a2b3c4d5e',
      password: 'correct horse battery staple',
      email: 'octocat@example.com',
      cookie: 'odw_session=sess-1a2b3c4d5e',
    };
    logger.info({ token: v.token, access_token: v.access_token, refresh_token: v.refresh_token, password: v.password, email: v.email, cookie: v.cookie }, 'merge object');
    logger.info({ nested: { headers: { cookie: v.cookie, authorization: `Bearer ${v.access_token}` } } }, 'nested');
    logger.warn(`callback ?code=${v.code}&state=s1 token=${v.token} access_token=${v.access_token} refresh_token=${v.refresh_token} password=${v.password}`);
    logger.error('signed in as %s with cookie %s', v.email, v.cookie);
    logger.child({ email: v.email, token: v.token }).info('child bindings');
    const text = lines.join('');
    expect(lines).toHaveLength(5);
    for (const [name, value] of Object.entries(v)) expect(text, name).not.toContain(value);
    expect(text).not.toContain('octocat');
  });
});
