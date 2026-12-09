#!/usr/bin/env node
// S4: Bitbucket Cloud read-only probes: /2.0/user, /2.0/user/emails, workspaces listing, pullrequests/{selected_user}
// with all states, and commit endpoint behaviour. Needs ODW_SPIKE_BITBUCKET_TOKEN (OAuth access token, Bearer).
// For an API token (Basic auth) also set ODW_SPIKE_BITBUCKET_EMAIL. Optional: --workspace example-org --repo example-repo.
// Usage: node scripts/spikes/s4-bitbucket/run.mjs --workspace example-org --repo example-repo
import { emit, parseArgs, request, requireEnv, tokenKind } from "../lib/common.mjs";

const { flags } = parseArgs();
const { value: token } = requireEnv("ODW_SPIKE_BITBUCKET_TOKEN");
const email = (process.env.ODW_SPIKE_BITBUCKET_EMAIL ?? "").trim();
const auth = email ? `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}` : `Bearer ${token}`;
const headers = { authorization: auth, accept: "application/json" };
const B = "https://api.bitbucket.org/2.0";

const shape = (r) => ({ status: r.status, ms: r.ms, headers: r.headers, error: r.json?.error?.message ?? r.error ?? null });
const keysOf = (o) => (o && typeof o === "object" ? Object.keys(o).sort() : null);

const user = await request(`${B}/user`, { headers });
const emails = await request(`${B}/user/emails`, { headers });
const wsOld = await request(`${B}/workspaces?pagelen=10`, { headers });
const wsNew = await request(`${B}/user/workspaces?pagelen=10`, { headers });
const selected = user.json?.account_id ?? user.json?.uuid ?? null;

const states = ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"];
let prs = null;
if (selected) {
  const q = states.map((s) => `state=${s}`).join("&");
  const r = await request(`${B}/pullrequests/${encodeURIComponent(selected)}?${q}&pagelen=50`, { headers });
  const byState = {};
  for (const p of r.json?.values ?? []) byState[p.state] = (byState[p.state] ?? 0) + 1;
  prs = { ...shape(r), size: r.json?.size ?? null, pagelen: r.json?.pagelen ?? null, hasNext: Boolean(r.json?.next), byState, itemKeys: keysOf(r.json?.values?.[0]) };
}

let commits = null;
if (typeof flags.workspace === "string" && typeof flags.repo === "string") {
  const path = `${B}/repositories/${encodeURIComponent(flags.workspace)}/${encodeURIComponent(flags.repo)}/commits?pagelen=30`;
  const r = await request(path, { headers });
  commits = { ...shape(r), count: r.json?.values?.length ?? null, hasNext: Boolean(r.json?.next), itemKeys: keysOf(r.json?.values?.[0]), authorKeys: keysOf(r.json?.values?.[0]?.author), note: "Commit list is per repository; there is no per-user commit endpoint to compare against (check author.user presence)." };
}

emit(import.meta.url, "S4", {
  token: { kind: tokenKind(token), authScheme: email ? "basic (api token)" : "bearer (oauth)" },
  user: { ...shape(user), keys: keysOf(user.json) },
  emails: { ...shape(emails), count: emails.json?.values?.length ?? null, hasPrimary: (emails.json?.values ?? []).some((e) => e.is_primary), hasConfirmed: (emails.json?.values ?? []).some((e) => e.is_confirmed) },
  workspacesLegacy: { ...shape(wsOld), count: wsOld.json?.values?.length ?? null },
  workspacesUserScoped: { ...shape(wsNew), count: wsNew.json?.values?.length ?? null },
  pullRequestsAllStates: prs,
  commits,
  note: "Whether /workspaces vs /user/workspaces is the supported listing is UNVERIFIED until this runs; OAuth token prefix is taken from the OAuth flow.",
});
