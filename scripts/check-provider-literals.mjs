#!/usr/bin/env node
// R12: provider id string literals ("github" | "bitbucket" | "gitlab") may appear in .ts/.tsx source only in
// packages/provider-*, apps/server/src/providers.ts and apps/web/src/capability-presentation/.
// Test files are checked too; files under a `fixtures/` folder are allowed.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { lineOf, parse, visit, walk } from "./lib/walk.mjs";

// A string literal or a template literal without substitutions whose whole value is a provider id.
const PROVIDER_IDS = new Set(["github", "bitbucket", "gitlab"]);
const SCAN_ROOTS = ["apps", "packages"];
const ALLOWED = [
  /^packages\/provider-[^/]+\//,
  /^apps\/server\/src\/providers\.ts$/,
  /^apps\/web\/src\/capability-presentation\//,
  /(^|\/)fixtures\//,
];

export function findViolations(root) {
  const violations = [];
  for (const base of SCAN_ROOTS) {
    for (const rel of walk(root, resolve(root, base))) {
      if (!/\.(ts|tsx)$/.test(rel) || rel.endsWith(".d.ts")) continue;
      if (ALLOWED.some((re) => re.test(rel))) continue;
      const sf = parse(root, rel);
      visit(sf, (node) => {
        if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && PROVIDER_IDS.has(node.text)) {
          violations.push({ file: rel, line: lineOf(sf, node), literal: node.text });
        }
      });
    }
  }
  return violations;
}

export function run(root) {
  const v = findViolations(root);
  for (const x of v) console.error(`${x.file}:${x.line}: provider literal "${x.literal}" outside the allowed provider locations (R12)`);
  if (v.length > 0) return 1;
  console.log("check-provider-literals: ok");
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(run(process.env.ODW_GUARD_ROOT ?? process.cwd()));
}
