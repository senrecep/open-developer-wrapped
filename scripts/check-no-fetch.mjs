#!/usr/bin/env node
// R10: no reference to the global `fetch` in apps/server/src and packages/* (except packages/provider-sdk/src/http/).
// All outbound HTTP goes through the provider-sdk HttpClient. This is the `no-restricted-globals: fetch` rule from
// report section 15, done with the TypeScript parser and a per-file checker: calls, aliases (`const f = fetch`),
// `globalThis.fetch`, `globalThis["fetch"]` and `const { fetch } = globalThis` are flagged. Member names such as
// `app.fetch`, object keys, type-only uses (`typeof fetch`) and a local binding named `fetch` are not.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { lineOf, parseWithChecker, visit, walk } from "./lib/walk.mjs";

const NAME = "fetch";
const GLOBAL_OBJECTS = new Set(["globalThis", "window", "self", "global"]);
const SCAN_ROOTS = ["apps/server/src", "packages"];
const ALLOWED = [/^packages\/provider-sdk\/src\/http\//];

const isGlobalObject = (e) => ts.isIdentifier(e) && GLOBAL_OBJECTS.has(e.text);
const isNameLiteral = (e) => (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) && e.text === NAME;

function inTypePosition(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isTypeNode(p) && !ts.isExpressionWithTypeArguments(p)) return true;
    if (ts.isStatement(p) || ts.isSourceFile(p)) return false;
  }
  return false;
}

/** True when `node` reads the global fetch. */
function isGlobalFetchUse(node, checker) {
  if (ts.isElementAccessExpression(node)) {
    return isGlobalObject(node.expression) && isNameLiteral(node.argumentExpression);
  }
  if (ts.isBindingElement(node)) {
    // const { fetch } = globalThis  /  const { fetch: f } = globalThis
    const key = node.propertyName ?? node.name;
    if (!ts.isIdentifier(key) || key.text !== NAME) return false;
    const decl = node.parent.parent;
    return ts.isObjectBindingPattern(node.parent) && ts.isVariableDeclaration(decl) && !!decl.initializer && isGlobalObject(decl.initializer);
  }
  if (!ts.isIdentifier(node) || node.text !== NAME) return false;
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return isGlobalObject(parent.expression);
  if (ts.isBindingElement(parent)) return false; // handled on the BindingElement itself
  if (ts.isJsxAttribute(parent) || ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return false;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return false;
  if ((ts.isPropertyAssignment(parent) || ts.isClassElement(parent) || ts.isTypeElement(parent) || ts.isEnumMember(parent)) && parent.name === node) {
    return false;
  }
  if (inTypePosition(node)) return false;
  // With no lib loaded, a name the checker cannot resolve in this file is the global.
  const symbol = ts.isShorthandPropertyAssignment(parent)
    ? checker.getShorthandAssignmentValueSymbol(parent)
    : checker.getSymbolAtLocation(node);
  return symbol === undefined;
}

export function findViolations(root) {
  const violations = [];
  for (const base of SCAN_ROOTS) {
    for (const rel of walk(root, resolve(root, base))) {
      if (!/\.(ts|tsx|mts|js|mjs)$/.test(rel) || rel.endsWith(".d.ts")) continue;
      if (ALLOWED.some((re) => re.test(rel))) continue;
      const { sf, checker } = parseWithChecker(root, rel);
      const lines = new Set();
      visit(sf, (node) => {
        if (isGlobalFetchUse(node, checker)) lines.add(lineOf(sf, node));
      });
      for (const line of [...lines].sort((a, b) => a - b)) violations.push({ file: rel, line });
    }
  }
  return violations;
}

export function run(root) {
  const v = findViolations(root);
  for (const x of v) console.error(`${x.file}:${x.line}: global fetch is forbidden here; use the provider-sdk HttpClient (R10)`);
  if (v.length > 0) return 1;
  console.log("check-no-fetch: ok");
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(run(process.env.ODW_GUARD_ROOT ?? process.cwd()));
}
