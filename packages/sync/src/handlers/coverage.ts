// coverage.check: records which known repositories are reachable, excluded or unreachable (§12.6).
import type { HandlerContext, HandlerResult } from './context.js';
import { primarySource, upsertCoverageItem } from '../store.js';

export function coverageCheck(ctx: HandlerContext): Promise<HandlerResult> {
  const { store, conn } = ctx;
  const now = ctx.now();
  const repos = store.all<{
    full_name: string;
    external_repository_id: string;
    access_state: string;
    excluded_by_user: number;
    source_json: string;
  }>(
    'SELECT full_name, external_repository_id, access_state, excluded_by_user, source_json FROM repository WHERE connection_id = ?',
    conn.id,
  );
  store.tx(() => {
    for (const r of repos) {
      const status =
        r.access_state !== 'accessible' ? 'unreachable' : r.excluded_by_user === 1 ? 'excluded' : 'reachable';
      upsertCoverageItem(
        store,
        {
          connectionId: conn.id,
          fullName: r.full_name,
          externalRepositoryId: r.external_repository_id,
          source: primarySource(r.source_json),
          status,
          reason: status === 'unreachable' ? 'not_found_or_no_access' : null,
        },
        now,
      );
    }
  });
  return Promise.resolve('succeeded');
}
