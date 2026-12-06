// The share view of a stored Wrapped (P6, §11.5): an allow-list view model built from the snapshot's own request,
// recomputed as of its `createdAt`. Reads only the database: no engine call, no provider dependency, no outbound I/O.
//
// A share is only built while the snapshot is current: when the recomputed Wrapped no longer matches the stored digest
// the data has changed since the report was made, and the share would show other numbers than the report it belongs
// to. The share carries no free text from the database (no emails, commit messages, pull request titles or
// descriptions): it is composed from counts, ordinals and the names the options reveal (buildShareViewModel).
import { buildShareViewModel, buildWrapped, wrappedDigest, type ShareErrorCode, type ShareOptions, type ShareResponse } from '@odw/reports';
import type { DbExecutor } from '@odw/db';
import { loadSnapshotInputs, primaryDeveloperId, type WrappedBuilder, type WrappedDigester } from './wrapped.js';

export type ShareRead = { status: 'ok'; body: ShareResponse } | { status: ShareErrorCode };

export interface ShareReadDeps {
  /** Defaults to `buildWrapped` from @odw/reports (the staleness recompute). */
  build?: WrappedBuilder;
  /** Defaults to `wrappedDigest` from @odw/reports. */
  digest?: WrappedDigester;
}

/**
 * The share view of one stored Wrapped. `not_found`: no developer profile, no snapshot with this id, or a snapshot
 * that is not a Wrapped. `snapshot_unreadable`: the snapshot cannot be recomputed (see loadSnapshotInputs), or it is
 * dated after `now` (a clock that moved back; its recompute window would not be the one the report was made with).
 * `snapshot_stale`: the recomputed Wrapped differs from the stored digest. Otherwise the share view model and the
 * composer's private details (the private repository names behind each ordinal), built from the same inputs.
 */
export function readShare(db: DbExecutor, reportId: string, options: ShareOptions, now: Date, deps: ShareReadDeps = {}): ShareRead {
  const developerId = primaryDeveloperId(db);
  if (developerId === undefined) return { status: 'not_found' };
  const loaded = loadSnapshotInputs(db, developerId, reportId);
  if (loaded.status === 'missing') return { status: 'not_found' };
  if (loaded.status === 'unreadable') return { status: 'snapshot_unreadable' };
  if (loaded.kind !== 'wrapped') return { status: 'not_found' };
  if (loaded.createdAt.getTime() > now.getTime()) return { status: 'snapshot_unreadable' };
  const { input, params, ctx } = loaded.inputs;
  const build = deps.build ?? buildWrapped;
  const digest = deps.digest ?? wrappedDigest;
  if (digest(build(input, params, ctx)) !== loaded.digest) return { status: 'snapshot_stale' };
  const built = buildShareViewModel(input, params, { displayName: ctx.displayName, kind: 'wrapped' }, options);
  return { status: 'ok', body: { share: built.share, composer: { reportId: loaded.id, ...built.composer } } };
}
