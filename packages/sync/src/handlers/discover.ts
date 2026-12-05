// connection.discover: viewer emails, capabilities, repository listing (§12.2).
import type { Availability, InstantUtc } from '@odw/domain';
import { normalizeEmail, toInstantUtc, toLocalDate } from '@odw/domain';
import { isProviderFailure, isRetryableProviderError, type ProviderError, type RepositoryDTO } from '@odw/provider-sdk';
import { developerTimeZone, id, recordIssue, resolveIssues, sensitiveSettings, upsertCoverageItem, type Store } from '../store.js';
import { initialRangeStart, localYear, localYearWindow } from '../time.js';
import { calendarYearsDue } from './calendar.js';
import { languagesDue } from './languages.js';
import type { HandlerContext, HandlerResult } from './context.js';

function availCols(a: Availability<boolean>): [string, string | null, number | null] {
  if (a.status === 'available') return ['available', null, a.value ? 1 : 0];
  if (a.status === 'unavailable') return ['unavailable', a.reason, null];
  return ['not_collected', a.reason ?? null, null];
}

export function upsertRepository(ctx: HandlerContext, r: RepositoryDTO, source: string): string {
  const { store, conn } = ctx;
  const now = ctx.now();
  const keepDescription = sensitiveSettings(store).repoDescription === 'store' && r.description !== null;
  const [forkStatus, forkReason, fork] = availCols(r.isFork);
  const [archStatus, archReason, arch] = availCols(r.isArchived);
  const descStatus = keepDescription ? 'available' : 'not_collected';
  const desc = keepDescription ? r.description : null;
  return store.tx(() => {
    let ownerId = store.get<{ id: string }>(
      'SELECT id FROM owner WHERE connection_id = ? AND external_owner_id = ?',
      conn.id,
      r.owner.externalOwnerId,
    )?.id;
    if (ownerId === undefined) {
      ownerId = id(ctx.nowMs());
      store.run(
        'INSERT INTO owner (id, connection_id, external_owner_id, kind, login) VALUES (?, ?, ?, ?, ?)',
        ownerId,
        conn.id,
        r.owner.externalOwnerId,
        r.owner.kind,
        r.owner.login,
      );
    } else {
      store.run('UPDATE owner SET kind = ?, login = ? WHERE id = ?', r.owner.kind, r.owner.login, ownerId);
    }
    const canonCols = [
      r.fullName,
      r.visibility,
      descStatus,
      desc,
      forkStatus,
      forkReason,
      fork,
      archStatus,
      archReason,
      arch,
      r.createdAt ?? null,
      r.updatedAt ?? null,
      r.pushedAt ?? null,
      now,
    ] as const;
    let canonId = store.get<{ id: string }>(
      'SELECT id FROM canonical_repository WHERE provider = ? AND instance_base_url = ? AND external_repository_id = ?',
      conn.provider,
      conn.instanceBaseUrl,
      r.externalRepositoryId,
    )?.id;
    if (canonId === undefined) {
      canonId = id(ctx.nowMs());
      store.run(
        `INSERT INTO canonical_repository (full_name, visibility, description_status, description, is_fork_status,
           is_fork_reason, is_fork, is_archived_status, is_archived_reason, is_archived, provider_created_at,
           provider_updated_at, pushed_at, updated_at, id, provider, instance_base_url, external_repository_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ...canonCols,
        canonId,
        conn.provider,
        conn.instanceBaseUrl,
        r.externalRepositoryId,
      );
    } else {
      store.run(
        `UPDATE canonical_repository SET full_name = ?, visibility = ?, description_status = ?, description = ?,
           is_fork_status = ?, is_fork_reason = ?, is_fork = ?, is_archived_status = ?, is_archived_reason = ?,
           is_archived = ?, provider_created_at = ?, provider_updated_at = ?, pushed_at = ?, updated_at = ?
         WHERE id = ?`,
        ...canonCols,
        canonId,
      );
    }
    const existing = store.get<{ id: string; source_json: string }>(
      'SELECT id, source_json FROM repository WHERE connection_id = ? AND external_repository_id = ?',
      conn.id,
      r.externalRepositoryId,
    );
    if (existing === undefined) {
      const repoId = id(ctx.nowMs());
      store.run(
        `INSERT INTO repository (id, connection_id, external_repository_id, canonical_repository_id, name, full_name,
           web_url, owner_id, default_branch, access_state, last_seen_at, source_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'accessible', ?, ?)`,
        repoId,
        conn.id,
        r.externalRepositoryId,
        canonId,
        r.name,
        r.fullName,
        r.webUrl,
        ownerId,
        r.defaultBranch ?? null,
        now,
        JSON.stringify([source]),
      );
      return repoId;
    }
    const sources = new Set<string>(JSON.parse(existing.source_json) as string[]);
    sources.add(source);
    store.run(
      `UPDATE repository SET name = ?, full_name = ?, web_url = ?, owner_id = ?, default_branch = ?,
         access_state = 'accessible', last_seen_at = ?, source_json = ? WHERE id = ?`,
      r.name,
      r.fullName,
      r.webUrl,
      ownerId,
      r.defaultBranch ?? null,
      now,
      JSON.stringify([...sources].sort()),
      existing.id,
    );
    resolveIssues(
      store,
      {
        connectionId: conn.id,
        repositoryId: existing.id,
        stream: 'repository',
        codes: ['access_lost'],
      },
      now,
    );
    return existing.id;
  });
}

function insertEmailAliases(
  store: Store,
  ctx: HandlerContext,
  emails: Array<{ email: string; verified: boolean }>,
): void {
  const now = ctx.now();
  for (const e of emails) {
    if (!e.verified) continue;
    const norm = normalizeEmail(e.email);
    if (norm === '') continue;
    store.run(
      `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, connection_id, created_at, updated_at)
       VALUES (?, ?, 'email', ?, 'suggested', 'provider_email_api', ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      id(ctx.nowMs()),
      ctx.conn.developerId,
      norm,
      ctx.conn.id,
      now,
      now,
    );
  }
}

const STREAM_CONTRIBUTED = 'contributed_repositories';
const COVERAGE_FORBIDDEN = new Set(['pending_approval', 'sso_required', 'org_policy', 'ip_allowlist']);

/** Auth method whose token reads only its owner's repositories (and public ones). */
const OWNER_SCOPED_AUTH = 'fine_grained_pat';

function coverageReason(e: ProviderError, outsideTokenOwner: boolean): string {
  if (outsideTokenOwner) return 'outside_token_owner';
  return e.kind === 'Forbidden' && COVERAGE_FORBIDDEN.has(e.cause) ? e.cause : 'not_found_or_no_access';
}

/**
 * The contributions window: from 1 January (developer local time) of the earliest year any wanted range covers,
 * the initial range or an earlier `rangeStart` of the connection's repositories, to now.
 */
export function contributedWindow(store: Store, ctx: HandlerContext): { from: InstantUtc; to: InstantUtc } {
  const now = ctx.clockNow();
  const tz = developerTimeZone(store, ctx.conn.developerId);
  let earliest = Date.parse(initialRangeStart(now, tz));
  for (const r of store.all<{ range_start: string }>(
    "SELECT range_start FROM sync_checkpoint WHERE connection_id = ? AND stream = 'commits'",
    ctx.conn.id,
  )) {
    const ms = Date.parse(r.range_start);
    if (!Number.isNaN(ms) && ms < earliest) earliest = ms;
  }
  return { from: localYearWindow(localYear(earliest, tz), tz).from, to: toInstantUtc(now) };
}

/**
 * The token owner's login when the connection's token reads only its owner's repositories (fine-grained PAT), else
 * null.
 */
function ownerScopedLogin(store: Store, ctx: HandlerContext): string | null {
  if (ctx.conn.authMethodId !== OWNER_SCOPED_AUTH) return null;
  const row = store.get<{ username: string | null }>(
    `SELECT a.username FROM provider_connection c JOIN provider_account a ON a.id = c.provider_account_id
      WHERE c.id = ?`,
    ctx.conn.id,
  );
  return row?.username ?? null;
}

function ownerOf(fullName: string): string {
  const slash = fullName.indexOf('/');
  return (slash < 0 ? fullName : fullName.slice(0, slash)).toLowerCase();
}

/**
 * The contributed-repositories pass (report Decision 1): lists the repositories the developer contributed to outside
 * its memberships over the contributions window, reads each unknown one by name and tracks it like a membership
 * repository (discovery then enqueues its `repo.commits` unless the user excluded it). One that cannot be read
 * becomes an unreachable coverage row (reason `outside_token_owner` for an owner-scoped token and another owner)
 * and an issue; it never fails discovery. Restricted (private) contribution counts are stored per year by
 * `connection.calendar` in `coverage_restricted`.
 */
export async function discoverContributed(ctx: HandlerContext): Promise<HandlerResult> {
  const { store, conn, adapter, signal } = ctx;
  const list = adapter.listContributedRepositories?.bind(adapter);
  const get = adapter.getRepository?.bind(adapter);
  if (list === undefined || get === undefined) return 'succeeded';
  let result: HandlerResult = 'succeeded';
  const issue = (code: string, detail: Record<string, string | number | boolean>) => {
    result = 'partial';
    recordIssue(
      store,
      { connectionId: conn.id, repositoryId: null, runId: ctx.runId, stream: STREAM_CONTRIBUTED, code, detail },
      ctx.now(),
    );
  };
  const range = contributedWindow(store, ctx);
  const tokenOwner = ownerScopedLogin(store, ctx)?.toLowerCase() ?? null;
  try {
    for await (const page of list(range, signal)) {
      if (page.partial !== undefined) issue('partial_listing', { reason: page.partial.reason });
      for (const c of page.items) {
        const known = store.get<{ id: string; full_name: string; source_json: string; access_state: string }>(
          `SELECT id, full_name, source_json, access_state FROM repository WHERE connection_id = ?
             AND (external_repository_id = ? OR lower(full_name) = lower(?))`,
          conn.id,
          c.externalRepositoryId ?? '',
          c.fullName,
        );
        // An accessible row is current; a lost one is read again so a contributed-only repository can come back.
        if (known !== undefined && known.access_state === 'accessible') {
          const sources = new Set<string>(JSON.parse(known.source_json) as string[]);
          if (!sources.has(c.source)) {
            sources.add(c.source);
            store.run('UPDATE repository SET source_json = ? WHERE id = ?', JSON.stringify([...sources].sort()), known.id);
          }
          continue;
        }
        let r: RepositoryDTO;
        try {
          r = await get(c.fullName, signal);
        } catch (e) {
          if (!isProviderFailure(e) || (e.error.kind !== 'NotFound' && e.error.kind !== 'Forbidden')) throw e;
          // A token scoped to its owner cannot read another owner's private repository: not an access problem.
          const reason = coverageReason(e.error, tokenOwner !== null && ownerOf(c.fullName) !== tokenOwner);
          store.tx(() => {
            upsertCoverageItem(
              store,
              {
                connectionId: conn.id,
                fullName: known?.full_name ?? c.fullName,
                externalRepositoryId: c.externalRepositoryId ?? null,
                source: c.source,
                status: 'unreachable',
                reason,
              },
              ctx.now(),
            );
            issue('contributed_repository_unavailable', { fullName: c.fullName, kind: e.error.kind });
          });
          continue;
        }
        upsertRepository(ctx, r, c.source);
      }
    }
  } catch (e) {
    // The listing itself failing for a lasting reason (a refused search, a malformed answer) costs only the
    // contributed repositories; abort, auth and retryable failures still end the job so the engine handles them.
    if (!isProviderFailure(e) || e.error.kind === 'AuthExpired' || isRetryableProviderError(e.error)) throw e;
    issue('contributed_listing_failed', { kind: e.error.kind });
  }
  if (result === 'succeeded') {
    resolveIssues(store, { connectionId: conn.id, repositoryId: null, stream: STREAM_CONTRIBUTED }, ctx.now());
  }
  return result;
}

/** Issue code (and `Page.partial.reason`) for owners a repository listing could not cover. */
export const WORKSPACE_SCOPE = 'workspace_scope';

/** The distinct non-empty owners of a 'workspace_scope' partial; [] for any other page. */
function workspaceScopeOwners(partial: { reason: string; affected?: string[] } | undefined): string[] {
  if (partial === undefined || partial.reason !== WORKSPACE_SCOPE || partial.affected === undefined) return [];
  return [...new Set(partial.affected.filter((o) => o.length > 0))];
}

export async function discover(ctx: HandlerContext): Promise<HandlerResult> {
  const { store, conn, adapter, signal } = ctx;
  let result: HandlerResult = 'succeeded';
  const viewer = await adapter.getViewer(signal);
  if (viewer.emails.status === 'available') insertEmailAliases(store, ctx, viewer.emails.value);
  const caps = await adapter.resolveCapabilities(signal);
  store.run(
    'UPDATE provider_connection SET capabilities_json = ?, capabilities_resolved_at = ?, updated_at = ? WHERE id = ?',
    JSON.stringify(caps),
    ctx.now(),
    ctx.now(),
    conn.id,
  );
  // Owners a 'workspace_scope' partial named during this walk (contract 1.1.0 convention, see listRepositories).
  const scopeAffected = new Set<string>();
  for await (const page of adapter.listRepositories({}, signal)) {
    for (const r of page.items) upsertRepository(ctx, r, 'membership');
    const owners = workspaceScopeOwners(page.partial);
    if (owners.length > 0) {
      result = 'partial';
      for (const owner of owners) {
        scopeAffected.add(owner);
        recordIssue(
          store,
          { connectionId: conn.id, repositoryId: null, runId: ctx.runId, stream: 'repositories', code: WORKSPACE_SCOPE, detail: { owner } },
          ctx.now(),
        );
      }
    } else if (page.partial !== undefined) {
      result = 'partial';
      recordIssue(
        store,
        {
          connectionId: conn.id,
          repositoryId: null,
          runId: ctx.runId,
          stream: 'repositories',
          code: 'partial_listing',
          detail: { reason: page.partial.reason },
        },
        ctx.now(),
      );
    }
  }
  // The listing walked to its end: every owner it no longer names as out of scope is covered again.
  resolveIssues(
    store,
    { connectionId: conn.id, repositoryId: null, stream: 'repositories', codes: [WORKSPACE_SCOPE], exceptOwners: [...scopeAffected] },
    ctx.now(),
  );
  if ((await discoverContributed(ctx)) === 'partial') result = 'partial';
  const tz = developerTimeZone(store, conn.developerId);
  const today = toLocalDate(ctx.clockNow(), tz);
  for (const r of store.all<{ id: string }>(
    "SELECT id FROM repository WHERE connection_id = ? AND access_state = 'accessible' AND excluded_by_user = 0 ORDER BY full_name",
    conn.id,
  )) {
    ctx.enqueue({ type: 'repo.commits', payload: { repositoryId: r.id } });
    if (ctx.adapter.getLanguages !== undefined && languagesDue(store, r.id, today, tz)) {
      ctx.enqueue({ type: 'repo.languages', payload: { repositoryId: r.id } });
    }
  }
  ctx.enqueue({ type: 'prs', payload: {} });
  if (ctx.adapter.getContributionCalendar !== undefined) {
    for (const year of calendarYearsDue(store, conn.id, ctx.clockNow(), tz)) {
      ctx.enqueue({ type: 'connection.calendar', payload: { year } });
    }
  }
  ctx.enqueue({ type: 'coverage.check', payload: {} });
  return result;
}
