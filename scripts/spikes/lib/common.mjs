// Shared helpers for the manual P0 spike harnesses. Not imported by app code, not in any CI/test glob.
// Rules: tokens come from env only and are never printed; every provider call is a read-only GET or a GraphQL query.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function requireEnv(...names) {
  for (const n of names) {
    const v = (process.env[n] ?? "").trim();
    if (v) return { name: n, value: v };
  }
  console.error(`Missing token: set ${names.join(" or ")} in the environment (read-only token, see docs/spikes/P0-live-spikes-runbook.md).`);
  process.exit(2);
}

export function parseArgs(argv = process.argv.slice(2)) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split("=", 2);
      if (inline !== undefined) flags[k] = inline;
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
      else flags[k] = true;
    } else positional.push(a);
  }
  return { flags, positional };
}

/** Targets: --targets a,b | positional args | targets.local.txt next to the script (one per line, # comments). */
export function readTargets(importMetaUrl, { flags, positional }, { required = true } = {}) {
  let list = [];
  if (typeof flags.targets === "string") list = flags.targets.split(",");
  else if (positional.length) list = positional;
  else {
    const file = resolve(dirname(fileURLToPath(importMetaUrl)), "targets.local.txt");
    if (existsSync(file)) list = readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#"));
  }
  list = list.map((s) => s.trim()).filter(Boolean);
  if (required && !list.length) {
    console.error("No targets: pass usernames as args (e.g. `octocat`), --targets a,b, or put one per line in targets.local.txt (gitignored).");
    process.exit(2);
  }
  return list;
}

/** Last 12 months window, ISO strings. */
export function lastYear(now = new Date()) {
  const to = now.toISOString();
  const from = new Date(now.getTime() - 365 * 24 * 3600 * 1000).toISOString();
  return { from, to };
}

const SAFE_HEADERS = ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-used", "x-ratelimit-resource", "x-oauth-scopes", "x-accepted-oauth-scopes", "github-authentication-token-expiration", "x-github-request-id", "ratelimit-limit", "ratelimit-remaining", "x-next-page", "x-page", "x-per-page", "x-total", "x-total-pages", "link", "retry-after", "www-authenticate"];

/** Timed request. Never records request headers; response headers are filtered through an allowlist. */
export async function request(url, { method = "GET", headers = {}, body } = {}) {
  const t0 = performance.now();
  let res;
  try {
    res = await fetch(url, { method, headers: { "user-agent": "odw-p0-spike", ...headers }, body });
  } catch (err) {
    return { ok: false, status: 0, error: String(err?.message ?? err).slice(0, 200), ms: Math.round(performance.now() - t0), headers: {}, json: null };
  }
  const text = await res.text();
  const ms = Math.round(performance.now() - t0);
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  const h = {};
  for (const k of SAFE_HEADERS) { const v = res.headers.get(k); if (v !== null) h[k] = v; }
  return { ok: res.ok, status: res.status, ms, headers: h, json, textHead: json ? undefined : text.slice(0, 200) };
}

export async function github(query, variables, token) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return request("https://api.github.com/graphql", { method: "POST", headers, body: JSON.stringify({ query, variables }) });
}

/** Known public token prefixes only; anything else is reported as "other" (never echo token material). */
export function tokenKind(token) {
  const known = ["github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "glpat-", "gloas-", "ATATT", "ATCTT"];
  return known.find((p) => token.startsWith(p)) ?? "other";
}

export function emit(importMetaUrl, spike, result) {
  const out = { spike, at: new Date().toISOString(), ...result };
  const json = JSON.stringify(out, null, 2);
  console.log(json);
  const file = resolve(dirname(fileURLToPath(importMetaUrl)), "results.local.json");
  writeFileSync(file, json + "\n");
  console.error(`Results written to ${file} (gitignored).`);
}
