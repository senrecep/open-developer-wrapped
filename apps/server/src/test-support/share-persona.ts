// A stored dataset full of private markers for the share allow-list tests (P6, §11.5). Every private value the
// database can hold for a report starts with `zz-`: the developer's email (a confirmed alias and the commit author
// email), the commit author name, stored commit messages, stored pull request titles, repository descriptions, and
// the private repositories' owner and names. A share must carry none of them unless the options reveal a name; the
// composer lists the private names. All values are synthetic (example.com, octocat-style logins).
import type { DatabaseHandle } from '@odw/db';
import { seedCommit, seedConnection, seedEmailAlias, seedLanguage, seedPr, seedRepo, seedSha, seedSync } from './seed.js';

export const SHARE_MARKER_PREFIX = 'zz-';
export const SHARE_MARKERS = {
  email: 'zz-marker-mail@example.com',
  authorName: 'zz-author-marker',
  message: 'zz-message-marker: rotate the staging secrets',
  title: 'zz-title-marker: internal migration',
  description: 'zz-description-marker: customer integration',
  org: 'zz-org-marker',
} as const;

export interface ShareRepoSpec {
  id: string;
  fullName: string;
  visibility: 'public' | 'private' | 'internal';
  /** Commits by the developer in 2025, on distinct days. */
  commits: number;
}

/** In commit order: the private ordinals are 1 = private-1 (40), 2 = private-2 (30), 3 = private-3 (10). */
export const SHARE_REPOS: readonly ShareRepoSpec[] = [
  { id: 'repo-priv-1', fullName: `${SHARE_MARKERS.org}/zz-private-marker-1`, visibility: 'private', commits: 40 },
  { id: 'repo-priv-2', fullName: `${SHARE_MARKERS.org}/zz-private-marker-2`, visibility: 'private', commits: 30 },
  { id: 'repo-public', fullName: 'octo-org/public-tool', visibility: 'public', commits: 25 },
  { id: 'repo-priv-3', fullName: `${SHARE_MARKERS.org}/zz-private-marker-3`, visibility: 'private', commits: 10 },
];

export const SHARE_PRIVATE_NAMES: readonly string[] = SHARE_REPOS.filter((r) => r.visibility !== 'public').map((r) => r.fullName);
export const SHARE_PUBLIC_NAME = 'octo-org/public-tool';

export const SHARE_PERSONA = { connectionId: 'conn-share', login: 'octocat', externalAccountId: '583231' } as const;

const DAY_MS = 86_400_000;

/** Runs an UPDATE that must touch exactly one row, so a marker can never silently fail to be written. */
function exactlyOne(result: { changes: number }, what: string): void {
  if (result.changes !== 1) throw new Error(`share persona: ${what} touched ${result.changes} rows`);
}

/** The n-th commit day of a repository: spread over 2025, distinct per repository index and n. */
function commitDay(repoIndex: number, n: number): string {
  const offset = (n * 7 + repoIndex * 2) % 364;
  return new Date(Date.UTC(2025, 0, 1) + offset * DAY_MS + (9 + repoIndex) * 3_600_000).toISOString();
}

/**
 * Seeds the marker dataset: one connection, four repositories (three private under the marker owner, one public),
 * 105 commits by the developer's marker email with stored messages, two pull requests with stored titles, languages,
 * and a finished sync covering 2025.
 */
export function seedSharePersona(handle: Pick<DatabaseHandle, 'db' | 'sqlite'>): void {
  const { db, sqlite } = handle;
  const p = SHARE_PERSONA;
  const conn = seedConnection(handle, { id: p.connectionId, login: p.login, externalAccountId: p.externalAccountId });
  seedEmailAlias(db, 'alias-marker', SHARE_MARKERS.email, 'confirmed');
  const setRepo = sqlite.prepare('UPDATE repository SET full_name = ? WHERE id = ?');
  const setCanonical = sqlite.prepare(
    "UPDATE canonical_repository SET full_name = ?, visibility = ?, description_status = 'available', description = ? WHERE id = ?",
  );
  const setMessage = sqlite.prepare("UPDATE commit_observation SET message_mode = 'stored', message_text = ? WHERE sha = ?");
  SHARE_REPOS.forEach((repo, r) => {
    const name = repo.fullName.split('/')[1] ?? repo.fullName;
    seedRepo(db, { id: repo.id, connectionId: conn, name, pushedAt: '2025-12-20T09:00:00.000Z' });
    exactlyOne(setRepo.run(repo.fullName, repo.id), `repository ${repo.id}`);
    exactlyOne(setCanonical.run(repo.fullName, repo.visibility, SHARE_MARKERS.description, `c-${repo.id}`), `canonical repository ${repo.id}`);
    for (let n = 0; n < repo.commits; n++) {
      const sha = seedSha(0x10000 * (r + 1) + n);
      seedCommit(db, { connectionId: conn, repositoryId: repo.id, sha, at: commitDay(r, n), authorEmail: SHARE_MARKERS.email, authorName: SHARE_MARKERS.authorName });
      exactlyOne(setMessage.run(`${SHARE_MARKERS.message} #${n}`, sha), `message of ${sha}`);
    }
    seedSync(db, { connectionId: conn, repositoryId: repo.id, finishedAt: '2026-12-01T06:00:00.000Z', rangeStart: '2025-01-01T00:00:00.000Z' });
  });
  const setTitle = sqlite.prepare("UPDATE pull_request SET title_mode = 'stored', title_text = ? WHERE id = ?");
  for (const [repositoryId, number] of [
    ['repo-priv-1', 1],
    ['repo-public', 2],
  ] as const) {
    seedPr(db, {
      connectionId: conn,
      repositoryId,
      number,
      createdAt: '2025-06-02T10:00:00.000Z',
      mergedAt: '2025-06-03T10:00:00.000Z',
      authorUserId: p.externalAccountId,
      authorLogin: p.login,
    });
    exactlyOne(setTitle.run(SHARE_MARKERS.title, `pr-${repositoryId}-${number}`), `title of ${repositoryId}#${number}`);
  }
  seedLanguage(db, { repositoryId: 'repo-priv-1', language: 'TypeScript', bytes: 9000, asOf: '2025-12-31' });
  seedLanguage(db, { repositoryId: 'repo-public', language: 'Go', bytes: 3000, asOf: '2025-12-31' });
}
