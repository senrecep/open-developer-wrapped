#!/usr/bin/env node
// S3: gitlab.com user events: pagination (incl. empty page), unauthenticated vs read_user token, and whether
// target_type=MergeRequest events cover MR metrics. Read-only GETs. Needs ODW_SPIKE_GITLAB_TOKEN (scope read_user).
// Usage: node scripts/spikes/s3-gitlab-events/run.mjs octocat [--max-pages 5]
import { emit, parseArgs, readTargets, request, requireEnv, tokenKind } from "../lib/common.mjs";

const args = parseArgs();
const targets = readTargets(import.meta.url, args);
const { value: token } = requireEnv("ODW_SPIKE_GITLAB_TOKEN");
const base = (process.env.ODW_SPIKE_GITLAB_URL ?? "https://gitlab.com").replace(/\/$/, "");
const maxPages = Number(args.flags["max-pages"] ?? 5);

const authed = { authorization: `Bearer ${token}` };

async function walk(userId, headers) {
  const pages = [];
  const types = {};
  const actions = {};
  let mrEvents = 0;
  let page = 1;
  for (; page <= maxPages; page++) {
    const r = await request(`${base}/api/v4/users/${userId}/events?per_page=100&page=${page}`, { headers });
    const items = Array.isArray(r.json) ? r.json : [];
    pages.push({ page, status: r.status, ms: r.ms, items: items.length, nextPage: r.headers["x-next-page"] ?? null, totalPages: r.headers["x-total-pages"] ?? null, total: r.headers["x-total"] ?? null });
    for (const e of items) {
      const t = e.target_type ?? "(none)";
      types[t] = (types[t] ?? 0) + 1;
      actions[e.action_name] = (actions[e.action_name] ?? 0) + 1;
      if (t === "MergeRequest") mrEvents++;
    }
    if (r.status !== 200 || items.length === 0 || !(r.headers["x-next-page"] ?? "")) break;
  }
  // Explicit probe past the end: documents empty-page behaviour (status, body, headers).
  const probe = await request(`${base}/api/v4/users/${userId}/events?per_page=100&page=${page + 1}`, { headers });
  return { pages, targetTypes: types, actionNames: actions, mergeRequestEvents: mrEvents, pastEndProbe: { page: page + 1, status: probe.status, items: Array.isArray(probe.json) ? probe.json.length : null, nextPage: probe.headers["x-next-page"] ?? null } };
}

const perTarget = [];
for (const login of targets) {
  const lookup = await request(`${base}/api/v4/users?username=${encodeURIComponent(login)}`, { headers: authed });
  const user = Array.isArray(lookup.json) ? lookup.json[0] : null;
  if (!user) { perTarget.push({ target: login, lookupStatus: lookup.status, found: false }); continue; }
  const [anon, withToken] = [await walk(user.id, {}), await walk(user.id, authed)];
  perTarget.push({
    target: login,
    found: true,
    unauthenticated: anon,
    readUserToken: withToken,
    // Pass criterion for P3 scope: MergeRequest events with action_name opened/accepted/merged/closed exist.
    mrCoverageHint: withToken.mergeRequestEvents > 0 ? "MergeRequest events present (compare action_name vs MR states in runbook)" : "no MergeRequest events in scanned pages",
  });
}
emit(import.meta.url, "S3", {
  base,
  token: { kind: tokenKind(token) },
  note: "PKCE support and the OAuth token prefix are read from the OAuth app flow, not from this script (runbook S3 manual steps).",
  perTarget,
});
