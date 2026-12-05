#!/usr/bin/env node
// Fails when a provider credential variable named in .env.example is non-empty in the environment.
// GitHub Actions' own GITHUB_* variables (GITHUB_TOKEN, GITHUB_ACTOR, ...) are not ODW credentials and are ignored.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PROVIDER_VAR = /^(?:ODW_)?(?:GITHUB|BITBUCKET|GITLAB)_[A-Z0-9_]+$/;

/** Variable names assigned (also in commented-out form) in an env example file that look like provider credentials. */
export function credentialNames(text) {
  const names = new Set();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*#?\s*([A-Z][A-Z0-9_]*)=/.exec(line);
    if (!m) continue;
    const name = m[1];
    if (!PROVIDER_VAR.test(name)) continue;
    if (name.startsWith("GITHUB_")) continue; // reserved by GitHub Actions
    names.add(name);
  }
  return [...names].sort();
}

/** Names from `names` that hold a non-empty value in `env`. */
export function leakedNames(names, env) {
  return names.filter((n) => (env[n] ?? "").trim() !== "");
}

export function run(root, env) {
  const names = credentialNames(readFileSync(resolve(root, ".env.example"), "utf8"));
  const leaked = leakedNames(names, env);
  if (leaked.length > 0) {
    // Names only, never values.
    console.error(`ci-credential-guard: non-empty provider credential variable(s): ${leaked.join(", ")}`);
    return 1;
  }
  console.log(`ci-credential-guard: ok (${names.length} variable names checked)`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exit(run(process.env.ODW_GUARD_ROOT ?? process.cwd(), process.env));
}
