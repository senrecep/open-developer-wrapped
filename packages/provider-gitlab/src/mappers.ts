// GitLab payload -> DTO mapping. Every optional DTO key is either set to a real value or left out (strict schemas
// reject `undefined`), and every timestamp is normalised to an InstantUtc. Note bodies never reach a DTO.
import {
  available,
  isSha,
  normalizeEmail,
  notCollected,
  toInstantUtc,
  unavailable,
  type Availability,
  type ContributorRef,
  type InstantUtc,
  type Sha,
} from '@odw/domain';
import { PROVIDER_ID } from './manifest.js';
import type { GlCommit, GlMergeRequest, GlProject, GlUser } from './schemas.js';
import { ProviderFailure, parseCoAuthorTrailers, toCoAuthors, type CommitDTO, type PullRequestDTO, type RepoRef, type RepositoryDTO } from './sdk-seam.js';

const DIGITS_RE = /^[0-9]{1,20}$/;

/** Parses a GitLab timestamp (offsets, milliseconds) to an InstantUtc; InvalidResponse when unreadable. */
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

/** A numeric GitLab id (project id, merge request iid, user id) as a path segment or query value. */
export function digits(raw: string | number, what: string): string {
  const s = String(raw);
  if (!DIGITS_RE.test(s)) throw new ProviderFailure({ kind: 'InvalidResponse', detail: what });
  return s;
}

const nonEmpty = (s: string | null | undefined): s is string => typeof s === 'string' && s.length > 0;

/** Maps GitLab payloads of one instance (`root` = origin + relative root). */
export class GitlabMapper {
  constructor(readonly root: string) {}

  baseRef(): ContributorRef {
    return { provider: PROVIDER_ID, instanceBaseUrl: this.root };
  }

  /** A GitLab user (numeric id = S3 identity). */
  user(u: GlUser | null | undefined): ContributorRef {
    const ref = this.baseRef();
    if (u === null || u === undefined) return ref;
    ref.externalUserId = String(u.id);
    if (nonEmpty(u.username)) ref.username = u.username;
    if (nonEmpty(u.name)) ref.displayName = u.name;
    if (u.bot === true) ref.isBot = true;
    return ref;
  }

  /** A git identity from commit metadata: e-mail and name only, never a provider user id. */
  gitIdentity(name: string | null | undefined, email: string | null | undefined): ContributorRef {
    const ref = this.baseRef();
    if (nonEmpty(email) && email.trim().length > 0) ref.email = normalizeEmail(email);
    if (nonEmpty(name) && name.trim().length > 0) ref.displayName = name.trim();
    return ref;
  }

  commit(c: GlCommit, fields: 'graph' | 'full'): CommitDTO {
    const authorDate = instant(c.authored_date, 'commit');
    const committerDate = optInstant(c.committed_date, 'commit');
    const out: CommitDTO = {
      sha: sha(c.id, 'commit'),
      parentShas: (c.parent_ids ?? []).map((p) => sha(p, 'parent')),
      author: this.gitIdentity(c.author_name, c.author_email),
      authorDate: available(authorDate),
      authorDateRaw: c.authored_date,
      committerDate: committerDate === undefined ? unavailable('provider_does_not_support') : available(committerDate),
      providerDate: authorDate,
      providerDateKind: 'author',
      message: fields === 'full' ? (c.message ?? null) : null,
      stats: {
        additions: notCollected('expensive_opt_in'),
        deletions: notCollected('expensive_opt_in'),
        changedFiles: notCollected('expensive_opt_in'),
      },
      verification: unavailable('provider_does_not_support'),
    };
    if (nonEmpty(c.committer_email) || nonEmpty(c.committer_name)) out.committer = this.gitIdentity(c.committer_name, c.committer_email);
    // Co-authors from the message's `Co-authored-by:` trailers, read here so that only the derived emails leave the
    // adapter in 'graph' mode (where the message itself is dropped above). Trailers carry no GitLab account id.
    if (typeof c.message === 'string') {
      out.coAuthors = toCoAuthors(
        parseCoAuthorTrailers(c.message).map((email) => ({ email, externalUserId: null })),
        out.author,
      );
    }
    return out;
  }

  repository(p: GlProject): RepositoryDTO {
    const fullName = p.path_with_namespace;
    const slash = fullName.lastIndexOf('/');
    const ownerPath = p.namespace?.full_path ?? (slash > 0 ? fullName.slice(0, slash) : fullName);
    const name = nonEmpty(p.path) ? p.path : fullName.slice(slash + 1);
    const visibility = p.visibility === 'public' || p.visibility === 'internal' || p.visibility === 'private' ? p.visibility : 'private';
    // `simple=true` listings carry neither `archived` nor `forked_from_project`; the full representation has both
    // (`forked_from_project` only on forks).
    let isFork: Availability<boolean>;
    if (p.forked_from_project !== undefined && p.forked_from_project !== null) isFork = available(true);
    else if (typeof p.archived === 'boolean') isFork = available(false);
    else isFork = unavailable('provider_does_not_support');
    const out: RepositoryDTO = {
      externalRepositoryId: String(p.id),
      owner: {
        externalOwnerId: p.namespace !== null && p.namespace !== undefined ? String(p.namespace.id) : ownerPath,
        kind: p.namespace?.kind === 'user' ? 'user' : 'group',
        login: ownerPath,
      },
      name,
      fullName,
      description: nonEmpty(p.description) ? p.description : null,
      visibility,
      isFork,
      isArchived: typeof p.archived === 'boolean' ? available(p.archived) : unavailable('provider_does_not_support'),
      webUrl: nonEmpty(p.web_url) ? p.web_url : `${this.root}/${fullName}`,
    };
    if (nonEmpty(p.default_branch)) out.defaultBranch = p.default_branch;
    const createdAt = optInstant(p.created_at, 'project');
    if (createdAt !== undefined) out.createdAt = createdAt;
    const updatedAt = optInstant(p.updated_at ?? p.last_activity_at, 'project');
    if (updatedAt !== undefined) out.updatedAt = updatedAt;
    return out;
  }

  /**
   * The repository reference of a merge request: the project id, and the `group/project` full name from
   * `references.full` (`group/project!iid`) or, failing that, from `known`.
   */
  mergeRequestRepo(m: GlMergeRequest, known?: RepoRef): RepoRef {
    const externalRepositoryId = String(m.project_id);
    if (known !== undefined && known.externalRepositoryId === externalRepositoryId) return { ...known };
    const full = m.references?.full;
    const suffix = `!${m.iid}`;
    if (!nonEmpty(full) || !full.endsWith(suffix) || full.length === suffix.length) {
      throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'schema:merge_request_reference' });
    }
    return { externalRepositoryId, fullName: full.slice(0, -suffix.length) };
  }

  mergeRequest(m: GlMergeRequest, known?: RepoRef): PullRequestDTO {
    const state = MR_STATE[m.state];
    if (state === undefined) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'merge_request_state' });
    const mergedAt = optInstant(m.merged_at, 'merge_request');
    const closedAt = optInstant(m.closed_at, 'merge_request');
    const draft = typeof m.draft === 'boolean' ? m.draft : m.work_in_progress;
    const out: PullRequestDTO = {
      externalPullRequestId: String(m.id),
      repo: this.mergeRequestRepo(m, known),
      number: m.iid,
      author: this.user(m.author),
      title: m.title ?? null,
      state,
      originalState: m.state,
      isDraft: typeof draft === 'boolean' ? available(draft) : unavailable('provider_does_not_support'),
      createdAt: instant(m.created_at, 'merge_request'),
      // A merged MR without `merged_at` (merged before GitLab recorded it): getPullRequestMergeInfo derives it.
      mergedAt: mergedAt !== undefined ? available(mergedAt) : state === 'merged' ? notCollected('not_synced_yet') : available(null),
      closedAt: available(closedAt ?? null),
      commitCount: notCollected('not_synced_yet'),
      stats: {
        additions: notCollected('expensive_opt_in'),
        deletions: notCollected('expensive_opt_in'),
        changedFiles: notCollected('expensive_opt_in'),
      },
    };
    if (mergedAt !== undefined) out.mergedAtMethod = 'native';
    const updatedAt = optInstant(m.updated_at, 'merge_request');
    if (updatedAt !== undefined) out.updatedAt = updatedAt;
    return out;
  }
}

/** GitLab MR states; `locked` is an open MR mid-merge. */
export const MR_STATE: Readonly<Record<string, PullRequestDTO['state']>> = {
  opened: 'open',
  locked: 'open',
  merged: 'merged',
  closed: 'closed',
};
