#!/usr/bin/env node
// Production tree check for the server image (P2 prod-tree fix). Runs the same `pnpm deploy --prod` as
// docker/Dockerfile into a temporary directory and asserts the outcome there, before any Docker build:
//
//   1. node_modules/.pnpm holds none of the dev-only packages that scripts/check-image.sh step 6 rejects
//      (tsx, drizzle-kit, esbuild, react, react-dom, scheduler, vitest, vite, typescript, @types/*, undici-types, ...);
//   2. the server and every deployed @odw workspace package carry no src/, *.test.*, tsconfig*.json or *.tsbuildinfo
//      (their package.json `files` decide this, not a prune step);
//   3. the server's dist/main.js and every @odw package's dist/ are present (so an unbuilt workspace cannot pass);
//   4. @odw/db ships its migrations (at least one .sql file and meta/_journal.json);
//   5. the server ships its raster fonts (assets/fonts/*.ttf, OFL.txt and PROVENANCE.md, used by resvg for share-card
//      PNGs) and nothing else under assets/.
//
//   node scripts/check-prod-tree.mjs                 deploy into a temp dir, check, remove it
//   node scripts/check-prod-tree.mjs --tree <dir>     check an existing deploy output (no pnpm call)
//
// Run after the build (`tsc -b` emits every package's dist). Exits 1 and lists every offending path.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PNPM = ["-y", "pnpm@12.26.0"];
export const SERVER_PACKAGE = "@odw/server";

/** Same expression as scripts/check-image.sh step 6, applied to node_modules/.pnpm entry names. */
export const DEV_ONLY_ENTRY =
  /^(@types\+[^@]+|@esbuild\+[^@]+|@esbuild-kit\+[^@]+|@drizzle-team\+brocli|tsx|drizzle-kit|esbuild|get-tsconfig|resolve-pkg-maps|source-map-support|source-map|buffer-from|undici-types|typescript|vitest|vite|react|react-dom|scheduler)@/;

/** node_modules/.pnpm entry names that must not be in a production tree. */
export function devOnlyEntries(entries) {
  return entries.filter((e) => DEV_ONLY_ENTRY.test(e)).sort();
}

/** Vendored OFL fonts the server's PNG renderer loads (apps/server/src/render/card-png.ts). */
export const SERVER_FONT_FILES = Object.freeze([
  "Fraunces-SemiBold.ttf",
  "IBMPlexMono-Medium.ttf",
  "IBMPlexMono-Regular.ttf",
  "IBMPlexMono-SemiBold.ttf",
  "IBMPlexSans-Medium.ttf",
  "IBMPlexSans-Regular.ttf",
  "IBMPlexSans-SemiBold.ttf",
]);

/** True for a file allowed below the server's assets/ folder: fonts/*.ttf plus the font licence and provenance. */
export function isAllowedServerAsset(relPath) {
  return /^fonts\/[A-Za-z0-9-]+\.ttf$/.test(relPath) || relPath === "fonts/OFL.txt" || relPath === "fonts/PROVENANCE.md";
}

function filesBelow(dir, base = dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) filesBelow(full, base, out);
    else out.push(toPosix(relative(base, full)));
  }
  return out;
}

/** Problems with the server's assets/ folder in a deploy tree (missing fonts or files that are not font assets). */
export function serverAssetProblems(tree) {
  const assets = join(tree, "assets");
  if (!existsSync(assets)) return [`${SERVER_PACKAGE}: assets/fonts missing (raster fonts for share-card PNGs)`];
  const problems = [];
  const present = new Set(filesBelow(assets));
  for (const f of [...SERVER_FONT_FILES, "OFL.txt", "PROVENANCE.md"]) {
    if (!present.has(`fonts/${f}`)) problems.push(`${SERVER_PACKAGE}: assets/fonts/${f} missing`);
  }
  for (const f of [...present].sort()) {
    if (!isAllowedServerAsset(f)) problems.push(`${SERVER_PACKAGE}: unexpected asset assets/${f}`);
  }
  return problems;
}

/** True for a path segment or file name that is build input rather than runtime output. */
export function isNonRuntimeName(name, isDirectory) {
  if (isDirectory) return name === "src";
  return /^tsconfig.*\.json$/.test(name) || name.endsWith(".tsbuildinfo") || /\.test\.[^/]+$/.test(name);
}

const toPosix = (p) => p.split(sep).join("/");

/** Non-runtime files and folders below `dir`, skipping nested node_modules (third-party packages are out of scope). */
function nonRuntimeEntries(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === "node_modules") continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (isNonRuntimeName(e.name, true)) out.push(full);
      else nonRuntimeEntries(full, out);
    } else if (isNonRuntimeName(e.name, false)) {
      out.push(full);
    }
  }
  return out;
}

/** Sorted POSIX paths, relative to `dir`, of its non-runtime entries. */
const nonRuntimeIn = (dir) => nonRuntimeEntries(dir).map((p) => toPosix(relative(dir, p))).sort();

/** Real directories of every @odw package in a deploy tree, keyed by package name. */
export function odwPackages(tree) {
  const found = new Map();
  const consider = (scopeDir) => {
    if (!existsSync(scopeDir)) return;
    for (const name of readdirSync(scopeDir)) {
      const full = join(scopeDir, name);
      let real;
      try {
        real = realpathSync(full);
      } catch {
        continue; // dangling link: the Dockerfile removes those; nothing to inspect
      }
      if (!statSync(real).isDirectory()) continue;
      if (!found.has(`@odw/${name}`)) found.set(`@odw/${name}`, real);
    }
  };
  consider(join(tree, "node_modules", "@odw"));
  const store = join(tree, "node_modules", ".pnpm");
  if (existsSync(store)) {
    for (const entry of readdirSync(store)) {
      if (entry.startsWith("@odw+")) consider(join(store, entry, "node_modules", "@odw"));
    }
  }
  return found;
}

/**
 * Inspects a `pnpm deploy` output directory. Returns the problems as human-readable lines (empty means clean).
 */
export function inspectTree(tree) {
  const problems = [];
  const store = join(tree, "node_modules", ".pnpm");
  if (!existsSync(store)) {
    problems.push(`missing node_modules/.pnpm in ${tree} (not a pnpm deploy output)`);
    return problems;
  }
  for (const e of devOnlyEntries(readdirSync(store))) problems.push(`dev-only package in production tree: ${e}`);

  if (!existsSync(join(tree, "dist", "main.js"))) problems.push(`${SERVER_PACKAGE}: dist/main.js missing (build first)`);
  for (const p of nonRuntimeIn(tree)) problems.push(`${SERVER_PACKAGE}: non-runtime file ${p}`);
  problems.push(...serverAssetProblems(tree));

  const packages = odwPackages(tree);
  for (const [name, dir] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
    if (!existsSync(join(dir, "dist"))) problems.push(`${name}: dist/ missing (build first)`);
    for (const p of nonRuntimeIn(dir)) problems.push(`${name}: non-runtime file ${p}`);
  }

  const db = packages.get("@odw/db");
  if (!db) {
    problems.push("@odw/db is not in the production tree");
  } else {
    const migrations = join(db, "migrations");
    const sql = existsSync(migrations) ? readdirSync(migrations).filter((f) => f.endsWith(".sql")) : [];
    if (sql.length === 0) problems.push("@odw/db: migrations/*.sql missing");
    if (!existsSync(join(migrations, "meta", "_journal.json"))) problems.push("@odw/db: migrations/meta/_journal.json missing");
  }
  return problems;
}

/** Runs `pnpm deploy --prod --filter @odw/server <target>` from the workspace root. */
export function deployProdTree(root, target) {
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const r = spawnSync(npx, [...PNPM, "deploy", "--prod", "--filter", SERVER_PACKAGE, target], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, CI: "true" },
  });
  if (r.status !== 0) {
    const tail = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-20).join("\n");
    throw new Error(`pnpm deploy failed (exit ${r.status ?? r.signal}):\n${tail}`);
  }
}

export function parseArgs(argv) {
  const args = { tree: undefined, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tree") {
      const v = argv[++i];
      if (!v) throw new Error("--tree needs a directory");
      args.tree = v;
    } else if (a === "--keep") {
      args.keep = true;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return args;
}

export function run(root, argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(`check-prod-tree: ${err.message}`);
    return 2;
  }
  let tree = args.tree ? resolve(args.tree) : undefined;
  let tmp;
  try {
    if (!tree) {
      tmp = mkdtempSync(join(tmpdir(), "odw-prod-tree-"));
      tree = join(tmp, "server");
      deployProdTree(root, tree);
    } else if (!existsSync(tree) || !lstatSync(tree).isDirectory()) {
      console.error(`check-prod-tree: ${tree} is not a directory`);
      return 2;
    }
    const problems = inspectTree(tree);
    if (problems.length > 0) {
      for (const p of problems) console.error(`  ${p}`);
      console.error(`check-prod-tree: FAIL, ${problems.length} problem(s) in the ${SERVER_PACKAGE} production tree`);
      return 1;
    }
    console.log(`check-prod-tree: ok (${SERVER_PACKAGE} production tree holds dist and production dependencies only)`);
    return 0;
  } catch (err) {
    console.error(`check-prod-tree: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (tmp && !args.keep) rmSync(tmp, { recursive: true, force: true });
    else if (tmp) console.log(`check-prod-tree: kept ${tree}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(run(process.env.ODW_GUARD_ROOT ?? process.cwd(), process.argv.slice(2)));
}
