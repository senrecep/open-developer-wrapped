// Runtime validation of adapter output at the provider boundary (report §9.2a). Each schema mirrors its DTO exactly:
// strict objects (unknown keys are errors), exact optionals (absent, never `undefined`), branded instants and shas.
// The compile-time checks at the bottom fail the build when a DTO and its schema drift apart.
import { isCivilDate, isInstantUtc, isSha } from '@odw/domain';
import type { Availability, ContributorRef, DiffStats, InstantUtc, Sha } from '@odw/domain';
import { z } from 'zod';
import type { ProviderAccount, ViewerEmails } from './contract.js';
import type {
  BranchDTO,
  CommitCoAuthorDTO,
  CommitDTO,
  CommitDetailDTO,
  CommitDetailEntryDTO,
  CommitStatsDTO,
  ContributedRepositoryDTO,
  ContributionCalendarDTO,
  ContributionDayDTO,
  LanguageDTO,
  PullRequestDTO,
  PullRequestMergeInfoDTO,
  PullRequestParticipantDTO,
  RepoRef,
  RepositoryDTO,
  ReviewCommentDTO,
  ReviewDTO,
} from './dto.js';
import { ProviderFailure } from './errors.js';

const instant = z.custom<InstantUtc>((v) => typeof v === 'string' && isInstantUtc(v), {
  message: 'expected a canonical UTC instant',
});
const sha = z.custom<Sha>((v) => typeof v === 'string' && isSha(v), { message: 'expected a full lowercase sha' });
const nonEmpty = z.string().min(1);
const count = z.number().int().nonnegative();

function availability<S extends z.ZodType>(value: S) {
  return z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('available'), value }),
    z.strictObject({ status: z.literal('unavailable'), reason: nonEmpty, detail: z.string().exactOptional() }),
    z.strictObject({
      status: z.literal('not_collected'),
      reason: z.enum(['disabled_by_user', 'not_synced_yet', 'expensive_opt_in', 'out_of_range', 'out_of_scope']).exactOptional(),
    }),
  ]);
}

const contributorRef = z.strictObject({
  provider: nonEmpty,
  instanceBaseUrl: nonEmpty,
  externalUserId: nonEmpty.exactOptional(),
  username: z.string().exactOptional(),
  displayName: z.string().exactOptional(),
  email: z.string().exactOptional(),
  rawAuthor: z.string().exactOptional(),
  isBot: z.boolean().exactOptional(),
});

const diffStats = z.strictObject({
  additions: availability(count),
  deletions: availability(count),
  changedFiles: availability(count),
});

const repoRef = z.strictObject({
  externalRepositoryId: nonEmpty,
  fullName: nonEmpty,
  defaultBranch: nonEmpty.exactOptional(),
});

const repository = z.strictObject({
  externalRepositoryId: nonEmpty,
  owner: z.strictObject({ externalOwnerId: nonEmpty, kind: nonEmpty, login: nonEmpty }),
  name: nonEmpty,
  fullName: nonEmpty,
  description: z.string().nullable(),
  visibility: z.enum(['public', 'private', 'internal']),
  defaultBranch: nonEmpty.exactOptional(),
  isFork: availability(z.boolean()),
  isArchived: availability(z.boolean()),
  createdAt: instant.exactOptional(),
  updatedAt: instant.exactOptional(),
  pushedAt: instant.exactOptional(),
  webUrl: nonEmpty,
});

const branch = z.strictObject({ name: nonEmpty, tipSha: sha });

const commitVerification = availability(z.strictObject({ verified: z.boolean(), reason: z.string().exactOptional() }));

/**
 * One co-author: email and/or provider account id, nothing else (no name, no login: strict object). Each value is
 * null or non-empty; dropping entries with neither, and the primary author, is the adapter's job (the contract
 * checks verify it).
 */
const commitCoAuthor = z.strictObject({
  email: nonEmpty.nullable(),
  externalUserId: nonEmpty.nullable(),
});

const commit = z.strictObject({
  sha,
  parentShas: z.array(sha),
  author: contributorRef,
  committer: contributorRef.exactOptional(),
  authorDate: availability(instant),
  authorDateRaw: z.string().exactOptional(),
  committerDate: availability(instant),
  providerDate: instant,
  providerDateKind: z.enum(['author', 'committer', 'unknown']),
  message: z.string().nullable(),
  stats: diffStats.exactOptional(),
  verification: commitVerification.exactOptional(),
  coAuthors: z.array(commitCoAuthor).max(20).exactOptional(),
});

const commitDetail = z.strictObject({
  message: z.string().nullable(),
  verification: commitVerification.exactOptional(),
  authorDateRaw: z.string().exactOptional(),
});

const commitStats = z.strictObject({ sha, stats: diffStats, detail: commitDetail.exactOptional() });

const commitDetailEntry = z.strictObject({ sha, detail: commitDetail });

const mergedAtMethod = z.enum(['native', 'activity_log', 'merge_commit_date']);

const pullRequestParticipant = z.strictObject({
  user: contributorRef,
  role: z.enum(['reviewer', 'participant']),
  approved: z.boolean(),
  state: z.enum(['approved', 'changes_requested']).nullable(),
});

const pullRequestMergeInfo = z.strictObject({
  mergedAt: availability(instant.nullable()),
  mergedAtMethod: mergedAtMethod.exactOptional(),
});

const pullRequest = z.strictObject({
  externalPullRequestId: nonEmpty,
  repo: repoRef,
  number: z.number().int().positive(),
  author: contributorRef,
  title: z.string().nullable(),
  state: z.enum(['open', 'merged', 'closed']),
  originalState: nonEmpty,
  isDraft: availability(z.boolean()),
  createdAt: instant,
  updatedAt: instant.exactOptional(),
  mergedAt: availability(instant.nullable()),
  mergedAtMethod: mergedAtMethod.exactOptional(),
  closedAt: availability(instant.nullable()),
  commitCount: availability(count),
  stats: diffStats,
  participants: z.array(pullRequestParticipant).exactOptional(),
});

const review = z.strictObject({
  externalId: nonEmpty.exactOptional(),
  reviewer: contributorRef,
  state: z.enum(['approved', 'changes_requested', 'commented', 'reviewed', 'dismissed']),
  eventDate: availability(instant),
});

const reviewComment = z.strictObject({
  externalId: nonEmpty.exactOptional(),
  author: contributorRef,
  createdAt: instant,
  kind: z.enum(['inline', 'general']),
});

const language = z.strictObject({
  language: nonEmpty,
  kind: z.enum(['bytes', 'percentage', 'label']),
  value: z.number().nonnegative(),
});

const contributionDay = z.strictObject({
  date: z.string().refine((s): boolean => isCivilDate(s), { message: 'expected YYYY-MM-DD' }),
  count,
});

const contributionCalendar = z.strictObject({
  days: z.array(contributionDay),
  restrictedContributionsCount: count,
});

const contributedRepository = z.strictObject({
  fullName: nonEmpty,
  externalRepositoryId: nonEmpty.exactOptional(),
  isPrivate: z.boolean().nullable(),
  source: z.enum(['contributions', 'pr_search']),
});

/** `getViewer` result: the account plus its emails. Id and login are non-empty; the email list may be empty. */
const viewer = z.strictObject({
  externalAccountId: nonEmpty,
  username: nonEmpty,
  displayName: z.string().exactOptional(),
  instanceBaseUrl: nonEmpty,
  emails: availability(z.array(z.strictObject({ email: z.string(), verified: z.boolean() }))),
});

/** zod schemas for every DTO, keyed by DTO name (camelCase, without the DTO suffix). */
export const dtoSchemas = {
  repository,
  branch,
  commit,
  commitCoAuthor,
  commitStats,
  commitDetail,
  commitDetailEntry,
  pullRequest,
  pullRequestParticipant,
  pullRequestMergeInfo,
  review,
  reviewComment,
  language,
  contributionDay,
  contributionCalendar,
  contributedRepository,
  viewer,
} as const;

export type DtoSchemaName = keyof typeof dtoSchemas;

const MAX_REPORTED_ISSUES = 10;

/**
 * Validates `value` against `schema` and returns it typed. On failure throws ProviderFailure InvalidResponse whose
 * detail lists at most 10 issue paths with their codes (plus unknown key names); values are never included.
 */
export function parseDto<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const parts = r.error.issues.slice(0, MAX_REPORTED_ISSUES).map((issue) => {
    const path = issue.path.length === 0 ? '(root)' : issue.path.map((p) => (typeof p === 'number' ? `[${p}]` : String(p))).join('.');
    const keys = issue.code === 'unrecognized_keys' ? ` ${issue.keys.join(',')}` : '';
    return `${path}: ${issue.code}${keys}`;
  });
  const more = r.error.issues.length > MAX_REPORTED_ISSUES ? ` (+${r.error.issues.length - MAX_REPORTED_ISSUES} more)` : '';
  throw new ProviderFailure({ kind: 'InvalidResponse', detail: `invalid DTO: ${parts.join('; ')}${more}` });
}

// ---------- compile-time drift checks (schema output <=> DTO) ----------

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;

export type DtoSchemaDriftChecks = [
  Assert<Same<z.output<typeof contributorRef>, ContributorRef>>,
  Assert<Same<z.output<typeof diffStats>, DiffStats>>,
  Assert<Same<z.output<ReturnType<typeof availability<typeof count>>>, Availability<number>>>,
  Assert<Same<z.output<typeof repoRef>, RepoRef>>,
  Assert<Same<z.output<typeof repository>, RepositoryDTO>>,
  Assert<Same<z.output<typeof branch>, BranchDTO>>,
  Assert<Same<z.output<typeof commit>, CommitDTO>>,
  Assert<Same<z.output<typeof commitCoAuthor>, CommitCoAuthorDTO>>,
  Assert<Same<z.output<typeof commitStats>, CommitStatsDTO>>,
  Assert<Same<z.output<typeof commitDetail>, CommitDetailDTO>>,
  Assert<Same<z.output<typeof pullRequest>, PullRequestDTO>>,
  Assert<Same<z.output<typeof pullRequestParticipant>, PullRequestParticipantDTO>>,
  Assert<Same<z.output<typeof pullRequestMergeInfo>, PullRequestMergeInfoDTO>>,
  Assert<Same<z.output<typeof commitDetailEntry>, CommitDetailEntryDTO>>,
  Assert<Same<z.output<typeof review>, ReviewDTO>>,
  Assert<Same<z.output<typeof reviewComment>, ReviewCommentDTO>>,
  Assert<Same<z.output<typeof language>, LanguageDTO>>,
  Assert<Same<z.output<typeof contributionDay>, ContributionDayDTO>>,
  Assert<Same<z.output<typeof contributionCalendar>, ContributionCalendarDTO>>,
  Assert<Same<z.output<typeof contributedRepository>, ContributedRepositoryDTO>>,
  Assert<Same<z.output<typeof viewer>, ProviderAccount & { emails: ViewerEmails }>>,
];
