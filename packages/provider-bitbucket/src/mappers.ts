// Bitbucket payload -> DTO mapping. Every optional DTO key is either set to a real value or left out (strict schemas
// reject `undefined`), and every timestamp is normalised to an InstantUtc.
import { available, isSha, normalizeEmail, notCollected, toInstantUtc, unavailable, type ContributorRef, type InstantUtc, type Sha } from '@odw/domain';
import { INSTANCE_BASE_URL, PROVIDER_ID } from './manifest.js';
import type { BbCommit, BbPullRequest, BbRepository, BbUser } from './schemas.js';
import {
  ProviderFailure,
  parseCoAuthorTrailers,
  toCoAuthors,
  type CommitDTO,
  type PullRequestDTO,
  type PullRequestParticipantDTO,
  type RepoRef,
  type RepositoryDTO,
} from './sdk-seam.js';

/** Parses a Bitbucket timestamp (offsets, microseconds) to an InstantUtc; InvalidResponse when unreadable. */
export function instant(raw: string, what: string): InstantUtc {
  const trimmed = raw.replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) throw new ProviderFailure({ kind: 'InvalidResponse', detail: `date:${what}` });
  return toInstantUtc(ms);
}

export function optInstant(raw: string | null | undefined, what: string): InstantUtc | undefined {
  return raw === null || raw === undefined || raw === '' ? undefined : instant(raw, what);
}

export function sha(raw: string, what: string): Sha {
  const s = raw.toLowerCase();
  if (!isSha(s)) throw new ProviderFailure({ kind: 'InvalidResponse', detail: `sha:${what}` });
  return s;
}

const nonEmpty = (s: string | null | undefined): s is string => typeof s === 'string' && s.length > 0;

/** S3 identity: `account_id ?? uuid` (braces kept). */
export function externalUserIdOf(u: BbUser | null | undefined): string | undefined {
  if (u === null || u === undefined) return undefined;
  if (nonEmpty(u.account_id)) return u.account_id;
  if (nonEmpty(u.uuid)) return u.uuid;
  return undefined;
}

export function baseRef(): ContributorRef {
  return { provider: PROVIDER_ID, instanceBaseUrl: INSTANCE_BASE_URL };
}

export function contributor(u: BbUser | null | undefined): ContributorRef {
  const ref = baseRef();
  if (u === null || u === undefined) return ref;
  const id = externalUserIdOf(u);
  if (id !== undefined) ref.externalUserId = id;
  if (nonEmpty(u.nickname)) ref.username = u.nickname;
  else if (nonEmpty(u.username)) ref.username = u.username;
  if (nonEmpty(u.display_name)) ref.displayName = u.display_name;
  if (u.type === 'app_user') ref.isBot = true;
  return ref;
}

/** Splits git's raw `Name <email>` author string. */
export function parseRawAuthor(raw: string): { name?: string; email?: string } {
  const m = /^\s*(.*?)\s*<([^<>]*)>\s*$/.exec(raw);
  if (m === null) return raw.trim().length > 0 ? { name: raw.trim() } : {};
  const out: { name?: string; email?: string } = {};
  const name = m[1] ?? '';
  const email = (m[2] ?? '').trim();
  if (name.length > 0) out.name = name;
  if (email.length > 0) out.email = normalizeEmail(email);
  return out;
}

export function commitAuthor(author: BbCommit['author']): ContributorRef {
  const ref = author?.user !== null && author?.user !== undefined ? contributor(author.user) : baseRef();
  const raw = author?.raw;
  if (nonEmpty(raw)) {
    ref.rawAuthor = raw;
    const parsed = parseRawAuthor(raw);
    if (parsed.email !== undefined) ref.email = parsed.email;
    if (ref.displayName === undefined && parsed.name !== undefined) ref.displayName = parsed.name;
  }
  if (ref.isBot !== true && author?.user?.type === 'app_user') ref.isBot = true;
  return ref;
}

/**
 * The commit with its message. `coAuthors` comes from the message's `Co-authored-by:` trailers (emails only; trailers
 * carry no Bitbucket account id), computed here so it survives the adapter dropping the message in 'graph' mode. A
 * listing without a message leaves `coAuthors` unset (no co-author information).
 */
export function mapCommit(c: BbCommit): CommitDTO {
  const author = commitAuthor(c.author);
  const out: CommitDTO = {
    sha: sha(c.hash, 'commit'),
    parentShas: (c.parents ?? []).map((p) => sha(p.hash, 'parent')),
    author,
    authorDate: unavailable('provider_does_not_support'),
    committerDate: unavailable('provider_does_not_support'),
    providerDate: instant(c.date, 'commit'),
    providerDateKind: 'unknown',
    message: c.message ?? null,
    stats: {
      additions: notCollected('expensive_opt_in'),
      deletions: notCollected('expensive_opt_in'),
      changedFiles: notCollected('expensive_opt_in'),
    },
    verification: unavailable('provider_does_not_support'),
  };
  if (typeof c.message === 'string') {
    out.coAuthors = toCoAuthors(
      parseCoAuthorTrailers(c.message).map((email) => ({ email, externalUserId: null })),
      author,
    );
  }
  return out;
}

export function mapRepository(r: BbRepository, workspaceSlug: string): RepositoryDTO {
  const ws = r.workspace;
  const out: RepositoryDTO = {
    externalRepositoryId: r.uuid,
    owner: { externalOwnerId: nonEmpty(ws?.uuid) ? ws.uuid : workspaceSlug, kind: 'workspace', login: ws?.slug ?? workspaceSlug },
    name: r.name,
    fullName: r.full_name,
    description: nonEmpty(r.description) ? r.description : null,
    visibility: r.is_private === false ? 'public' : 'private',
    isFork: available(r.parent !== null && r.parent !== undefined),
    isArchived: unavailable('provider_does_not_support'),
    webUrl: nonEmpty(r.links?.html?.href) ? r.links.html.href : `${INSTANCE_BASE_URL}/${r.full_name}`,
  };
  if (nonEmpty(r.mainbranch?.name)) out.defaultBranch = r.mainbranch.name;
  const createdAt = optInstant(r.created_on, 'repository');
  if (createdAt !== undefined) out.createdAt = createdAt;
  const updatedAt = optInstant(r.updated_on, 'repository');
  if (updatedAt !== undefined) out.updatedAt = updatedAt;
  return out;
}

const STATE_MAP: Readonly<Record<string, PullRequestDTO['state']>> = {
  OPEN: 'open',
  MERGED: 'merged',
  DECLINED: 'closed',
  SUPERSEDED: 'closed',
};

export function mapParticipant(p: NonNullable<BbPullRequest['participants']>[number]): PullRequestParticipantDTO {
  const state = p.state === 'approved' || p.state === 'changes_requested' ? p.state : null;
  return {
    user: contributor(p.user),
    role: p.role === 'REVIEWER' ? 'reviewer' : 'participant',
    approved: p.approved === true,
    state,
  };
}

export function mapPullRequest(p: BbPullRequest, repo: RepoRef): PullRequestDTO {
  const state = STATE_MAP[p.state];
  if (state === undefined) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'pull_request_state' });
  const out: PullRequestDTO = {
    externalPullRequestId: `${repo.externalRepositoryId}#${p.id}`,
    repo: { externalRepositoryId: repo.externalRepositoryId, fullName: repo.fullName, ...(repo.defaultBranch !== undefined ? { defaultBranch: repo.defaultBranch } : {}) },
    number: p.id,
    author: contributor(p.author),
    title: p.title ?? null,
    state,
    originalState: p.state,
    isDraft: typeof p.draft === 'boolean' ? available(p.draft) : unavailable('provider_does_not_support'),
    createdAt: instant(p.created_on, 'pull_request'),
    // Bitbucket lists carry no merge instant; getPullRequestMergeInfo derives it from the activity log.
    mergedAt: state === 'merged' ? notCollected('not_synced_yet') : available(null),
    closedAt: unavailable('provider_does_not_support'),
    commitCount: notCollected('not_synced_yet'),
    stats: {
      additions: notCollected('expensive_opt_in'),
      deletions: notCollected('expensive_opt_in'),
      changedFiles: notCollected('expensive_opt_in'),
    },
  };
  const updatedAt = optInstant(p.updated_on, 'pull_request');
  if (updatedAt !== undefined) out.updatedAt = updatedAt;
  if (p.participants !== null && p.participants !== undefined) out.participants = p.participants.map(mapParticipant);
  return out;
}
