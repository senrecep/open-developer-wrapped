import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import type { ContributorRef } from '@odw/domain';
import type { ProviderAccount, ViewerEmails } from './contract.js';
import { isProviderFailure } from './errors.js';
import { dtoSchemas, parseDto, type DtoSchemaName } from './schemas.js';

const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(64);
const T = '2026-05-01T10:00:00.000Z';
const author: ContributorRef = { provider: 'fakeprov', instanceBaseUrl: 'https://api.example.com', externalUserId: '1', username: 'octocat-1' };
const avail = <V>(value: V) => ({ status: 'available' as const, value });
const stats = { additions: avail(3), deletions: avail(1), changedFiles: { status: 'unavailable' as const, reason: 'provider_does_not_support' } };

/** One valid sample per schema; the drift checks in schemas.ts keep them in line with the DTO types. */
const VALID: Record<DtoSchemaName, unknown[]> = {
  repository: [
    {
      externalRepositoryId: 'R1',
      owner: { externalOwnerId: 'U1', kind: 'user', login: 'octocat-1' },
      name: 'repo-1',
      fullName: 'octocat-1/repo-1',
      description: null,
      visibility: 'public',
      isFork: avail(false),
      isArchived: { status: 'not_collected' },
      webUrl: 'https://example.com/octocat-1/repo-1',
    },
    {
      externalRepositoryId: 'R2',
      owner: { externalOwnerId: 'O1', kind: 'organization', login: 'org-1' },
      name: 'repo-2',
      fullName: 'org-1/repo-2',
      description: 'Lorem ipsum',
      visibility: 'internal',
      defaultBranch: 'main',
      isFork: avail(true),
      isArchived: avail(false),
      createdAt: T,
      updatedAt: T,
      pushedAt: T,
      webUrl: 'https://example.com/org-1/repo-2',
    },
  ],
  branch: [{ name: 'main', tipSha: SHA }],
  commit: [
    {
      sha: SHA,
      parentShas: [],
      author,
      authorDate: avail(T),
      committerDate: { status: 'unavailable', reason: 'provider_error', detail: 'x' },
      providerDate: T,
      providerDateKind: 'author',
      message: null,
    },
    {
      sha: SHA2,
      parentShas: [SHA],
      author: { provider: 'fakeprov', instanceBaseUrl: 'https://api.example.com', rawAuthor: 'User 1 <user1@example.invalid>', isBot: false },
      committer: author,
      authorDate: avail(T),
      authorDateRaw: '2026-05-01T12:00:00+02:00',
      committerDate: avail(T),
      providerDate: T,
      providerDateKind: 'committer',
      message: 'feat: lorem',
      stats,
      verification: avail({ verified: true, reason: 'valid' }),
      coAuthors: [
        { email: 'user2@example.invalid', externalUserId: null },
        { email: null, externalUserId: 'U_2' },
        { email: 'user3@example.invalid', externalUserId: 'U_3' },
      ],
    },
    {
      sha: 'c'.repeat(40),
      parentShas: [],
      author,
      authorDate: avail(T),
      committerDate: avail(T),
      providerDate: T,
      providerDateKind: 'author',
      message: null,
      coAuthors: [],
    },
  ],
  commitCoAuthor: [
    { email: 'user2@example.invalid', externalUserId: null },
    { email: null, externalUserId: 'U_2' },
  ],
  commitStats: [{ sha: SHA, stats }],
  commitDetail: [
    { message: null },
    { message: 'fix: lorem', verification: { status: 'unavailable', reason: 'provider_does_not_support' }, authorDateRaw: '2026-05-01T12:00:00+02:00' },
  ],
  commitDetailEntry: [
    { sha: SHA, detail: { message: 'feat: lorem' } },
    { sha: SHA2, detail: { message: null, authorDateRaw: '2026-05-01T12:00:00+02:00', verification: avail({ verified: false }) } },
  ],
  pullRequestParticipant: [
    { user: author, role: 'reviewer', approved: true, state: 'approved' },
    { user: author, role: 'participant', approved: false, state: null },
    { user: author, role: 'participant', approved: false, state: 'changes_requested' },
  ],
  pullRequestMergeInfo: [
    { mergedAt: avail(T), mergedAtMethod: 'activity_log' },
    { mergedAt: avail(null) },
    { mergedAt: { status: 'unavailable', reason: 'provider_does_not_support' } },
  ],
  pullRequest: [
    {
      externalPullRequestId: 'PR1',
      repo: { externalRepositoryId: 'R1', fullName: 'octocat-1/repo-1' },
      number: 7,
      author,
      title: 'Lorem',
      state: 'merged',
      originalState: 'MERGED',
      isDraft: avail(false),
      createdAt: T,
      updatedAt: T,
      mergedAt: avail(T),
      mergedAtMethod: 'native',
      closedAt: avail(null),
      commitCount: avail(2),
      stats,
    },
    {
      externalPullRequestId: 'PR2',
      repo: { externalRepositoryId: 'R1', fullName: 'octocat-1/repo-1' },
      number: 8,
      author,
      title: null,
      state: 'merged',
      originalState: 'MERGED',
      isDraft: { status: 'unavailable', reason: 'provider_does_not_support' },
      createdAt: T,
      mergedAt: { status: 'not_collected' },
      closedAt: avail(T),
      commitCount: { status: 'not_collected' },
      stats,
      participants: [{ user: author, role: 'reviewer', approved: true, state: 'approved' }],
    },
  ],
  review: [
    { reviewer: author, state: 'approved', eventDate: avail(T) },
    { externalId: 'RV1', reviewer: author, state: 'dismissed', eventDate: { status: 'not_collected', reason: 'out_of_range' } },
  ],
  reviewComment: [{ externalId: 'C1', author, createdAt: T, kind: 'inline' }],
  language: [
    { language: 'TypeScript', kind: 'bytes', value: 1234 },
    { language: 'Go', kind: 'percentage', value: 12.5 },
  ],
  contributionDay: [{ date: '2026-02-28', count: 0 }],
  contributionCalendar: [{ days: [{ date: '2026-02-28', count: 3 }], restrictedContributionsCount: 1 }],
  contributedRepository: [
    { fullName: 'org-1/repo-2', isPrivate: null, source: 'pr_search' },
    { fullName: 'org-1/repo-3', externalRepositoryId: 'R3', isPrivate: true, source: 'contributions' },
  ],
  viewer: [
    {
      externalAccountId: 'U_1',
      username: 'octocat-1',
      instanceBaseUrl: 'https://example.com',
      emails: avail([{ email: 'user1@example.invalid', verified: true }]),
    },
    {
      externalAccountId: 'U_2',
      username: 'octocat-2',
      displayName: 'User Two',
      instanceBaseUrl: 'https://example.com',
      emails: avail([]),
    },
    {
      externalAccountId: 'U_3',
      username: 'octocat-3',
      displayName: '',
      instanceBaseUrl: 'https://example.com',
      emails: { status: 'unavailable', reason: 'forbidden', detail: 'scope' },
    },
  ],
};

const first = <K extends DtoSchemaName>(k: K) => VALID[k][0] as Record<string, unknown>;

/** Invalid variants: [schema, description, value, expected path fragment]. */
const INVALID: Array<[DtoSchemaName, string, unknown, string]> = [
  ['repository', 'unknown key', { ...first('repository'), stars: 3 }, '(root): unrecognized_keys stars'],
  ['repository', 'undefined optional', { ...first('repository'), defaultBranch: undefined }, 'defaultBranch'],
  ['repository', 'missing description', (({ description: _d, ...rest }) => rest)(first('repository')), 'description'],
  ['repository', 'bad visibility', { ...first('repository'), visibility: 'secret' }, 'visibility'],
  ['repository', 'non-UTC instant', { ...first('repository'), createdAt: '2026-05-01T10:00:00+02:00' }, 'createdAt'],
  ['repository', 'bad availability', { ...first('repository'), isFork: { status: 'available' } }, 'isFork'],
  ['branch', 'short sha', { name: 'main', tipSha: 'abc1234' }, 'tipSha'],
  ['branch', 'uppercase sha', { name: 'main', tipSha: 'A'.repeat(40) }, 'tipSha'],
  ['branch', 'empty name', { name: '', tipSha: SHA }, 'name'],
  ['commit', 'bad parent', { ...first('commit'), parentShas: ['x'] }, 'parentShas.[0]'],
  ['commit', 'bad author key', { ...first('commit'), author: { ...author, login: 'x' } }, 'author: unrecognized_keys login'],
  ['commit', 'undefined coAuthors', { ...first('commit'), coAuthors: undefined }, 'coAuthors'],
  ['commit', 'coAuthors not an array', { ...first('commit'), coAuthors: 'user2@example.invalid' }, 'coAuthors: invalid_type'],
  [
    'commit',
    'more than 20 co-authors',
    { ...first('commit'), coAuthors: Array.from({ length: 21 }, (_, i) => ({ email: `user${i}@example.invalid`, externalUserId: null })) },
    'coAuthors: too_big',
  ],
  ['commit', 'co-author with a name', { ...first('commit'), coAuthors: [{ email: 'user2@example.invalid', externalUserId: null, name: 'User Two' }] }, 'coAuthors.[0]: unrecognized_keys name'],
  ['commit', 'co-author with a login', { ...first('commit'), coAuthors: [{ email: null, externalUserId: 'U_2', login: 'octocat-2' }] }, 'coAuthors.[0]: unrecognized_keys login'],
  ['commit', 'co-author missing externalUserId', { ...first('commit'), coAuthors: [{ email: 'user2@example.invalid' }] }, 'coAuthors.[0].externalUserId'],
  ['commitCoAuthor', 'empty email', { email: '', externalUserId: null }, 'email: too_small'],
  ['commitCoAuthor', 'empty account id', { email: null, externalUserId: '' }, 'externalUserId: too_small'],
  ['commitCoAuthor', 'missing email', { externalUserId: 'U_2' }, 'email: invalid_type'],
  ['commitStats', 'negative count', { sha: SHA, stats: { ...stats, additions: avail(-1) } }, 'stats.additions'],
  ['commitStats', 'fractional count', { sha: SHA, stats: { ...stats, deletions: avail(1.5) } }, 'stats.deletions'],
  ['pullRequest', 'zero number', { ...first('pullRequest'), number: 0 }, 'number'],
  ['pullRequest', 'bad state', { ...first('pullRequest'), state: 'draft' }, 'state'],
  ['pullRequest', 'bad participant role', { ...first('pullRequest'), participants: [{ user: author, role: 'owner', approved: false, state: null }] }, 'participants.[0].role'],
  ['pullRequest', 'undefined participants', { ...first('pullRequest'), participants: undefined }, 'participants'],
  ['pullRequestParticipant', 'missing approved', { user: author, role: 'reviewer', state: null }, 'approved'],
  ['pullRequestParticipant', 'bad state', { user: author, role: 'reviewer', approved: false, state: 'commented' }, 'state'],
  ['pullRequestParticipant', 'unknown key', { user: author, role: 'reviewer', approved: false, state: null, participatedOn: T }, '(root): unrecognized_keys participatedOn'],
  ['pullRequestMergeInfo', 'non-UTC instant', { mergedAt: avail('2026-05-01T10:00:00+02:00') }, 'mergedAt'],
  ['pullRequestMergeInfo', 'bad method', { mergedAt: avail(T), mergedAtMethod: 'guess' }, 'mergedAtMethod'],
  ['commitDetailEntry', 'short sha', { sha: 'abc1234', detail: { message: null } }, 'sha'],
  ['commitDetailEntry', 'missing detail', { sha: SHA }, 'detail'],
  ['commitDetail', 'missing message', { authorDateRaw: T }, 'message'],
  ['review', 'bad state', { reviewer: author, state: 'lgtm', eventDate: avail(T) }, 'state'],
  ['reviewComment', 'bad kind', { author, createdAt: T, kind: 'thread' }, 'kind'],
  ['language', 'negative value', { language: 'Go', kind: 'bytes', value: -1 }, 'value'],
  ['contributionDay', 'bad date', { date: '2026-02-30', count: 1 }, 'date'],
  ['contributionCalendar', 'bad day', { days: [{ date: '2026-1-1', count: 1 }], restrictedContributionsCount: 0 }, 'days.[0].date'],
  ['contributedRepository', 'bad source', { fullName: 'a/b', isPrivate: false, source: 'events' }, 'source'],
  ['contributedRepository', 'missing isPrivate', { fullName: 'a/b', source: 'pr_search' }, 'isPrivate'],
  ['viewer', 'empty id', { ...first('viewer'), externalAccountId: '' }, 'externalAccountId: too_small'],
  ['viewer', 'missing id', (({ externalAccountId: _i, ...rest }) => rest)(first('viewer')), 'externalAccountId: invalid_type'],
  ['viewer', 'empty username', { ...first('viewer'), username: '' }, 'username: too_small'],
  ['viewer', 'undefined displayName', { ...first('viewer'), displayName: undefined }, 'displayName'],
  ['viewer', 'unknown key', { ...first('viewer'), isBot: false }, '(root): unrecognized_keys isBot'],
  ['viewer', 'legacy id key', { ...first('viewer'), externalUserId: 'U_1' }, '(root): unrecognized_keys externalUserId'],
  ['viewer', 'missing emails', (({ emails: _e, ...rest }) => rest)(first('viewer')), 'emails'],
  ['viewer', 'bad email entry', { ...first('viewer'), emails: avail([{ email: 'user1@example.invalid' }]) }, 'emails.value.[0].verified'],
  ['viewer', 'non-string email', { ...first('viewer'), emails: avail([{ email: 1, verified: true }]) }, 'emails.value.[0].email'],
];

describe('dtoSchemas', () => {
  it('has a schema for every DTO', () => {
    expect(Object.keys(dtoSchemas).sort()).toEqual(
      [
        'branch',
        'commit',
        'commitCoAuthor',
        'commitDetail',
        'commitDetailEntry',
        'commitStats',
        'contributedRepository',
        'contributionCalendar',
        'contributionDay',
        'language',
        'pullRequest',
        'pullRequestMergeInfo',
        'pullRequestParticipant',
        'repository',
        'review',
        'reviewComment',
        'viewer',
      ].sort(),
    );
  });

  it.each(Object.entries(VALID).flatMap(([k, values]) => values.map((v, i) => [k as DtoSchemaName, i, v] as const)))(
    '%s sample %i is valid',
    (key, _i, value) => {
      expect(parseDto(dtoSchemas[key] as never, value)).toEqual(value);
    },
  );

  it.each(INVALID)('%s rejects %s', (key, _name, value, fragment) => {
    try {
      parseDto(dtoSchemas[key] as never, value);
      expect.unreachable();
    } catch (e) {
      expect(isProviderFailure(e)).toBe(true);
      if (!isProviderFailure(e) || e.error.kind !== 'InvalidResponse') throw e;
      expect(e.error.detail).toMatch(/^invalid DTO: /);
      expect(e.error.detail).toContain(fragment);
    }
  });
});

describe('not_collected reasons', () => {
  const pr = (commitCount: unknown) => ({
    externalPullRequestId: 'PR3',
    repo: { externalRepositoryId: 'R1', fullName: 'octocat-1/repo-1' },
    number: 9,
    author,
    title: null,
    state: 'open',
    originalState: 'OPEN',
    isDraft: avail(false),
    createdAt: T,
    mergedAt: avail(null),
    closedAt: avail(null),
    commitCount,
    stats,
  });

  it.each(['disabled_by_user', 'not_synced_yet', 'expensive_opt_in', 'out_of_range', 'out_of_scope'])('accepts %s', (reason) => {
    const value = pr({ status: 'not_collected', reason });
    expect(parseDto(dtoSchemas.pullRequest, value)).toEqual(value);
  });

  it('accepts out_of_scope on a third-party pull request commit count', () => {
    const parsed = parseDto(dtoSchemas.pullRequest, pr({ status: 'not_collected', reason: 'out_of_scope' }));
    expect(parsed.commitCount).toEqual({ status: 'not_collected', reason: 'out_of_scope' });
  });

  it('rejects a reason outside the closed union', () => {
    expect(() => parseDto(dtoSchemas.pullRequest, pr({ status: 'not_collected', reason: 'not_relevant' }))).toThrow();
  });
});

describe('viewer schema', () => {
  it('matches the getViewer contract type exactly', () => {
    type Viewer = ProviderAccount & { emails: ViewerEmails };
    type Out = z.output<typeof dtoSchemas.viewer>;
    expectTypeOf<Out>().toExtend<Viewer>();
    expectTypeOf<Viewer>().toExtend<Out>();
    const sample: Viewer = { externalAccountId: 'U_1', username: 'octocat-1', instanceBaseUrl: 'https://example.com', emails: avail([]) };
    const parsed: Viewer = parseDto(dtoSchemas.viewer, sample);
    expect(parsed).toEqual(sample);
  });

  it('never echoes viewer values in its failure detail', () => {
    const value = { externalAccountId: '', username: 'octocat-secretish', displayName: 7, instanceBaseUrl: 'https://example.com', emails: avail([{ email: 'hidden@example.invalid', verified: 'yes' }]) };
    try {
      parseDto(dtoSchemas.viewer, value);
      expect.unreachable();
    } catch (e) {
      if (!isProviderFailure(e) || e.error.kind !== 'InvalidResponse') throw e;
      expect(e.error.detail).toBe(
        'invalid DTO: externalAccountId: too_small; displayName: invalid_type; emails.value.[0].verified: invalid_type',
      );
      for (const leak of ['octocat-secretish', 'hidden@example.invalid', 'example.com', 'yes']) expect(e.error.detail).not.toContain(leak);
    }
  });
});

describe('parseDto', () => {
  it('reports paths and codes, never values', () => {
    const secretish = 'user-secret-value@example.invalid';
    const value = { ...first('repository'), name: 42, description: { text: secretish }, webUrl: '' };
    try {
      parseDto(dtoSchemas.repository, value);
      expect.unreachable();
    } catch (e) {
      if (!isProviderFailure(e) || e.error.kind !== 'InvalidResponse') throw e;
      expect(e.error.detail).toBe('invalid DTO: name: invalid_type; description: invalid_type; webUrl: too_small');
      expect(e.error.detail).not.toContain(secretish);
      expect(e.message).toBe('InvalidResponse');
    }
  });

  it('reports a root-level type error', () => {
    try {
      parseDto(dtoSchemas.branch, 'nope');
      expect.unreachable();
    } catch (e) {
      if (!isProviderFailure(e) || e.error.kind !== 'InvalidResponse') throw e;
      expect(e.error.detail).toBe('invalid DTO: (root): invalid_type');
    }
  });

  it('caps the report at ten issues', () => {
    const days = Array.from({ length: 13 }, () => ({ date: 'x', count: 1 }));
    try {
      parseDto(dtoSchemas.contributionCalendar, { days, restrictedContributionsCount: 0 });
      expect.unreachable();
    } catch (e) {
      if (!isProviderFailure(e) || e.error.kind !== 'InvalidResponse') throw e;
      expect(e.error.detail.split('; ')).toHaveLength(10);
      expect(e.error.detail).toMatch(/ \(\+3 more\)$/);
    }
  });
});
