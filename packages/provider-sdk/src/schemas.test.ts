import { describe, expect, it } from 'vitest';
import type { ContributorRef } from '@odw/domain';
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
    },
  ],
  commitStats: [{ sha: SHA, stats }],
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
  ['commitStats', 'negative count', { sha: SHA, stats: { ...stats, additions: avail(-1) } }, 'stats.additions'],
  ['commitStats', 'fractional count', { sha: SHA, stats: { ...stats, deletions: avail(1.5) } }, 'stats.deletions'],
  ['pullRequest', 'zero number', { ...first('pullRequest'), number: 0 }, 'number'],
  ['pullRequest', 'bad state', { ...first('pullRequest'), state: 'draft' }, 'state'],
  ['review', 'bad state', { reviewer: author, state: 'lgtm', eventDate: avail(T) }, 'state'],
  ['reviewComment', 'bad kind', { author, createdAt: T, kind: 'thread' }, 'kind'],
  ['language', 'negative value', { language: 'Go', kind: 'bytes', value: -1 }, 'value'],
  ['contributionDay', 'bad date', { date: '2026-02-30', count: 1 }, 'date'],
  ['contributionCalendar', 'bad day', { days: [{ date: '2026-1-1', count: 1 }], restrictedContributionsCount: 0 }, 'days.[0].date'],
  ['contributedRepository', 'bad source', { fullName: 'a/b', isPrivate: false, source: 'events' }, 'source'],
  ['contributedRepository', 'missing isPrivate', { fullName: 'a/b', source: 'pr_search' }, 'isPrivate'],
];

describe('dtoSchemas', () => {
  it('has a schema for every DTO', () => {
    expect(Object.keys(dtoSchemas).sort()).toEqual(
      [
        'branch',
        'commit',
        'commitStats',
        'contributedRepository',
        'contributionCalendar',
        'contributionDay',
        'language',
        'pullRequest',
        'repository',
        'review',
        'reviewComment',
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
