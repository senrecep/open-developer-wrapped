// Co-authored commits (§10.2, P8): commits authored by someone else in which the developer appears as a
// `Co-authored-by` trailer. Read from the seen-graph co-author rows, never added to a total.
import { available, notCollected, type Availability, type CivilDate, type ConnectionId, type ContributorRef, type Measured, type ProviderId, type Sha } from '@odw/domain';
import { localDateOrNull } from './calendar.js';
import { matchRef } from './canonical.js';
import type { Facts } from './facts.js';
import { gated, type Gate } from './gates.js';
import type { AnalyticsInput, AnalyticsParams, CoAuthorRow } from './types.js';
import { inWindow, type Window } from './window.js';

/**
 * The co-authored count over `input.coAuthorRows`. A SHA counts once (deduplicated across repositories and forks) when
 * one of its rows is in the period and in scope (selected, not excluded, on the scoped branch), the SHA is not a merge,
 * not attributed to the developer (by an observation, a manual attribution, or the row's own author fields), and a
 * co-author matches a confirmed alias: an email alias by normalised email, or a provider_account alias by external
 * user id under the provider and instance of the row's connection.
 *
 * Coverage is per repository over candidate rows (the developer's own commits are not candidates): total = in-scope
 * repositories with an in-period candidate row, plus the filtered repositories (their others' commits are never
 * listed); available = those whose every in-period candidate row was parsed, filtered ones excluded. No parsed
 * in-period row at all (own or candidate, or no rows) is `not_collected`. A failing capability gate keeps its reason.
 */
export function coAuthoredCommits(
  input: AnalyticsInput,
  params: AnalyticsParams,
  facts: Facts,
  commitGate: ReturnType<Gate['check']>,
  w: Window,
): Availability<Measured<number>> {
  return gated(commitGate, () => measure(input, params, facts, w));
}

function measure(input: AnalyticsInput, params: AnalyticsParams, facts: Facts, w: Window): Availability<Measured<number>> {
  const rows = input.coAuthorRows;
  if (rows === undefined) return notCollected();
  const { selection, build, aliases } = facts;
  const inScopeRepo = (r: string): boolean => selection.isSelected(r) && !selection.isExcluded(r);

  // sha_set (default): a SHA seen in any excluded repository leaves every aggregate, as for commit totals.
  const excludedShas = new Set<Sha>();
  if (params.exclusionMode === 'sha_set') {
    const mark = (repositoryId: string, sha: Sha): void => {
      if (selection.isExcluded(repositoryId)) excludedShas.add(sha.toLowerCase() as Sha);
    };
    for (const r of rows) mark(r.repositoryId, r.sha);
    for (const r of input.repoShas) mark(r.repositoryId, r.sha);
    for (const [sha, repos] of build.repoMembership) for (const r of repos) mark(r, sha);
  }

  const manual = new Set<string>();
  for (const m of input.manualAttributions) if (m.attributionPath === 'manual' && m.developerId === input.developer.id) manual.add(m.sha.toLowerCase());

  // Instance of each connection, from its repositories' provenance.
  const instanceOf = new Map<ConnectionId, string>();
  for (const r of input.repositories) if (!instanceOf.has(r.connectionId)) instanceOf.set(r.connectionId, r.source.instanceBaseUrl);
  for (const o of input.observations) if (!instanceOf.has(o.connectionId)) instanceOf.set(o.connectionId, o.source.instanceBaseUrl);

  const ref = (row: CoAuthorRow, email: string | null | undefined, userId: string | null | undefined): ContributorRef | null => {
    const provider: ProviderId | undefined = selection.providerOfConnection(row.connectionId);
    const instanceBaseUrl = instanceOf.get(row.connectionId);
    const out: ContributorRef = { provider: provider ?? '', instanceBaseUrl: instanceBaseUrl ?? '' };
    // An account id only matches under a known provider and instance; an email matches on its own.
    if (userId !== null && userId !== undefined && userId !== '' && provider !== undefined && instanceBaseUrl !== undefined) out.externalUserId = userId;
    if (email !== null && email !== undefined && email.trim() !== '') out.email = email;
    return out.externalUserId === undefined && out.email === undefined ? null : out;
  };
  const matches = (r: ContributorRef | null): boolean => r !== null && matchRef(r, aliases) !== null;

  const asOfMs = params.asOf === undefined ? null : Date.parse(params.asOf);
  const periodDate = (row: CoAuthorRow, sha: Sha): CivilDate | null => {
    const canonical = build.commits.get(sha);
    let at: string;
    if (canonical !== undefined) at = canonical.activityAt;
    else {
      const basis = params.dateBasis === 'author' ? row.authorAt : row.committerAt;
      at = basis ?? row.at;
    }
    if (asOfMs !== null && Date.parse(at) > asOfMs) return null;
    return localDateOrNull(at, params.timezone);
  };

  const filtered = new Set((input.filteredRepositoryIds ?? []).filter(inScopeRepo));
  const totalRepos = new Set<string>(filtered);
  const unparsedRepos = new Set<string>(filtered);
  let parsedRows = 0;
  const counted = new Set<Sha>();
  for (const row of rows) {
    const sha = row.sha.toLowerCase() as Sha;
    if (!inScopeRepo(row.repositoryId) || excludedShas.has(sha)) continue;
    if (selection.scopeOf(row.repositoryId) === 'default_branch' && row.onDefaultBranch === false) continue;
    if (row.isMerge === true || build.commits.get(sha)?.isMerge === true) continue;
    const date = periodDate(row, sha);
    if (date === null || !inWindow(date, w)) continue;
    // The developer's own commits are never candidates, so their trailers do not affect coverage either.
    if (build.attribution.has(sha) || manual.has(sha) || matches(ref(row, row.authorEmailNorm, row.authorUserId))) {
      if (row.coAuthors !== null) parsedRows += 1;
      continue;
    }
    totalRepos.add(row.repositoryId);
    if (row.coAuthors === null) {
      unparsedRepos.add(row.repositoryId);
      continue;
    }
    parsedRows += 1;
    if (!counted.has(sha) && row.coAuthors.some((c) => matches(ref(row, c.email, c.externalUserId)))) counted.add(sha);
  }
  if (parsedRows === 0) return notCollected();
  let availableRepos = 0;
  for (const r of totalRepos) if (!unparsedRepos.has(r)) availableRepos += 1;
  return available({ value: counted.size, coverage: { available: availableRepos, total: totalRepos.size } });
}
