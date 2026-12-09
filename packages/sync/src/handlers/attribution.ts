// Store-wide, order-independent commit attribution (§10.3).
import { chunks, WRITE_CHUNK, type Store } from '../store.js';

/**
 * Observations matching a confirmed alias of the developer and not authored by a bot, one row per SHA. Both
 * conditions hold on the same observation. An account alias matches on the observation's connection
 * (provider, instance) and author user id; an email alias on the normalized author email. Names and co-authors
 * never match.
 */
const QUALIFYING = `
  SELECT o.sha AS sha,
         MAX(CASE WHEN EXISTS (
           SELECT 1 FROM identity_alias a
            WHERE a.developer_id = ? AND a.status = 'confirmed' AND a.kind = 'provider_account'
              AND a.provider = c.provider AND a.instance_base_url = c.instance_base_url
              AND a.external_user_id = o.author_user_id) THEN 1 ELSE 0 END) AS by_account
    FROM commit_observation o
    JOIN provider_connection c ON c.id = o.connection_id
   WHERE (o.author_is_bot IS NULL OR o.author_is_bot <> 1)
     AND EXISTS (
       SELECT 1 FROM identity_alias a
        WHERE a.developer_id = ? AND a.status = 'confirmed' AND (
              (a.kind = 'provider_account' AND a.provider = c.provider AND a.instance_base_url = c.instance_base_url
                 AND a.external_user_id = o.author_user_id)
           OR (a.kind = 'email' AND o.author_email_norm IS NOT NULL AND a.email_norm = o.author_email_norm)))
   GROUP BY o.sha`;

export interface AttributionDelta {
  /** SHAs with a commit_attribution row for the developer after the call (manual rows included). */
  attributed: number;
  /** Non-manual rows deleted because no observation qualifies any more. */
  unattributed: number;
}

/** QUALIFYING restricted to the SHAs of a JSON array parameter. */
const QUALIFYING_IN = QUALIFYING.replace(
  '   GROUP BY o.sha',
  '     AND o.sha IN (SELECT value FROM json_each(?))\n   GROUP BY o.sha',
);

type Path = 'provider_account' | 'email';

/**
 * Recomputes `commit_attribution` for one developer from every stored observation in every repository and
 * connection. A SHA is attributed iff any of its observations qualifies; the path is 'provider_account' when any
 * qualifying observation matched by account, else 'email'. 'manual' rows are never changed or deleted. The result
 * depends only on the stored observations and aliases, not on the order they were written.
 *
 * Only the SHAs whose row has to change are written, at most `WRITE_CHUNK` per transaction, so a developer
 * with thousands of commits never holds the write lock for one long transaction. Each chunk re-reads its SHAs'
 * qualification and rows inside its own transaction: a write another process committed in between (an alias
 * confirmed or rejected) is never overwritten with a stale answer.
 */
export function recomputeAttributionAll(store: Store, developerId: string, now: string): AttributionDelta {
  const want = new Map<string, Path>();
  for (const r of store.all<{ sha: string; by_account: number }>(QUALIFYING, developerId, developerId)) {
    want.set(r.sha, r.by_account === 1 ? 'provider_account' : 'email');
  }
  const changed: string[] = [];
  const have = new Set<string>();
  for (const r of store.all<{ sha: string; attribution_path: string }>(
    'SELECT sha, attribution_path FROM commit_attribution WHERE developer_id = ?',
    developerId,
  )) {
    have.add(r.sha);
    if (r.attribution_path !== 'manual' && want.get(r.sha) !== r.attribution_path) changed.push(r.sha);
  }
  for (const sha of want.keys()) if (!have.has(sha)) changed.push(sha);

  let unattributed = 0;
  for (const shas of chunks(changed, WRITE_CHUNK)) unattributed += store.tx(() => applyChunk(store, developerId, shas, now));
  const attributed =
    store.get<{ n: number }>('SELECT COUNT(*) AS n FROM commit_attribution WHERE developer_id = ?', developerId)?.n ?? 0;
  return { attributed, unattributed };
}

/** Brings the rows of `shas` in line with their current qualification; returns the number of rows deleted. */
function applyChunk(store: Store, developerId: string, shas: string[], now: string): number {
  const json = JSON.stringify(shas);
  const want = new Map<string, Path>();
  for (const r of store.all<{ sha: string; by_account: number }>(QUALIFYING_IN, developerId, developerId, json)) {
    want.set(r.sha, r.by_account === 1 ? 'provider_account' : 'email');
  }
  const have = new Map<string, string>();
  for (const r of store.all<{ sha: string; attribution_path: string }>(
    'SELECT sha, attribution_path FROM commit_attribution WHERE developer_id = ? AND sha IN (SELECT value FROM json_each(?))',
    developerId,
    json,
  )) {
    have.set(r.sha, r.attribution_path);
  }
  let deleted = 0;
  for (const sha of shas) {
    const current = have.get(sha);
    if (current === 'manual') continue;
    const path = want.get(sha);
    if (path === undefined) {
      if (current !== undefined)
        deleted += store.run('DELETE FROM commit_attribution WHERE developer_id = ? AND sha = ?', developerId, sha);
    } else if (current === undefined) {
      store.run(
        `INSERT INTO commit_attribution (developer_id, sha, attribution_path, computed_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (developer_id, sha) DO NOTHING`,
        developerId,
        sha,
        path,
        now,
      );
    } else if (path !== current) {
      store.run(
        'UPDATE commit_attribution SET attribution_path = ?, computed_at = ? WHERE developer_id = ? AND sha = ?',
        path,
        now,
        developerId,
        sha,
      );
    }
  }
  return deleted;
}
