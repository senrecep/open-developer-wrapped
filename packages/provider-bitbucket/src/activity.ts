// Pull request activity -> reviews and merge instant. Bitbucket has no review objects: approvals and change requests
// are activity entries, and a participant's `approved` flag can outlive its activity entry (e.g. a trimmed log).
import { available, unavailable, type InstantUtc } from '@odw/domain';
import { contributor, externalUserIdOf, instant } from './mappers.js';
import type { BbActivity, BbPullRequest } from './schemas.js';
import type { ReviewDTO } from './sdk-seam.js';

/** The first `update.state === 'MERGED'` entry's date, or undefined. `updated_on` is never used. */
export function mergedAtFromActivity(entries: readonly BbActivity[]): InstantUtc | undefined {
  for (const e of entries) {
    const u = e.update;
    if (u?.state === 'MERGED' && typeof u.date === 'string' && u.date.length > 0) return instant(u.date, 'activity');
  }
  return undefined;
}

function reviewKey(r: ReviewDTO): string {
  const date = r.eventDate.status === 'available' ? r.eventDate.value : '';
  return `${date}\u0000${r.reviewer.externalUserId ?? ''}\u0000${r.state}`;
}

/**
 * Reviews of one pull request: one per approval or change-request activity entry, plus one `approved` review with
 * an unavailable date for each participant flagged `approved` whose approval has no activity entry. Participants
 * who only commented yield nothing. Output is sorted (dated first, oldest first) and de-duplicated.
 */
export function reviewsFrom(entries: readonly BbActivity[], participants: BbPullRequest['participants']): ReviewDTO[] {
  const out: ReviewDTO[] = [];
  const approvedBy = new Set<string>();
  for (const e of entries) {
    if (e.approval !== null && e.approval !== undefined) {
      const reviewer = contributor(e.approval.user);
      if (reviewer.externalUserId !== undefined) approvedBy.add(reviewer.externalUserId);
      out.push({
        reviewer,
        state: 'approved',
        eventDate: typeof e.approval.date === 'string' ? available(instant(e.approval.date, 'approval')) : unavailable('provider_does_not_support'),
      });
    }
    const change = e.changes_requested ?? e.request_changes;
    if (change !== null && change !== undefined) {
      out.push({
        reviewer: contributor(change.user),
        state: 'changes_requested',
        eventDate: typeof change.date === 'string' ? available(instant(change.date, 'changes_requested')) : unavailable('provider_does_not_support'),
      });
    }
  }
  for (const p of participants ?? []) {
    if (p.approved !== true) continue;
    const id = externalUserIdOf(p.user);
    if (id !== undefined && approvedBy.has(id)) continue;
    if (id !== undefined) approvedBy.add(id);
    out.push({ reviewer: contributor(p.user), state: 'approved', eventDate: unavailable('provider_does_not_support') });
  }
  const seen = new Set<string>();
  const unique = out.filter((r) => {
    const k = reviewKey(r);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return unique.sort((a, b) => {
    const da = a.eventDate.status === 'available' ? a.eventDate.value : '￿';
    const db = b.eventDate.status === 'available' ? b.eventDate.value : '￿';
    if (da !== db) return da < db ? -1 : 1;
    const ka = reviewKey(a);
    const kb = reviewKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}
