// §10.3 canonical build: one CanonicalCommit per SHA from stored observations, plus order-independent attribution.
import {
  normalizeEmail,
  toSha,
  type Availability,
  type AttributionPath,
  type CanonicalCommit,
  type CommitObservation,
  type ConnectionId,
  type ContributorRef,
  type DateKind,
  type DiffStats,
  type IdentityAliasLink,
  type InstantUtc,
  type ProviderId,
  type Sha,
} from '@odw/domain';
import type { AnalyticsInput, AnalyticsParams, CanonicalBuild } from './types.js';

// ---------- identity ----------

export interface AliasIndex {
  emails: ReadonlySet<string>;
  /** `${provider}\u0000${instanceBaseUrl}\u0000${externalUserId}` */
  accounts: ReadonlySet<string>;
  providersWithAccount: ReadonlySet<ProviderId>;
}

function accountKey(provider: string, baseUrl: string, userId: string): string {
  return `${provider}\u0000${baseUrl}\u0000${userId}`;
}

/** Confirmed aliases only (§10.4); git_name aliases never match. */
export function buildAliasIndex(aliases: readonly IdentityAliasLink[]): AliasIndex {
  const emails = new Set<string>();
  const accounts = new Set<string>();
  const providersWithAccount = new Set<ProviderId>();
  for (const link of aliases) {
    if (link.status !== 'confirmed') continue;
    const a = link.alias;
    if (a.kind === 'email') emails.add(normalizeEmail(a.email));
    else if (a.kind === 'provider_account') {
      accounts.add(accountKey(a.provider, a.instanceBaseUrl, a.externalUserId));
      providersWithAccount.add(a.provider);
    }
  }
  return { emails, accounts, providersWithAccount };
}

/** The path by which a person reference matches a confirmed alias; bots (isBot true) and name-only never match. */
export function matchRef(ref: ContributorRef, idx: AliasIndex): Exclude<AttributionPath, 'manual'> | null {
  if (ref.isBot === true) return null;
  if (ref.externalUserId !== undefined && idx.accounts.has(accountKey(ref.provider, ref.instanceBaseUrl, ref.externalUserId))) {
    return 'provider_account';
  }
  if (ref.email !== undefined && ref.email.trim() !== '' && idx.emails.has(normalizeEmail(ref.email))) return 'email';
  return null;
}

// ---------- ordering ----------

export function providerOf(input: AnalyticsInput): (connectionId: ConnectionId, fallback: ProviderId) => ProviderId {
  const map = new Map<string, ProviderId>();
  for (const c of input.connections) map.set(c.connectionId, c.providerId);
  return (id, fallback) => map.get(id) ?? fallback;
}

export function priorityOf(input: AnalyticsInput): (connectionId: ConnectionId) => number {
  const map = new Map<string, number>();
  for (const c of input.connections) map.set(c.connectionId, c.providerPriority);
  return (id) => map.get(id) ?? Number.MAX_SAFE_INTEGER;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Deterministic order `(providerPriority, connectionId, repositoryId)` (issue 77); full ties fall back to content. */
export function sortObservations(obs: CommitObservation[], priority: (c: ConnectionId) => number): CommitObservation[] {
  const keyed = obs.map((o) => ({ o, p: priority(o.connectionId), json: '' }));
  keyed.sort((a, b) => {
    const d = a.p - b.p || cmpStr(a.o.connectionId, b.o.connectionId) || cmpStr(a.o.repositoryId, b.o.repositoryId);
    if (d !== 0) return d;
    if (a.json === '') a.json = JSON.stringify(a.o);
    if (b.json === '') b.json = JSON.stringify(b.o);
    return cmpStr(a.json, b.json);
  });
  return keyed.map((k) => k.o);
}

function safeSha(s: string): Sha | null {
  try {
    return toSha(s);
  } catch {
    return null;
  }
}

// ---------- canonical build ----------

/** Per-SHA sorted, de-duplicated observations (one per (connection, repository)). Invalid SHAs are skipped. */
export function groupObservations(input: AnalyticsInput): Map<Sha, CommitObservation[]> {
  const priority = priorityOf(input);
  const groups = new Map<Sha, CommitObservation[]>();
  for (const o of input.observations) {
    const sha = safeSha(o.sha);
    if (sha === null) continue;
    const list = groups.get(sha);
    if (list === undefined) groups.set(sha, [o]);
    else list.push(o);
  }
  const out = new Map<Sha, CommitObservation[]>();
  for (const sha of [...groups.keys()].sort()) {
    const sorted = sortObservations(groups.get(sha) ?? [], priority);
    const seen = new Set<string>();
    const unique: CommitObservation[] = [];
    for (const o of sorted) {
      const key = `${o.connectionId}\u0000${o.repositoryId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(o);
    }
    out.set(sha, unique);
  }
  return out;
}

function pickDate(obs: readonly CommitObservation[], basis: 'author' | 'committer'): { at: InstantUtc; kind: DateKind } {
  for (const o of obs) {
    const d = basis === 'author' ? o.authorDate : o.committerDate;
    if (d.status === 'available') return { at: d.value, kind: basis };
  }
  const preferred = obs.find((o) => o.providerDateKind === basis) ?? obs[0];
  if (preferred === undefined) throw new RangeError('empty observation group');
  return { at: preferred.providerDate, kind: preferred.providerDateKind };
}

type StatField = keyof DiffStats;
const STAT_FIELDS: readonly StatField[] = ['additions', 'deletions', 'changedFiles'];

function pickStats(obs: readonly CommitObservation[]): { stats: DiffStats; conflict: boolean } {
  const first = obs[0];
  if (first === undefined) throw new RangeError('empty observation group');
  let conflict = false;
  const pick = (field: StatField): Availability<number> => {
    let chosen: Availability<number> | null = null;
    for (const o of obs) {
      const v = o.stats[field];
      if (v.status !== 'available') continue;
      if (chosen === null) chosen = v;
      else if (chosen.status === 'available' && chosen.value !== v.value) conflict = true;
    }
    return chosen ?? first.stats[field];
  };
  const stats: DiffStats = { additions: pick('additions'), deletions: pick('deletions'), changedFiles: pick('changedFiles') };
  return { stats, conflict };
}

function sameParents(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if ((a[i] ?? '').toLowerCase() !== (b[i] ?? '').toLowerCase()) return false;
  return true;
}

/**
 * §10.3: deterministic, idempotent and order-independent. A SHA is attributed when a stored 'manual' row exists, or
 * when any observation in any repository or connection has a git author matching a confirmed alias and is not a bot
 * (provider_account wins over email). Co-authors and names never attribute.
 */
export function buildCanonical(input: AnalyticsInput, params: Pick<AnalyticsParams, 'dateBasis'>): CanonicalBuild {
  const groups = groupObservations(input);
  const providerFor = providerOf(input);
  const idx = buildAliasIndex(input.aliases);
  const manual = new Set<Sha>();
  for (const m of input.manualAttributions) {
    if (m.attributionPath !== 'manual' || m.developerId !== input.developer.id) continue;
    const sha = safeSha(m.sha);
    if (sha !== null) manual.add(sha);
  }
  const shaRepos = new Map<Sha, Set<string>>();
  for (const r of input.repoShas) {
    const sha = safeSha(r.sha);
    if (sha === null || !groups.has(sha)) continue;
    let set = shaRepos.get(sha);
    if (set === undefined) shaRepos.set(sha, (set = new Set()));
    set.add(r.repositoryId);
  }

  const commits = new Map<Sha, CanonicalCommit>();
  const attribution = new Map<Sha, 'provider_account' | 'email' | 'manual'>();
  const repoMembership = new Map<Sha, readonly string[]>();
  const issues: CanonicalBuild['issues'] = [];

  for (const [sha, obs] of groups) {
    const first = obs[0];
    if (first === undefined) continue;
    if (obs.some((o) => !sameParents(o.parentShas, first.parentShas))) issues.push({ code: 'sha_parent_mismatch', sha });
    const date = pickDate(obs, params.dateBasis);
    const { stats, conflict } = pickStats(obs);
    const providers = [...new Set(obs.map((o) => providerFor(o.connectionId, o.source.provider)))].sort();
    commits.set(sha, {
      sha,
      isMerge: Math.max(...obs.map((o) => o.parentShas.length)) > 1,
      activityAt: date.at,
      activityAtKind: date.kind,
      observationCount: obs.length,
      providers,
      stats,
      statsConflict: conflict,
    });

    let path: 'provider_account' | 'email' | 'manual' | null = manual.has(sha) ? 'manual' : null;
    if (path === null) {
      for (const o of obs) {
        const p = matchRef(o.author, idx);
        if (p === 'provider_account') {
          path = p;
          break;
        }
        if (p === 'email') path = p;
      }
    }
    if (path !== null) attribution.set(sha, path);

    const repos = shaRepos.get(sha) ?? new Set<string>();
    for (const o of obs) repos.add(o.repositoryId);
    repoMembership.set(sha, [...repos].sort());
  }
  return { commits, attribution, repoMembership, issues };
}
