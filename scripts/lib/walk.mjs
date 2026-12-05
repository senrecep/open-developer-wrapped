import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ts from "typescript";

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "coverage"]);

/** Recursively lists files under `dir` (POSIX-style paths relative to `root`), skipping build and vendor folders. */
export function walk(root, dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(root, join(dir, e.name), out);
    } else if (e.isFile()) {
      out.push(relative(root, join(dir, e.name)).split(sep).join("/"));
    }
  }
  return out;
}

export function read(root, rel) {
  return readFileSync(join(root, rel), "utf8");
}

/** Parses a source file with the TypeScript compiler, so comments, regex literals and template literals are handled by the real scanner. */
export function parse(root, rel) {
  return ts.createSourceFile(rel, read(root, rel), ts.ScriptTarget.Latest, true, scriptKind(rel));
}

/** Like `parse`, plus a type checker over that single file (no lib, no imports), used to tell local bindings from globals. */
export function parseWithChecker(root, rel) {
  const fileName = join(root, rel);
  const options = {
    noLib: true,
    noResolve: true,
    allowJs: true,
    checkJs: false,
    jsx: ts.JsxEmit.Preserve,
    types: [],
    noEmit: true,
    target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.ESNext,
  };
  const program = ts.createProgram({ rootNames: [fileName], options });
  const sf = program.getSourceFile(fileName);
  if (!sf) throw new Error(`cannot parse ${rel}`);
  return { sf, checker: program.getTypeChecker() };
}

/** 1-based line of a node's first token. */
export function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/** Depth-first visit of every node. */
export function visit(node, fn) {
  fn(node);
  ts.forEachChild(node, (c) => visit(c, fn));
}

function scriptKind(rel) {
  if (rel.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (/\.(js|mjs|cjs)$/.test(rel)) return ts.ScriptKind.JS;
  if (rel.endsWith(".jsx")) return ts.ScriptKind.JSX;
  return ts.ScriptKind.TS;
}
