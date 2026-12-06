// Test-only share persona (excluded from the package build by tsconfig): private, internal and public repositories
// whose names, owner, author email, commit messages and pull request titles carry 'zz-…-marker' strings, so a test can
// check that no marker reaches a share unless the owner revealed it. Synthetic data only.
import { available, type RepositoryVisibility } from '@odw/domain';
import { DEFAULT_NOW, DEVELOPER_ID, FixtureBuilder, PROV_ALPHA, PROV_BETA, monthRange, yearParams } from '@odw/analytics/test-support';
import type { AnalyticsInput, AnalyticsParams } from '@odw/analytics';

export const MARKER_PREFIX = 'zz-';
export const MARKER_EMAIL = 'dev@zz-email-marker.example.com';
export const MARKER_ORG = 'zz-org-marker';
export const MARKER_MESSAGE = 'zz-message-marker';
export const MARKER_TITLE = 'zz-title-marker';
export const MARKER_DESCRIPTION = 'zz-description-marker';
export const PRIVATE_NAMES = [1, 2, 3].map((n) => `${MARKER_ORG}/zz-private-marker-${n}`);
export const INTERNAL_NAME = `${MARKER_ORG}/zz-internal-marker`;
export const PUBLIC_NAME = 'octo-org/public-tool';
export const BETA_PUBLIC_NAME = 'octo-org/beta-tool';

export interface SharePersona {
  input: AnalyticsInput;
  params: AnalyticsParams;
  ctx: { displayName: string; kind: 'wrapped' };
}

const NOW = DEFAULT_NOW as string;

/** Spreads `n` commits over the year 2025 (distinct days, varied hours). */
function commits(b: FixtureBuilder, repoId: string, n: number, offset: number): void {
  for (let i = 0; i < n; i += 1) {
    const dayOfYear = (offset + i * 7) % 360;
    const d = new Date(Date.UTC(2025, 0, 1 + dayOfYear, 8 + ((i + offset) % 12), 15));
    b.commit(repoId, d.toISOString().replace('.000Z', 'Z'), { email: MARKER_EMAIL, messageLength: MARKER_MESSAGE.length });
  }
}

function setVisibility(b: FixtureBuilder, repoId: string, visibility: RepositoryVisibility): void {
  const repo = b.repositories.find((r) => r.id === repoId);
  if (repo === undefined) throw new Error(`unknown repo ${repoId}`);
  repo.visibility = visibility;
}

/**
 * The marker persona for 2025: three private repositories and one internal one under MARKER_ORG, a public repository
 * on each of two providers. Commits per repository: private-1 40, private-2 30, public 25, internal 20, private-3 10,
 * beta public 12. Every commit stores MARKER_MESSAGE and every pull request a MARKER_TITLE title.
 */
export function markerPersona(o: { publicOnly?: boolean } = {}): SharePersona {
  const b = new FixtureBuilder().connection('c-alpha', PROV_ALPHA).connection('c-beta', PROV_BETA);
  b.aliases.push({ developerId: DEVELOPER_ID, alias: { kind: 'email', email: MARKER_EMAIL }, status: 'confirmed', source: 'manual' });
  b.repo('pub', 'c-alpha', { fullName: PUBLIC_NAME });
  b.repo('beta', 'c-beta', { fullName: BETA_PUBLIC_NAME });
  commits(b, 'pub', 25, 3);
  commits(b, 'beta', 12, 5);
  b.pr('pub', { number: 1, createdAt: '2025-03-04T10:00:00Z', mergedAt: '2025-03-05T10:00:00Z', authorEmail: MARKER_EMAIL });
  b.language('pub', 'TypeScript', 'bytes', 6000);
  b.language('beta', 'Go', 'bytes', 2000);
  if (o.publicOnly !== true) {
    const priv = [40, 30, 10];
    PRIVATE_NAMES.forEach((fullName, i) => {
      const id = `priv-${i + 1}`;
      b.repo(id, 'c-alpha', { fullName });
      setVisibility(b, id, 'private');
      commits(b, id, priv[i] ?? 0, 11 * (i + 1));
      b.language(id, i === 0 ? 'Rust' : 'TypeScript', 'bytes', 3000);
    });
    b.repo('internal', 'c-alpha', { fullName: INTERNAL_NAME });
    setVisibility(b, 'internal', 'internal');
    commits(b, 'internal', 20, 2);
    b.pr('priv-1', { number: 7, createdAt: '2025-05-06T10:00:00Z', mergedAt: '2025-05-07T09:00:00Z', authorEmail: MARKER_EMAIL });
    b.pr('internal', { number: 8, createdAt: '2025-06-06T10:00:00Z', authorEmail: MARKER_EMAIL });
  }
  for (const repo of b.repositories) b.cells(repo.id, monthRange('2024-12', '2025-12'));
  for (const repo of b.repositories) repo.description = available(MARKER_DESCRIPTION);
  for (const obs of b.observations) obs.message = { mode: 'stored', text: `${MARKER_MESSAGE} ${obs.sha}` };
  for (const pr of b.pullRequests) pr.title = { mode: 'stored', text: `${MARKER_TITLE} ${pr.number}` };
  return { input: b.build(), params: yearParams(2025, NOW), ctx: { displayName: 'Octo Cat', kind: 'wrapped' } };
}
