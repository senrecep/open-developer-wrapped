// GitHub payloads -> provider DTOs. Every mapper returns a DTO that the adapter validates with parseDto before it
// leaves the package. Nothing here sees file contents, patches or comment bodies (the zod schemas strip them).
import {
  available,
  parseInstantUtc,
  toSha,
  unavailable,
  type Availability,
  type ContributorRef,
  type DiffStats,
  type InstantUtc,
  type PullRequestState,
  type ReviewState,
} from '@odw/domain';
import { PROVIDER_ID } from './manifest.js';
import type { GqlActor, GqlCommitNode, GqlPullRequestNode, RestRepository } from './schemas.js';
import { ProviderFailure, toCoAuthors, type CommitDTO, type PullRequestDTO, type RepositoryDTO, type ReviewDTO } from './sdk-seam.js';

/** Instant from a provider timestamp; a malformed value is a contract break (InvalidResponse), never a guess. */
export function instant(value: string, what: string): InstantUtc {
  try {
    return parseInstantUtc(value);
  } catch {
    throw new ProviderFailure({ kind: 'InvalidResponse', detail: `timestamp:${what}` });
  }
}

function optionalInstant(value: string | null | undefined, what: string): InstantUtc | undefined {
  return value === null || value === undefined || value === '' ? undefined : instant(value, what);
}

function sha(value: string, what: string) {
  try {
    return toSha(value);
  } catch {
    throw new ProviderFailure({ kind: 'InvalidResponse', detail: `sha:${what}` });
  }
}

/** An empty or whitespace-only description is "no description". */
export function descriptionOf(value: string | null | undefined): string | null {
  return value === null || value === undefined || value.trim() === '' ? null : value;
}

function isBotLogin(login: string): boolean {
  return /\[bot\]$/i.test(login);
}

export interface MapContext {
  /** ConnectionConfig.instanceBaseUrl. */
  instanceBaseUrl: string;
}

function ref(ctx: MapContext): ContributorRef {
  return { provider: PROVIDER_ID, instanceBaseUrl: ctx.instanceBaseUrl };
}

// ---------- repositories ----------

export function mapRestRepository(r: RestRepository): RepositoryDTO {
  const visibility: RepositoryDTO['visibility'] =
    r.visibility === 'public' || r.visibility === 'private' || r.visibility === 'internal' ? r.visibility : r.private ? 'private' : 'public';
  const dto: RepositoryDTO = {
    externalRepositoryId: r.node_id,
    owner: {
      externalOwnerId: r.owner.node_id,
      kind: r.owner.type === 'Organization' ? 'organization' : 'user',
      login: r.owner.login,
    },
    name: r.name,
    fullName: r.full_name,
    description: descriptionOf(r.description),
    visibility,
    isFork: available(r.fork),
    isArchived: r.archived === undefined ? unavailable('provider_error', 'archived_missing') : available(r.archived),
    webUrl: r.html_url,
  };
  if (r.default_branch !== undefined && r.default_branch !== '') dto.defaultBranch = r.default_branch;
  const createdAt = optionalInstant(r.created_at, 'repo.created_at');
  if (createdAt !== undefined) dto.createdAt = createdAt;
  const updatedAt = optionalInstant(r.updated_at, 'repo.updated_at');
  if (updatedAt !== undefined) dto.updatedAt = updatedAt;
  const pushedAt = optionalInstant(r.pushed_at, 'repo.pushed_at');
  if (pushedAt !== undefined) dto.pushedAt = pushedAt;
  return dto;
}

// ---------- commits ----------

type GitActor = NonNullable<GqlCommitNode['author']>;

function actorRef(a: GitActor | null | undefined, ctx: MapContext, full: boolean): ContributorRef {
  const out = ref(ctx);
  if (a === null || a === undefined) return out;
  if (a.user) {
    out.externalUserId = a.user.id;
    out.username = a.user.login;
    if (isBotLogin(a.user.login)) out.isBot = true;
  }
  if (a.email !== null && a.email !== undefined && a.email !== '') out.email = a.email;
  if (full && a.name !== null && a.name !== undefined && a.name !== '') out.displayName = a.name;
  return out;
}

function countOrUnavailable(v: number | null | undefined): Availability<number> {
  return v === null || v === undefined || v < 0 ? unavailable('provider_does_not_support') : available(v);
}

export function mapCommit(n: GqlCommitNode, ctx: MapContext, full: boolean): CommitDTO {
  const authoredAt = instant(n.authoredDate, 'commit.authoredDate');
  const committedAt = instant(n.committedDate, 'commit.committedDate');
  const parentShas = n.parents.nodes.filter((p): p is { oid: string } => p !== null).map((p) => sha(p.oid, 'commit.parent'));
  if (parentShas.length !== n.parents.totalCount) {
    // More than 100 parents (octopus merges beyond the page) cannot be represented faithfully.
    throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'commit.parents_truncated' });
  }
  const dto: CommitDTO = {
    sha: sha(n.oid, 'commit.oid'),
    parentShas,
    author: actorRef(n.author, ctx, full),
    authorDate: available(authoredAt),
    committerDate: available(committedAt),
    providerDate: authoredAt,
    providerDateKind: 'author',
    message: full && n.message !== undefined ? n.message : null,
  };
  // GitTimestamp keeps the author's original UTC offset (used for local-time bucketing).
  const raw = n.author?.date ?? n.authoredDate;
  if (raw !== null && raw !== '') dto.authorDateRaw = raw;
  // Co-authors come from GitHub's own parse of the `Co-authored-by:` trailers (`Commit.authors`), in both modes, so
  // the message never has to be read in 'graph' mode. `authors(first: 5)` lists the primary author first, so at most
  // 4 co-authors per commit are detected on GitHub. A response without `authors` (a document recorded before
  // contract 1.2.0) leaves `coAuthors` unset: no co-author information.
  if (n.authors !== undefined && n.authors !== null) {
    dto.coAuthors = toCoAuthors(
      n.authors.nodes.filter((a) => a !== null).map((a) => ({ email: a.email ?? null, externalUserId: a.user?.id ?? null })),
      dto.author,
    );
  }
  if (full) {
    if (n.committer !== undefined && n.committer !== null) dto.committer = actorRef(n.committer, ctx, false);
    dto.stats = {
      additions: countOrUnavailable(n.additions),
      deletions: countOrUnavailable(n.deletions),
      changedFiles: countOrUnavailable(n.changedFilesIfAvailable ?? n.changedFiles),
    };
    if (n.signature === undefined || n.signature === null) {
      dto.verification = available({ verified: false, reason: 'unsigned' });
    } else {
      dto.verification = available({ verified: n.signature.isValid, reason: n.signature.state.toLowerCase() });
    }
  }
  return dto;
}

/**
 * The REST `verification.reason` spelled like the lowercased GraphQL `GitSignatureState` that `mapCommit` stores, so
 * a commit read either way gets the same reason. Only two REST names differ from the GraphQL ones.
 */
const REST_VERIFICATION_REASON: Readonly<Record<string, string>> = {
  malformed_signature: 'malformed_sig',
  unknown_signature_type: 'unknown_sig_type',
};

export function restVerificationReason(reason: string): string {
  const r = reason.toLowerCase();
  return REST_VERIFICATION_REASON[r] ?? r;
}

// ---------- pull requests ----------

export function contributorFromActor(a: GqlActor | null, ctx: MapContext): ContributorRef {
  const out = ref(ctx);
  if (a === null) return out;
  if (a.id !== undefined) out.externalUserId = a.id;
  out.username = a.login;
  if (a.__typename === 'Bot' || isBotLogin(a.login)) out.isBot = true;
  return out;
}

const PR_STATE: Record<GqlPullRequestNode['state'], PullRequestState> = { OPEN: 'open', CLOSED: 'closed', MERGED: 'merged' };

export function mapPullRequest(n: GqlPullRequestNode, ctx: MapContext): PullRequestDTO {
  const repo: PullRequestDTO['repo'] = { externalRepositoryId: n.repository.id, fullName: n.repository.nameWithOwner };
  if (n.repository.defaultBranchRef) repo.defaultBranch = n.repository.defaultBranchRef.name;
  const stats: DiffStats = {
    additions: available(n.additions),
    deletions: available(n.deletions),
    changedFiles: available(n.changedFiles),
  };
  return {
    externalPullRequestId: n.id,
    repo,
    number: n.number,
    author: contributorFromActor(n.author, ctx),
    title: n.title,
    state: PR_STATE[n.state],
    originalState: n.state,
    isDraft: available(n.isDraft),
    createdAt: instant(n.createdAt, 'pr.createdAt'),
    updatedAt: instant(n.updatedAt, 'pr.updatedAt'),
    mergedAt: available(n.mergedAt === null ? null : instant(n.mergedAt, 'pr.mergedAt')),
    mergedAtMethod: 'native',
    closedAt: available(n.closedAt === null ? null : instant(n.closedAt, 'pr.closedAt')),
    commitCount: available(n.commits.totalCount),
    stats,
  };
}

// ---------- reviews ----------

const REVIEW_STATE: Record<string, ReviewState> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested',
  COMMENTED: 'commented',
  DISMISSED: 'dismissed',
};

/** null for PENDING reviews (drafts that were never submitted are not activity). */
type RestUserLike = { login: string; node_id: string; type?: string | undefined } | null;

export function mapReview(
  r: { id: number; node_id?: string | undefined; user: RestUserLike; state: string; submitted_at?: string | null | undefined },
  ctx: MapContext,
): ReviewDTO | null {
  const state = r.state.toUpperCase();
  if (state === 'PENDING') return null;
  const reviewer = userRef(r.user, ctx);
  const submitted = optionalInstant(r.submitted_at, 'review.submitted_at');
  return {
    externalId: r.node_id !== undefined && r.node_id !== '' ? r.node_id : String(r.id),
    reviewer,
    state: REVIEW_STATE[state] ?? 'reviewed',
    eventDate: submitted === undefined ? unavailable('provider_does_not_support', 'submitted_at_missing') : available(submitted),
  };
}

export function userRef(u: RestUserLike, ctx: MapContext): ContributorRef {
  const out = ref(ctx);
  if (u === null) return out;
  out.externalUserId = u.node_id;
  out.username = u.login;
  if (u.type === 'Bot' || isBotLogin(u.login)) out.isBot = true;
  return out;
}
