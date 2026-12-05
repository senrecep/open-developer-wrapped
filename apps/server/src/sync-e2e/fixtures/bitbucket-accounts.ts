// Synthetic Bitbucket accounts for the server end-to-end tests, built in code: the main account (one workspace, a
// repository with a feature-branch merge and two pull requests), the P2-A2 exclude cases, a workspace the token may not
// list, a mirror of the GitHub fixture repository, and seeded random commit graphs. Every value is invented
// (example.com addresses, octocat-style names, made-up UUIDs, hex SHAs) and the token is assembled at runtime.
import { bbSha, type BbUserJson, type BbWorld, type BbWorldCommit, type BbWorldRepo } from './bitbucket-world.js';

/** The account username (an Atlassian account email) the API token is sent with. */
export const BB_USERNAME = 'octocat-bb@example.com';
/** The viewer's Bitbucket nickname: the connection login. */
export const BB_LOGIN = 'octocat-bb';
export const BB_WORKSPACE = 'octo-works';

/** An Atlassian-API-token-shaped synthetic token, built at runtime. */
export function bbSyntheticToken(): string {
  return ['ATATT3x', 'E2e', 'Synthetic', '0'.repeat(24), 'Fixture'].join('');
}

export const BB_VIEWER: BbUserJson = {
  type: 'user',
  uuid: '{0b0b0b0b-0000-4000-8000-000000000001}',
  account_id: '000000:0b0b0b0b-0000-4000-8000-000000000001',
  nickname: BB_LOGIN,
  display_name: 'Octocat BB',
};
export const BB_OTHER: BbUserJson = {
  type: 'user',
  uuid: '{0b0b0b0b-0000-4000-8000-000000000002}',
  account_id: '000000:0b0b0b0b-0000-4000-8000-000000000002',
  nickname: 'octocat-bb-2',
  display_name: 'Octocat BB Two',
};
const VIEWER_RAW = `Octocat BB <${BB_USERNAME}>`;
const OTHER_RAW = 'Octocat BB Two <octocat-bb-2@example.com>';

function account(repos: BbWorldRepo[], workspaces: BbWorld['workspaces'] = [{ slug: BB_WORKSPACE, uuid: '{0b0b0b0b-0000-4000-8000-0000000000a1}' }]): BbWorld {
  return {
    username: BB_USERNAME,
    token: bbSyntheticToken(),
    viewer: BB_VIEWER,
    emails: [{ email: BB_USERNAME, is_confirmed: true }],
    workspaces,
    repos,
  };
}

const mine = (n: number, parents: number[], date: string, diffstat?: BbWorldCommit['diffstat']): BbWorldCommit => ({
  hash: bbSha(n),
  parents: parents.map(bbSha),
  date,
  authorRaw: VIEWER_RAW,
  user: BB_VIEWER,
  message: `feat: change ${n}`,
  ...(diffstat !== undefined ? { diffstat } : {}),
});

/** The repository of the main account. */
export const BB_MAIN_REPO = `${BB_WORKSPACE}/hello-bb`;
/** Merge commit 0x104 (skipped by line stats). */
export const BB_MERGE_SHA = bbSha(0x104);

/**
 * main: 101 ← 102 ← 104 (merge of 102 and 103) ← 105 (someone else's); feature/x: 102 ← 103. Pull request #1 (the
 * viewer's, merged, approved by someone else) and #2 (someone else's, open, approved and commented on by the viewer).
 */
export function bbMainWorld(): BbWorld {
  return account([
    {
      workspace: BB_WORKSPACE,
      slug: 'hello-bb',
      uuid: '{0b0b0b0b-0000-4000-8000-0000000000b1}',
      name: 'hello-bb',
      mainbranch: 'main',
      language: 'TypeScript',
      branches: { main: bbSha(0x105), 'feature/x': bbSha(0x103) },
      commits: [
        mine(0x101, [], '2026-03-01T09:00:00+03:00', [{ added: 10, removed: 0 }]),
        mine(0x102, [0x101], '2026-03-02T09:00:00+03:00', [
          { added: 3, removed: 1 },
          { added: 2, removed: 2 },
        ]),
        mine(0x103, [0x102], '2026-03-03T09:00:00+03:00', [{ added: 4, removed: 0 }]),
        mine(0x104, [0x102, 0x103], '2026-03-04T09:00:00+03:00', [{ added: 7, removed: 7 }]),
        { hash: bbSha(0x105), parents: [bbSha(0x104)], date: '2026-03-05T09:00:00+00:00', authorRaw: OTHER_RAW, user: BB_OTHER, message: 'fix: tidy', diffstat: [{ added: 1, removed: 1 }] },
      ],
      pullRequests: [
        {
          id: 1,
          title: 'Add feature x',
          state: 'MERGED',
          author: BB_VIEWER,
          createdOn: '2026-03-03T10:00:00.000000+00:00',
          updatedOn: '2026-03-04T10:00:00.000000+00:00',
          mergedOn: '2026-03-04T09:30:00.000000+00:00',
          approvals: [{ user: BB_OTHER, date: '2026-03-04T08:00:00.000000+00:00' }],
          commits: [bbSha(0x103)],
          comments: [{ id: 11, user: BB_OTHER, createdOn: '2026-03-03T12:00:00.000000+00:00', inline: true }],
        },
        {
          id: 2,
          title: 'Tidy',
          state: 'OPEN',
          author: BB_OTHER,
          createdOn: '2026-03-05T10:00:00.000000+00:00',
          updatedOn: '2026-03-06T10:00:00.000000+00:00',
          approvals: [{ user: BB_VIEWER, date: '2026-03-06T09:00:00.000000+00:00' }],
          commits: [bbSha(0x105)],
          comments: [{ id: 21, user: BB_VIEWER, createdOn: '2026-03-06T08:00:00.000000+00:00' }],
        },
      ],
    },
  ]);
}

// ---------- P2-A2 exclude cases ----------

const OLD = '2020-03-01T00:00:00+00:00';
export const EXCLUDE_REPO = `${BB_WORKSPACE}/exclude-bb`;

/**
 * main: 1 ← 2 ← 3 ← 4 (old) ← 5 ← 6 (new). Case A adds branch `old` at 2 (below main's boundary); case B adds `fork`:
 * 2 ← 8 ← 9 ← 10 (new commits forked below the boundary).
 */
export function bbExcludeWorld(kase: 'A' | 'B'): BbWorld {
  const commits = [
    mine(1, [], OLD),
    mine(2, [1], OLD),
    mine(3, [2], OLD),
    mine(4, [3], OLD),
    mine(5, [4], '2026-02-05T00:00:00+00:00'),
    mine(6, [5], '2026-02-06T00:00:00+00:00'),
  ];
  const branches: Record<string, string> = { main: bbSha(6) };
  if (kase === 'A') branches.old = bbSha(2);
  else {
    commits.push(mine(8, [2], '2026-02-08T00:00:00+00:00'), mine(9, [8], '2026-02-09T00:00:00+00:00'), mine(10, [9], '2026-02-10T00:00:00+00:00'));
    branches.fork = bbSha(10);
  }
  const world = account([{ workspace: BB_WORKSPACE, slug: 'exclude-bb', uuid: '{0b0b0b0b-0000-4000-8000-0000000000c1}', name: 'exclude-bb', mainbranch: 'main', branches, commits }]);
  // Two commits a page, so main's walk stops at its boundary (K = 2) before reaching 2.
  world.commitPageSize = 2;
  return world;
}

// ---------- workspace scope ----------

/** A workspace the token is not scoped to: its repository listing answers 403. */
export const BB_DENIED_WORKSPACE = 'octo-denied';

/** The main account plus a second workspace whose repository listing is refused. */
export function bbScopedWorld(status: 403 | 404): BbWorld {
  const w = bbMainWorld();
  w.workspaces.push({ slug: BB_DENIED_WORKSPACE, uuid: '{0b0b0b0b-0000-4000-8000-0000000000a2}', listingStatus: status });
  return w;
}

// ---------- mirror of the GitHub fixture repository ----------

/** The two commits of the GitHub fixture's readable repository, plus one only the mirror has. */
export const MIRROR_SHARED_SHAS = ['a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', 'b2c3d4e5f60718293a4b5c6d7e8f901234567890'] as const;
export const MIRROR_ONLY_SHA = bbSha(0x201);

/**
 * A Bitbucket repository mirroring the GitHub fixture's `hello-example` (same SHAs, author and instants). The author
 * email is confirmed on the viewer's account, so Bitbucket links the commits to it.
 */
export function bbMirrorWorld(): BbWorld {
  const raw = 'Example User <user@example.com>';
  const w = account([
    {
      workspace: BB_WORKSPACE,
      slug: 'hello-example',
      uuid: '{0b0b0b0b-0000-4000-8000-0000000000d1}',
      name: 'hello-example',
      mainbranch: 'main',
      branches: { main: MIRROR_ONLY_SHA },
      commits: [
        { hash: MIRROR_SHARED_SHAS[1], parents: [], date: '2026-05-19T10:00:00+03:00', authorRaw: raw, user: BB_VIEWER, message: 'chore: init' },
        { hash: MIRROR_SHARED_SHAS[0], parents: [MIRROR_SHARED_SHAS[1]], date: '2026-05-20T10:00:00+03:00', authorRaw: raw, user: BB_VIEWER, message: 'feat: greet the example' },
        { hash: MIRROR_ONLY_SHA, parents: [MIRROR_SHARED_SHAS[0]], date: '2026-05-21T10:00:00+03:00', authorRaw: raw, user: BB_VIEWER, message: 'docs: mirror note' },
      ],
    },
  ]);
  w.emails.push({ email: 'user@example.com', is_confirmed: true });
  return w;
}

// ---------- seeded random commit graphs ----------

/** mulberry32: a small deterministic PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The repository of seed `seed` in {@link bbRandomWorld}. */
export const randomRepo = (seed: number): string => `${BB_WORKSPACE}/random-${seed}`;

/**
 * One random commit graph per seed, each in its own repository of one account: commits in creation order, each child
 * strictly later than its parents (old ones in 2020, new ones in 2026, so every ancestor of an old commit is old and a
 * walk meets old commits last), 1–2 parents, and 1–3 extra branches whose tips may sit anywhere. Returns the world
 * and, per repository, the oracle: the new commits some branch reaches.
 */
export function bbRandomWorld(seeds: readonly number[]): { world: BbWorld; expected: Map<string, Set<string>> } {
  const repos: BbWorldRepo[] = [];
  const expected = new Map<string, Set<string>>();
  for (const seed of seeds) {
    const rnd = mulberry32(seed);
    const int = (n: number) => Math.floor(rnd() * n);
    const base = (seed + 1) * 0x10000;
    const total = 8 + int(18);
    const oldCount = 1 + int(Math.max(1, total - 3));
    const commits: BbWorldCommit[] = [];
    for (let i = 0; i < total; i += 1) {
      const parents: number[] = [];
      if (i > 0) {
        parents.push(i - 1 - int(Math.min(i, 3)));
        if (i > 2 && rnd() < 0.25) {
          const second = int(i);
          if (!parents.includes(second)) parents.push(second);
        }
      }
      const k = i - oldCount;
      const date = i < oldCount ? `2020-01-01T00:00:${String(i).padStart(2, '0')}+00:00` : `2026-01-${String(1 + Math.floor(k / 24)).padStart(2, '0')}T${String(k % 24).padStart(2, '0')}:00:00+00:00`;
      commits.push(mine(base + i, parents.map((p) => base + p), date));
    }
    const branches: Record<string, string> = { main: bbSha(base + total - 1) };
    const extra = 1 + int(3);
    for (let b = 0; b < extra; b += 1) branches[`topic-${b}`] = bbSha(base + int(total));
    const slug = `random-${seed}`;
    const uuid = `{0b0b0b0b-0000-4000-8000-${String(seed).padStart(12, '0')}}`;
    repos.push({ workspace: BB_WORKSPACE, slug, uuid, name: slug, mainbranch: 'main', branches, commits });
    const byHash = new Map(commits.map((c) => [c.hash, c]));
    const seen = new Set<string>();
    const stack = Object.values(branches);
    while (stack.length > 0) {
      const sha = stack.pop() as string;
      if (seen.has(sha)) continue;
      seen.add(sha);
      stack.push(...(byHash.get(sha)?.parents ?? []));
    }
    expected.set(randomRepo(seed), new Set([...seen].filter((sha) => !(byHash.get(sha)?.date ?? '').startsWith('2020'))));
  }
  const world = account(repos);
  // Small walk pages, so a boundary can stop a walk between pages.
  world.commitPageSize = 3;
  return { world, expected };
}
