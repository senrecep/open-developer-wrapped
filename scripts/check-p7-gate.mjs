#!/usr/bin/env node
// P7 abstraction gate (report §16, row "P7"). Phase 7 adds GitLab and GitHub Enterprise Server without touching the
// core: if the provider contract really abstracts providers, a new provider needs no change in analytics, domain,
// reports, db, sync, provider-sdk, another provider, or the web app outside capability-presentation.
//
// Changed paths are `git diff --name-only --no-renames <base>..<head>`: the committed P7 range only, both sides of a
// rename (a rename is reported as a deletion plus an addition). The range is pinned at both ends, so neither later
// commits nor uncommitted changes affect the result and the check does not go stale.
//
// Forbidden (everything else is allowed: root configs, docs, fixtures, scripts, docker, apps/web outside src):
//   - packages/<name>/** for any <name> other than provider-gitlab and provider-github;
//   - apps/web/src/** outside apps/web/src/capability-presentation/;
//   - apps/server/src/** source other than providers.ts, config.ts and bootstrap.ts. Test paths (`*.test.ts`,
//     sync-e2e/, read-e2e/, test-support/) are allowed; they mirror the exclude list of apps/server/tsconfig.json;
//   - the guard scripts, which may not be loosened.
//
//   node scripts/check-p7-gate.mjs
//     base: $ODW_P7_BASE, default b758eaa, the last commit before P7
//     head: $ODW_P7_HEAD, default 1b7021a, the last P7 commit
//
// Exit codes: 0 no violation, 1 violations (printed as `path: rule`), 2 base or head cannot be resolved or git failed.
// This gate is a historical check of the P7 range and deliberately not part of CI (CI clones may be shallow and lack
// both commits).
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const DEFAULT_P7_BASE = "b758eaa";
export const DEFAULT_P7_HEAD = "1b7021a";

/** Packages P7 may change. Every other `packages/<name>/` is core or another provider. */
const ALLOWED_PACKAGES = new Set(["provider-gitlab", "provider-github"]);
/** The only non-test server sources P7 may change: provider wiring, env parsing, registry clients. */
const ALLOWED_SERVER_SOURCES = new Set(["providers.ts", "config.ts", "bootstrap.ts"]);
/** Server test-only directories (apps/server/tsconfig.json `exclude`). */
const SERVER_TEST_DIRS = ["sync-e2e/", "read-e2e/", "test-support/"];
/** Guards that enforce R10, R12, the CI credential rule and the fixture deny-list. P7 may not loosen them. */
const GUARD_SCRIPTS = new Set([
  "scripts/check-provider-literals.mjs",
  "scripts/check-no-fetch.mjs",
  "scripts/ci-credential-guard.mjs",
  "scripts/check-fixtures.mjs",
]);

const WEB_SRC = "apps/web/src/";
const WEB_ALLOWED = "apps/web/src/capability-presentation/";
const SERVER_SRC = "apps/server/src/";

/**
 * Normalises a repository-relative path: backslashes become `/`, and leading `./` and `/` are dropped.
 * @param {string} path
 * @returns {string}
 */
export function normalizeP7Path(path) {
  let p = String(path).replace(/\\/g, "/");
  for (;;) {
    if (p.startsWith("./")) p = p.slice(2);
    else if (p.startsWith("/")) p = p.slice(1);
    else break;
  }
  return p;
}

/**
 * Classifies one changed path against the P7 gate.
 * @param {string} path repository-relative POSIX path, as git prints it
 * @returns {{ ok: boolean, rule: string }}
 */
export function classifyP7Path(path) {
  const p = normalizeP7Path(path);

  if (p.startsWith("packages/")) {
    const rest = p.slice("packages/".length);
    const slash = rest.indexOf("/");
    // A file directly in packages/ belongs to no package.
    if (slash === -1) return { ok: true, rule: "outside-packages" };
    const name = rest.slice(0, slash);
    if (ALLOWED_PACKAGES.has(name)) return { ok: true, rule: `allowed-package:${name}` };
    return { ok: false, rule: `forbidden-package:${name}` };
  }

  if (p.startsWith(WEB_SRC)) {
    if (p.startsWith(WEB_ALLOWED)) return { ok: true, rule: "web-capability-presentation" };
    return { ok: false, rule: "forbidden-web-src" };
  }

  if (p.startsWith(SERVER_SRC)) {
    const rel = p.slice(SERVER_SRC.length);
    if (rel.endsWith(".test.ts")) return { ok: true, rule: "server-test" };
    if (SERVER_TEST_DIRS.some((d) => rel.startsWith(d))) return { ok: true, rule: "server-test" };
    if (ALLOWED_SERVER_SOURCES.has(rel)) return { ok: true, rule: "server-allowed-source" };
    return { ok: false, rule: "forbidden-server-source" };
  }

  if (GUARD_SCRIPTS.has(p)) return { ok: false, rule: "forbidden-guard-script" };

  return { ok: true, rule: "allowed" };
}

/**
 * Evaluates a list of changed paths. Duplicates and empty entries are ignored; violations are sorted by path.
 * @param {Iterable<string>} paths
 * @returns {{ violations: Array<{ path: string, rule: string }> }}
 */
export function evaluateP7Gate(paths) {
  const seen = new Set();
  const violations = [];
  for (const raw of paths) {
    const path = normalizeP7Path(raw);
    if (path === "" || seen.has(path)) continue;
    seen.add(path);
    const { ok, rule } = classifyP7Path(path);
    if (!ok) violations.push({ path, rule });
  }
  violations.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { violations };
}

/**
 * Splits NUL-terminated `git -z` output into paths.
 * @param {string} out
 * @returns {string[]}
 */
export function parseNulList(out) {
  return out.split("\0").filter((s) => s !== "");
}

/**
 * A base revision that git cannot mistake for an option.
 * @param {string} base
 * @returns {boolean}
 */
export function isSafeRevision(base) {
  return base !== "" && !base.startsWith("-") && !/[\s\0]/.test(base);
}

/**
 * The `git diff` arguments that list the paths changed in the committed range `base..head`, NUL-terminated.
 * @param {string} base
 * @param {string} head
 * @returns {string[]}
 */
export function rangeDiffArgs(base, head) {
  return ["diff", "--name-only", "--no-renames", "-z", `${base}..${head}`, "--"];
}

class GateError extends Error {}

function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new GateError(`git could not be run: ${r.error.message}`);
  if (r.status !== 0) throw new GateError(`git ${args[0]} failed: ${(r.stderr ?? "").trim() || `exit ${r.status}`}`);
  return r.stdout;
}

/**
 * Lists the paths changed in the committed range `base..head`, relative to the repository top level.
 * @param {string} base
 * @param {string} head
 * @param {string} [cwd]
 * @returns {string[]}
 */
export function changedPaths(base, head, cwd = process.cwd()) {
  const top = git(["rev-parse", "--show-toplevel"], cwd).trim();
  return [...new Set(parseNulList(git(rangeDiffArgs(base, head), top)))].sort();
}

function commitExists(rev, cwd) {
  const probe = spawnSync("git", ["cat-file", "-e", `${rev}^{commit}`], { cwd, encoding: "utf8" });
  return !probe.error && probe.status === 0;
}

/**
 * Runs the gate and returns the process exit code.
 * @param {{ base?: string, head?: string, cwd?: string }} [o]
 * @returns {number}
 */
export function run(o = {}) {
  const base = o.base ?? DEFAULT_P7_BASE;
  const head = o.head ?? DEFAULT_P7_HEAD;
  const cwd = o.cwd ?? process.cwd();
  if (!isSafeRevision(base)) {
    console.error(`check-p7-gate: invalid base revision ${JSON.stringify(base)}`);
    return 2;
  }
  if (!isSafeRevision(head)) {
    console.error(`check-p7-gate: invalid head revision ${JSON.stringify(head)}`);
    return 2;
  }
  if (!commitExists(base, cwd)) {
    console.error(
      `check-p7-gate: base commit ${base} not found (set ODW_P7_BASE to the last commit before P7; a shallow clone may lack it)`,
    );
    return 2;
  }
  if (!commitExists(head, cwd)) {
    console.error(
      `check-p7-gate: head commit ${head} not found (set ODW_P7_HEAD to the last P7 commit; a shallow clone may lack it)`,
    );
    return 2;
  }
  let paths;
  try {
    paths = changedPaths(base, head, cwd);
  } catch (e) {
    console.error(`check-p7-gate: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const { violations } = evaluateP7Gate(paths);
  if (violations.length > 0) {
    for (const v of violations) console.error(`${v.path}: ${v.rule}`);
    console.error(`check-p7-gate: ${violations.length} violation(s) in ${paths.length} changed path(s) in ${base}..${head}`);
    return 1;
  }
  console.log(`check-p7-gate: ok (${paths.length} changed path(s) in ${base}..${head}, 0 violations)`);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const envBase = process.env.ODW_P7_BASE;
  const envHead = process.env.ODW_P7_HEAD;
  process.exit(
    run({
      base: envBase !== undefined && envBase !== "" ? envBase : DEFAULT_P7_BASE,
      head: envHead !== undefined && envHead !== "" ? envHead : DEFAULT_P7_HEAD,
    }),
  );
}
