import { available, notCollected, unavailable } from '@odw/domain';
import type { PullRequestRecord } from '@odw/db';
import { describe, expect, it } from 'vitest';
import { FAKE_PROVIDER_ID } from '../test-support/fixtures/provider.js';
import { accountKeyOf, facet, MISSING_VALUE_REASON, toPullRequest, type ConnectionContext, type ConnectionIndex } from './to-domain.js';

const CONN: ConnectionContext = {
  id: 'conn-1' as ConnectionContext['id'],
  provider: FAKE_PROVIDER_ID,
  instanceBaseUrl: 'https://api.example.test',
  fetchedAt: '2026-12-01T06:00:00.000Z' as ConnectionContext['fetchedAt'],
};
const CONNS: ConnectionIndex = new Map([[CONN.id, CONN]]);

function prRow(over: Partial<PullRequestRecord>): PullRequestRecord {
  return {
    id: 'pr-1',
    connectionId: CONN.id,
    repositoryId: 'repo-1',
    number: 2,
    canonicalPullRequestId: 'cpr-1',
    externalId: 'ext-2',
    authorUserId: 'u-other',
    authorLogin: 'octocat-other',
    state: 'open',
    originalState: 'OPEN',
    draftStatus: 'available',
    draftReason: null,
    draft: false,
    createdAt: '2026-03-01T10:00:00.000Z',
    updatedAt: null,
    closedAtStatus: 'available',
    closedAtReason: null,
    closedAt: null,
    commitCountStatus: 'available',
    commitCountReason: null,
    commitCount: 3,
    mergedAtStatus: 'available',
    mergedAtReason: null,
    mergedAt: null,
    mergedAtMethod: null,
    titleMode: 'not_collected',
    titleText: null,
    linesStatus: 'not_collected',
    linesReason: null,
    additions: null,
    deletions: null,
    filesStatus: 'not_collected',
    filesReason: null,
    changedFiles: null,
    sourceBranch: null,
    targetBranch: null,
    sourceJson: '{}',
    fetchedAt: '2026-12-01T06:00:00.000Z',
    ...over,
  };
}

describe('facet', () => {
  it('maps every closed not_collected reason, out_of_scope included', () => {
    for (const reason of ['disabled_by_user', 'not_synced_yet', 'expensive_opt_in', 'out_of_range', 'out_of_scope'] as const) {
      expect(facet('not_collected', reason, null)).toEqual(notCollected(reason));
    }
    expect(facet('not_collected', 'out_of_scope', null)).toEqual({ status: 'not_collected', reason: 'out_of_scope' });
  });

  it('drops a reason outside the closed union instead of carrying it', () => {
    expect(facet('not_collected', 'no_such_reason', null)).toEqual({ status: 'not_collected' });
  });

  it('keeps available and unavailable values', () => {
    expect(facet('available', null, 4)).toEqual(available(4));
    expect(facet('available', null, null)).toEqual(unavailable(MISSING_VALUE_REASON));
    expect(facet('unavailable', 'commit_not_found', null)).toEqual(unavailable('commit_not_found'));
  });
});

describe('toPullRequest', () => {
  it('reads a reviewed-only pull request commit count as not_collected out_of_scope', () => {
    const pr = toPullRequest(prRow({ commitCountStatus: 'not_collected', commitCountReason: 'out_of_scope', commitCount: null }), CONNS);
    expect(pr?.commitCount).toEqual(notCollected('out_of_scope'));
  });

  it('keeps an available commit count', () => {
    expect(toPullRequest(prRow({}), CONNS)?.commitCount).toEqual(available(3));
  });
});

describe('accountKeyOf (P8-A31)', () => {
  // Synthetic provider ids (R12): the key does not depend on which provider it is.
  const row = (instanceBaseUrl: string, externalAccountId = '101', provider = FAKE_PROVIDER_ID) => ({ provider, instanceBaseUrl, externalAccountId });

  it('is one key for two connections of one account on one instance, however the instance root is spelled', () => {
    expect(accountKeyOf(row('https://api.github.com'))).toBe(accountKeyOf(row('https://API.github.com/')));
    expect(accountKeyOf(row('https://example.test/gitlab/'))).toBe(accountKeyOf(row('https://example.test/gitlab')));
  });

  it('tells accounts, instances and providers apart', () => {
    const base = accountKeyOf(row('https://api.github.com'));
    expect(accountKeyOf(row('https://api.github.com', '202'))).not.toBe(base);
    expect(accountKeyOf(row('https://ghe.example.test/api/v3'))).not.toBe(base);
    expect(accountKeyOf(row('https://api.github.com', '101', `${FAKE_PROVIDER_ID}-other`))).not.toBe(base);
  });
});
