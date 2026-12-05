// The commit-graph world model of the EC11 frontier property (§16 P2, §12.4), shared with other packages' end-to-end
// tests: random histories with rebases, force-pushes, merges of old branches, skewed committer dates and branch
// create/delete, published as the scripted provider's state of one repository. Synthetic data only.
import type { BranchDTO, CommitDTO } from '@odw/provider-sdk';
import fc from 'fast-check';
import { addMs, initialRangeStart, MS_PER_DAY } from '../time.js';
import { BASE_URL, createHarness, PROVIDER, repo, sha, type Harness } from './harness.js';

/** Boundary threshold K of the frontier walks these worlds are synced with. */
export const FRONTIER_K = 3;
/** UTC+14: local and UTC calendar days differ for half of each day. */
export const FRONTIER_TZ = 'Pacific/Kiritimati';
export const FRONTIER_MAIN = 'main';
/** The connection and external repository id a frontier harness syncs. */
export const FRONTIER_CONNECTION = 'k1';
export const FRONTIER_REPO = 'r1';

/** Author kinds: the provider account, a confirmed email, a suggested (viewer API) email, someone else. */
export const FRONTIER_AUTHORS = [
  { externalUserId: 'ext-k1', username: 'octocat' },
  { email: 'Dev@Example.test' },
  { email: 'octo@example.test' },
  { externalUserId: 'stranger-1', username: 'hubot', email: 'someone@example.test' },
] as const;

export interface WorldNode {
  parents: number[];
  /** Committer date before rangeStart − 30 d. */
  old: boolean;
  /** Index into FRONTIER_AUTHORS. */
  author: number;
}

export interface FrontierWorld {
  nodes: Map<number, WorldNode>;
  /** Branch name -> tip node. */
  branches: Map<string, number>;
  next: number;
  branchSeq: number;
  /** Branch listing rotation of the last publishWorld call. */
  order: number;
}

export type WorldOp =
  | { t: 'add'; b: number; olds: boolean[]; authors: number[] }
  | { t: 'create'; from: number; depth: number }
  | { t: 'delete'; b: number }
  | { t: 'force'; b: number; depth: number; olds: boolean[]; authors: number[] }
  | { t: 'merge'; b: number; old: boolean }
  | { t: 'sync'; kill: { page: number; cursorLoss: boolean } | null; order: number; partial: boolean };

/** A run of new commits: [old, author index] each. */
export const worldCommitsArb = fc.array(fc.tuple(fc.boolean(), fc.nat(FRONTIER_AUTHORS.length - 1)), {
  minLength: 1,
  maxLength: 6,
});

export const worldOpArb: fc.Arbitrary<WorldOp> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc
      .record({ b: fc.nat(), c: worldCommitsArb })
      .map(({ b, c }) => ({ t: 'add' as const, b, olds: c.map((x) => x[0]), authors: c.map((x) => x[1]) })),
  },
  { weight: 2, arbitrary: fc.record({ from: fc.nat(), depth: fc.nat(8) }).map((r) => ({ t: 'create' as const, ...r })) },
  { weight: 1, arbitrary: fc.record({ b: fc.nat() }).map((r) => ({ t: 'delete' as const, ...r })) },
  {
    weight: 2,
    arbitrary: fc
      .record({ b: fc.nat(), depth: fc.integer({ min: 1, max: 6 }), c: worldCommitsArb })
      .map(({ b, depth, c }) => ({ t: 'force' as const, b, depth, olds: c.map((x) => x[0]), authors: c.map((x) => x[1]) })),
  },
  { weight: 2, arbitrary: fc.record({ b: fc.nat(), old: fc.boolean() }).map((r) => ({ t: 'merge' as const, ...r })) },
  {
    weight: 3,
    arbitrary: fc
      .record({
        kill: fc.option(fc.record({ page: fc.nat(12), cursorLoss: fc.boolean() }), { nil: null }),
        order: fc.nat(),
        // The branch listing breaks off after its first branch: the run stays incomplete (§12.4 step 5).
        partial: fc.boolean(),
      })
      .map((r) => ({ t: 'sync' as const, ...r })),
  },
);

/** Appends commits on top of `base` (a root when null); returns the new tip. */
export function appendCommits(w: FrontierWorld, base: number | null, olds: boolean[], authors: number[]): number {
  let tip = base;
  olds.forEach((old, i) => {
    const n = w.next++;
    w.nodes.set(n, { parents: tip === null ? [] : [tip], old, author: authors[i] ?? 0 });
    tip = n;
  });
  return tip as number;
}

/**
 * A world with only the default branch: `initial` commits ([old, author] each, oldest first), or one new commit by
 * the provider account when omitted.
 */
export function newWorld(initial: ReadonlyArray<readonly [boolean, number]> = [[false, 0]]): FrontierWorld {
  const w: FrontierWorld = { nodes: new Map(), branches: new Map(), next: 0, branchSeq: 0, order: 0 };
  w.branches.set(
    FRONTIER_MAIN,
    appendCommits(
      w,
      null,
      initial.map((x) => x[0]),
      initial.map((x) => x[1]),
    ),
  );
  return w;
}

function names(w: FrontierWorld): string[] {
  return [...w.branches.keys()].sort();
}

function firstParentAncestor(w: FrontierWorld, tip: number, depth: number): number {
  let cur = tip;
  for (let i = 0; i < depth; i++) {
    const p = w.nodes.get(cur)?.parents[0];
    if (p === undefined) break;
    cur = p;
  }
  return cur;
}

/** Applies a history change. A 'sync' op changes nothing here: the caller publishes and syncs. */
export function applyWorldOp(w: FrontierWorld, op: WorldOp): void {
  const all = names(w);
  const pick = (i: number) => all[i % all.length] as string;
  switch (op.t) {
    case 'add': {
      const b = pick(op.b);
      w.branches.set(b, appendCommits(w, w.branches.get(b) as number, op.olds, op.authors));
      return;
    }
    case 'create': {
      if (w.branches.size >= 5) return;
      w.branches.set(`b${w.branchSeq++}`, firstParentAncestor(w, w.branches.get(pick(op.from)) as number, op.depth));
      return;
    }
    case 'delete': {
      const b = pick(op.b);
      if (b !== FRONTIER_MAIN) w.branches.delete(b);
      return;
    }
    case 'force': {
      // A rebase or force-push: the branch restarts below its tip, the old commits become unreachable from it.
      const b = pick(op.b);
      const base = firstParentAncestor(w, w.branches.get(b) as number, op.depth);
      w.branches.set(b, appendCommits(w, base, op.olds, op.authors));
      return;
    }
    case 'merge': {
      const b = pick(op.b);
      if (b === FRONTIER_MAIN) return;
      const n = w.next++;
      w.nodes.set(n, {
        parents: [w.branches.get(FRONTIER_MAIN) as number, w.branches.get(b) as number],
        old: op.old,
        author: 0,
      });
      w.branches.set(FRONTIER_MAIN, n);
      return;
    }
    case 'sync':
      return;
  }
}

/** The SHAs reachable from `tips` in the world itself, the ground truth for reachability. */
export function worldAncestors(w: FrontierWorld, tips: number[]): Set<string> {
  const seen = new Set<number>();
  const stack = [...tips];
  while (stack.length > 0) {
    const n = stack.pop() as number;
    if (seen.has(n)) continue;
    seen.add(n);
    stack.push(...(w.nodes.get(n)?.parents ?? []));
  }
  return new Set([...seen].map((n) => sha(n + 1)));
}

function toCommit(n: number, node: WorldNode, dates: { old: string; fresh: string }): CommitDTO {
  const at = addMs(node.old ? dates.old : dates.fresh, n * 60_000);
  const a = FRONTIER_AUTHORS[node.author] as (typeof FRONTIER_AUTHORS)[number];
  return {
    sha: sha(n + 1),
    parentShas: node.parents.map((p) => sha(p + 1)),
    author: { provider: PROVIDER, instanceBaseUrl: BASE_URL, ...a },
    authorDate: { status: 'available', value: at },
    committerDate: { status: 'available', value: at },
    providerDate: at,
    providerDateKind: 'committer',
    message: `feat: change ${n}`,
  } as CommitDTO;
}

/** Publishes the world as the provider's state of FRONTIER_REPO; `order` rotates the branch listing order. */
export function publishWorld(h: Harness, w: FrontierWorld, order: number): void {
  w.order = order;
  const now = h.clock.now();
  const oldBefore = addMs(initialRangeStart(now, FRONTIER_TZ), -30 * MS_PER_DAY);
  const dates = { old: addMs(oldBefore, -200 * MS_PER_DAY), fresh: addMs(oldBefore, 60 * MS_PER_DAY) };
  const list = names(w).map((name): BranchDTO => ({ name, tipSha: sha((w.branches.get(name) as number) + 1) }));
  const r = order % list.length;
  h.script.graphs = new Map([
    [
      FRONTIER_REPO,
      {
        branches: [...list.slice(r), ...list.slice(0, r)],
        commits: [...w.nodes].map(([n, node]) => toCommit(n, node, dates)),
      },
    ],
  ]);
}

/**
 * A harness for frontier worlds: repository FRONTIER_REPO on connection FRONTIER_CONNECTION, the developer in
 * FRONTIER_TZ with a confirmed email alias, and a current engine walking with boundary K = FRONTIER_K.
 */
export function createFrontierHarness(): Harness {
  const h = createHarness({ repos: [repo(1)] }, { commitWalk: { boundaryK: FRONTIER_K } });
  h.addConnection(FRONTIER_CONNECTION);
  const s = h.handle.sqlite;
  s.prepare('UPDATE developer SET timezone = ? WHERE id = ?').run(FRONTIER_TZ, 'dev-1');
  s.prepare(
    `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at)
     VALUES ('alias-mail', 'dev-1', 'email', 'dev@example.test', 'confirmed', 'manual', '2026-01-01T00:00:00.000Z')`,
  ).run();
  return h;
}

/**
 * Publishes `w` in its last published order and runs one sync of FRONTIER_CONNECTION on the harness's current
 * engine: requestSync, then settled(). The engine is started when needed and left running.
 */
export async function syncWorld(h: Harness, w: FrontierWorld): Promise<void> {
  publishWorld(h, w, w.order);
  const e = h.engine;
  e.start();
  await e.settled();
  e.requestSync(FRONTIER_CONNECTION, 'manual');
  await e.settled();
}

/** SHAs a walk closed above its boundary in one repository (internal repository id). */
export function aboveBoundaryShas(h: Harness, repositoryId: string): Set<string> {
  const list = h.handle.sqlite
    .prepare('SELECT sha FROM repo_seen_sha WHERE repository_id = ? AND closed = 1 AND is_boundary = 0')
    .all(repositoryId) as Array<{ sha: string }>;
  return new Set(list.map((r) => r.sha));
}
