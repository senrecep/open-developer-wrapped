// EC11 (§16 P2, §12.4): the frontier walk through the real sync engine and SQLite store. Random histories with
// rebases, force-pushes, merges of old branches, skewed committer dates, branch create/delete, random sync
// schedules and branch orders, kills at random pages with and without cursor loss, and a pinned developer timezone.
// Interrupted branch listings and rev4 cases A (a branch tip on the default branch below its boundary) and B (a branch
// forked below that boundary) are generated too, and also pinned as examples. For every SHA a fresh sync of the final
// state stores above its boundary, the incremental database must hold the same `reachable`, `on_default_branch`,
// commit attribution and analytics inputs (canonical commit and observation). `on_default_branch` is also checked
// exactly against the default branch's own window computed from the world model (§12.4 step 5): rows below a boundary
// that one database happens to store (an earlier, deeper walk, K12, or a page fetched past a boundary) do not change
// it. The two examples at the end pin both shapes.
import type { BranchDTO, CommitDTO } from '@odw/provider-sdk';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BASE_URL, createHarness, PROVIDER, repo, sha, type Harness } from '../test-support/harness.js';
import { addMs, initialRangeStart, MS_PER_DAY } from '../time.js';

const K = 3;
const TZ = 'Pacific/Kiritimati'; // UTC+14: local and UTC calendar days differ for half of each day
const MAIN = 'main';
/** Author kinds: the provider account, a confirmed email, a suggested (viewer API) email, someone else. */
const AUTHORS = [
  { externalUserId: 'ext-k1', username: 'octocat' },
  { email: 'Dev@Example.test' },
  { email: 'octo@example.test' },
  { externalUserId: 'stranger-1', username: 'hubot', email: 'someone@example.test' },
] as const;

interface Node {
  parents: number[];
  old: boolean;
  author: number;
}

interface World {
  nodes: Map<number, Node>;
  branches: Map<string, number>;
  next: number;
  branchSeq: number;
}

type Op =
  | { t: 'add'; b: number; olds: boolean[]; authors: number[] }
  | { t: 'create'; from: number; depth: number }
  | { t: 'delete'; b: number }
  | { t: 'force'; b: number; depth: number; olds: boolean[]; authors: number[] }
  | { t: 'merge'; b: number; old: boolean }
  | { t: 'sync'; kill: { page: number; cursorLoss: boolean } | null; order: number; partial: boolean };

const commitsArb = fc.array(fc.tuple(fc.boolean(), fc.nat(AUTHORS.length - 1)), { minLength: 1, maxLength: 6 });
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ b: fc.nat(), c: commitsArb }).map(({ b, c }) => ({ t: 'add' as const, b, olds: c.map((x) => x[0]), authors: c.map((x) => x[1]) })) },
  { weight: 2, arbitrary: fc.record({ from: fc.nat(), depth: fc.nat(8) }).map((r) => ({ t: 'create' as const, ...r })) },
  { weight: 1, arbitrary: fc.record({ b: fc.nat() }).map((r) => ({ t: 'delete' as const, ...r })) },
  {
    weight: 2,
    arbitrary: fc
      .record({ b: fc.nat(), depth: fc.integer({ min: 1, max: 6 }), c: commitsArb })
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

function names(w: World): string[] {
  return [...w.branches.keys()].sort();
}

function firstParentAncestor(w: World, tip: number, depth: number): number {
  let cur = tip;
  for (let i = 0; i < depth; i++) {
    const p = w.nodes.get(cur)?.parents[0];
    if (p === undefined) break;
    cur = p;
  }
  return cur;
}

function append(w: World, base: number | null, olds: boolean[], authors: number[]): number {
  let tip = base;
  olds.forEach((old, i) => {
    const n = w.next++;
    w.nodes.set(n, { parents: tip === null ? [] : [tip], old, author: authors[i] ?? 0 });
    tip = n;
  });
  return tip as number;
}

function apply(w: World, op: Exclude<Op, { t: 'sync' }>): void {
  const all = names(w);
  const pick = (i: number) => all[i % all.length] as string;
  switch (op.t) {
    case 'add': {
      const b = pick(op.b);
      w.branches.set(b, append(w, w.branches.get(b) as number, op.olds, op.authors));
      return;
    }
    case 'create': {
      if (w.branches.size >= 5) return;
      w.branches.set(`b${w.branchSeq++}`, firstParentAncestor(w, w.branches.get(pick(op.from)) as number, op.depth));
      return;
    }
    case 'delete': {
      const b = pick(op.b);
      if (b !== MAIN) w.branches.delete(b);
      return;
    }
    case 'force': {
      // A rebase or force-push: the branch restarts below its tip, the old commits become unreachable from it.
      const b = pick(op.b);
      const base = firstParentAncestor(w, w.branches.get(b) as number, op.depth);
      w.branches.set(b, append(w, base, op.olds, op.authors));
      return;
    }
    case 'merge': {
      const b = pick(op.b);
      if (b === MAIN) return;
      const n = w.next++;
      w.nodes.set(n, { parents: [w.branches.get(MAIN) as number, w.branches.get(b) as number], old: op.old, author: 0 });
      w.branches.set(MAIN, n);
      return;
    }
  }
}

/** The SHAs reachable from `tips` in the world itself, the ground truth for reachability. */
function ancestors(w: World, tips: number[]): Set<string> {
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

function toCommit(n: number, node: Node, dates: { old: string; fresh: string }): CommitDTO {
  const at = addMs(node.old ? dates.old : dates.fresh, n * 60_000);
  const a = AUTHORS[node.author] as (typeof AUTHORS)[number];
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

/** Publishes the world as the provider's state; `order` rotates the branch listing order. */
function publish(h: Harness, w: World, order: number): void {
  const now = h.clock.now();
  const oldBefore = addMs(initialRangeStart(now, TZ), -30 * MS_PER_DAY);
  const dates = { old: addMs(oldBefore, -200 * MS_PER_DAY), fresh: addMs(oldBefore, 60 * MS_PER_DAY) };
  const list = names(w).map((name): BranchDTO => ({ name, tipSha: sha((w.branches.get(name) as number) + 1) }));
  const r = order % list.length;
  h.script.graphs = new Map([
    [
      'r1',
      {
        branches: [...list.slice(r), ...list.slice(0, r)],
        commits: [...w.nodes].map(([n, node]) => toCommit(n, node, dates)),
      },
    ],
  ]);
}

function setup(): Harness {
  const h = createHarness({ repos: [repo(1)] });
  h.addConnection('k1');
  const s = h.handle.sqlite;
  s.prepare('UPDATE developer SET timezone = ? WHERE id = ?').run(TZ, 'dev-1');
  s.prepare(
    `INSERT INTO identity_alias (id, developer_id, kind, email_norm, status, source, confirmed_at)
     VALUES ('alias-mail', 'dev-1', 'email', 'dev@example.test', 'confirmed', 'manual', '2026-01-01T00:00:00.000Z')`,
  ).run();
  return h;
}

async function runSync(
  h: Harness,
  kill: { page: number; cursorLoss: boolean } | null,
  partial = false,
): Promise<void> {
  const e = h.engine(undefined, { boundaryK: K });
  let calls = 0;
  let hit!: () => void;
  const reached = new Promise<void>((r) => (hit = r));
  if (kill !== null)
    h.script.beforeCommitsPage = (_info, signal) => {
      if (calls++ !== kill.page) return undefined;
      hit();
      return new Promise<void>((_r, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    };
  if (partial) h.script.partialBranches = new Set(['r1']);
  e.start();
  e.requestSync('k1', 'manual');
  await Promise.race([e.settled(), reached]);
  await e.stop(); // the process dies; a killed walk resumes from its stored cursor in the next run
  delete h.script.beforeCommitsPage;
  delete h.script.partialBranches;
  if (kill !== null) {
    // Simulate a hard crash too: a job left running is requeued at boot.
    h.handle.sqlite.prepare("UPDATE sync_job SET state = 'running' WHERE state = 'queued'").run();
    h.reopen();
  }
  // Cursor loss: the next run's resume cursors are rejected as stale and the walks restart from their tips.
  h.script.staleCursors = kill?.cursorLoss === true;
}

async function finish(h: Harness): Promise<void> {
  const e = h.engine(undefined, { boundaryK: K });
  e.start();
  await e.settled();
  e.requestSync('k1', 'manual');
  await e.settled();
  await e.stop();
  h.script.staleCursors = false;
}

interface Row {
  sha: string;
  closed: number;
  reachable: number;
  on_default_branch: number;
  path: string | null;
}

/** The analytics inputs of a SHA: its canonical commit and every observation of it, without fetch timestamps. */
function analyticsInputs(h: Harness, s: string): unknown {
  const db = h.handle.sqlite;
  return {
    canonical:
      db
        .prepare('SELECT is_merge, activity_at, activity_at_kind, stats_lines_status, stats_files_status FROM canonical_commit WHERE sha = ?')
        .get(s) ?? null,
    observations: db
      .prepare(
        `SELECT author_email_norm, author_user_id, author_login, committer_email_norm, author_date_status, author_date,
                committer_date_status, committer_date, provider_date, provider_date_kind, parent_shas_json, message_mode,
                message_text, conventional_type
         FROM commit_observation WHERE sha = ? ORDER BY connection_id, repository_id`,
      )
      .all(s),
  };
}

/**
 * The default branch's own window in the world (§12.4 step 5): every SHA a from-scratch walk of the default tip alone
 * labels, its boundary rows included. Labels: 0 at the tip and at every new commit, otherwise 1 + the minimum over
 * the children on the walk; parents of an old commit labeled ≥ K are not followed. Computed from the world, never
 * from either database.
 */
function defaultWindow(w: World): Set<string> {
  const tip = w.branches.get(MAIN) as number;
  const label = new Map<number, number>([[tip, 0]]);
  const queue = [tip];
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i] as number;
    const l = label.get(n) as number;
    const node = w.nodes.get(n) as Node;
    if (node.old && l >= K) continue;
    for (const p of node.parents) {
      const pl = (w.nodes.get(p) as Node).old ? l + 1 : 0;
      const cur = label.get(p);
      if (cur === undefined || pl < cur) {
        label.set(p, pl);
        queue.push(p);
      }
    }
  }
  return new Set([...label.keys()].map((n) => sha(n + 1)));
}

/** The default branch's first-parent chain, newest first. */
function mainChain(w: World): number[] {
  const chain: number[] = [];
  let cur: number | undefined = w.branches.get(MAIN);
  while (cur !== undefined) {
    chain.push(cur);
    cur = w.nodes.get(cur)?.parents[0];
  }
  return chain;
}

/**
 * Counts the rev4 shapes in the current world: case A, a branch tip on the default branch with at least K old
 * commits right above it on the first-parent chain (below the default walk's boundary unless a merged branch gives a
 * shorter old run), and case B, a branch whose first-parent history leaves the default chain at such a commit.
 */
function rev4Cases(w: World): { a: number; b: number } {
  const chain = mainChain(w);
  const oldAbove = new Map<number, number>();
  let run = 0;
  for (const n of chain) {
    oldAbove.set(n, run);
    run = w.nodes.get(n)?.old === true ? run + 1 : 0;
  }
  let a = 0;
  let b = 0;
  for (const [name, tip] of w.branches) {
    if (name === MAIN) continue;
    if ((oldAbove.get(tip) ?? -1) >= K) {
      a++;
      continue;
    }
    let cur: number | undefined = tip;
    while (cur !== undefined && !oldAbove.has(cur)) cur = w.nodes.get(cur)?.parents[0];
    if (cur !== undefined && (oldAbove.get(cur) ?? -1) >= K) b++;
  }
  return { a, b };
}

function rows(h: Harness, aboveBoundaryOnly: boolean): Map<string, Row> {
  const list = h.handle.sqlite
    .prepare(
      `SELECT s.sha, s.closed, s.reachable, s.on_default_branch, a.attribution_path AS path FROM repo_seen_sha s
       LEFT JOIN commit_attribution a ON a.sha = s.sha AND a.developer_id = 'dev-1'
       ${aboveBoundaryOnly ? 'WHERE s.closed = 1 AND s.is_boundary = 0' : ''}`,
    )
    .all() as Row[];
  return new Map(list.map((r) => [r.sha, r]));
}

describe('frontier walk through the sync engine (EC11)', () => {
  it('property: incremental syncs agree with a fresh sync above its boundary', async () => {
    let boundaries = 0;
    let kills = 0;
    let partials = 0;
    let caseA = 0;
    let caseB = 0;
    await fc.assert(
      fc.asyncProperty(
        commitsArb,
        fc.array(opArb, { minLength: 1, maxLength: 12 }),
        fc.nat(),
        async (initial, ops, finalOrder) => {
          const w: World = { nodes: new Map(), branches: new Map(), next: 0, branchSeq: 0 };
          w.branches.set(MAIN, append(w, null, initial.map((x) => x[0]), initial.map((x) => x[1])));
          const inc = setup();
          const fresh = setup();
          try {
            for (const op of ops) {
              if (op.t !== 'sync') {
                apply(w, op);
                continue;
              }
              publish(inc, w, op.order);
              if (op.kill !== null) kills++;
              if (op.partial) partials++;
              const cases = rev4Cases(w);
              caseA += cases.a;
              caseB += cases.b;
              await runSync(inc, op.kill, op.partial);
            }
            publish(inc, w, finalOrder);
            await finish(inc);
            publish(fresh, w, 0);
            await finish(fresh);
            const want = rows(fresh, true);
            const got = rows(inc, false);
            boundaries += [...rows(fresh, false).keys()].filter((s) => !want.has(s)).length;
            const window = defaultWindow(w);
            for (const [s, r] of want) {
              const g = got.get(s);
              expect(g, s).toBeDefined();
              expect({ reachable: g?.reachable, path: g?.path }, s).toEqual({ reachable: r.reachable, path: r.path });
              expect(analyticsInputs(inc, s), `${s} analytics inputs`).toEqual(analyticsInputs(fresh, s));
              // `on_default_branch` is the default branch's own window in both databases, so they agree everywhere.
              const onDefault = window.has(s) ? 1 : 0;
              expect(r.on_default_branch, `${s} fresh on default`).toBe(onDefault);
              expect(g?.on_default_branch, `${s} incremental on default`).toBe(onDefault);
              expect(g?.on_default_branch, `${s} on default equals fresh`).toBe(r.on_default_branch);
            }
            expect(want.size).toBeGreaterThan(0);
          } finally {
            inc.close();
            fresh.close();
          }
        },
      ),
      { numRuns: 200, seed: 20261205 },
    );
    // The generators must actually reach every shape, or the property proves little.
    expect(boundaries).toBeGreaterThan(0);
    expect(kills).toBeGreaterThan(0);
    expect(partials).toBeGreaterThan(0);
    expect(caseA).toBeGreaterThan(0);
    expect(caseB).toBeGreaterThan(0);
  }, 600_000);

  /** Default branch c0..c10 (c0..c7 old, so with K = 3 its walk's boundary is c5); `x` forks at c2 (case B). */
  function belowBoundaryWorld(): World {
    const w: World = { nodes: new Map(), branches: new Map(), next: 0, branchSeq: 0 };
    const olds = [true, true, true, true, true, true, true, true, false, false, false];
    w.branches.set(MAIN, append(w, null, olds, olds.map(() => 0)));
    w.branches.set('x', append(w, 2, [false], [0]));
    return w;
  }

  it('rev4 case A through the engine: a branch tip below the default boundary walks its own history', async () => {
    const w = belowBoundaryWorld();
    w.branches.delete('x');
    w.branches.set('a', 4); // a tip on the default branch below its boundary c5
    const h = setup();
    try {
      publish(h, w, 0);
      await finish(h);
      const got = rows(h, false);
      // The default walk stops at c5; the walk of `a` starts at c4 with run 0 and stops at its own boundary c1.
      // c5 is the last row of the default branch's own window; the rows below it belong to `a`'s walk only.
      expect(got.get(sha(6))).toMatchObject({ reachable: 1, on_default_branch: 1 });
      expect(h.handle.sqlite.prepare('SELECT is_boundary FROM repo_seen_sha WHERE sha = ?').get(sha(6))).toEqual({ is_boundary: 1 });
      for (const n of [4, 3, 2]) expect(got.get(sha(n + 1)), `c${n}`).toMatchObject({ reachable: 1, on_default_branch: 0 });
      expect(h.handle.sqlite.prepare('SELECT is_boundary FROM repo_seen_sha WHERE sha = ?').get(sha(2))).toEqual({ is_boundary: 1 });
    } finally {
      h.close();
    }
  });

  it('rev4 case B through the engine: rows an earlier, deeper walk kept do not widen on_default_branch (K12)', async () => {
    const w = belowBoundaryWorld();
    // Incremental: first with `a` at c4 (case A), which stores c4 and c3; then `a` is deleted.
    const inc = setup();
    const fresh = setup();
    try {
      w.branches.set('a', 4);
      publish(inc, w, 0);
      await finish(inc);
      w.branches.delete('a');
      publish(inc, w, 1);
      await finish(inc);
      publish(fresh, w, 0);
      await finish(fresh);
      const want = rows(fresh, true);
      const got = rows(inc, false);
      const c2 = sha(3);
      // The fresh sync stores c2 through `x` only (closed, not a boundary); c3 and c4 are never fetched.
      expect(want.get(c2)).toMatchObject({ reachable: 1, on_default_branch: 0 });
      expect(rows(fresh, false).has(sha(5))).toBe(false);
      // The incremental database kept c4 and c3 from the walk of `a`, a path from c5 to c2. c2 is on the default
      // branch in the world, but below the default branch's own window (boundary c5), so both databases say 0.
      expect(got.has(sha(5))).toBe(true);
      expect(got.get(c2)).toMatchObject({ reachable: 1, on_default_branch: 0 });
      expect(ancestors(w, [w.branches.get(MAIN) as number]).has(c2)).toBe(true);
      // Every field equals the fresh sync above its boundary.
      for (const [s, r] of want) {
        expect(
          { reachable: got.get(s)?.reachable, path: got.get(s)?.path, on_default_branch: got.get(s)?.on_default_branch },
          s,
        ).toEqual({ reachable: r.reachable, path: r.path, on_default_branch: r.on_default_branch });
        expect(analyticsInputs(inc, s), s).toEqual(analyticsInputs(fresh, s));
      }
    } finally {
      inc.close();
      fresh.close();
    }
  });

  it('a page fetched past the boundary does not widen on_default_branch (K12)', async () => {
    // A shrunk counterexample of the property while the default pass followed every stored row. Default branch c0 (new), c1 (new),
    // c2..c4 (old), c5..c7 (new); `b0` forks at c0. Pages hold two commits.
    const w: World = { nodes: new Map(), branches: new Map(), next: 0, branchSeq: 0 };
    w.branches.set(MAIN, append(w, null, [false, false, true, true, true, false, false, false], Array(8).fill(0)));
    w.branches.set('b0', append(w, 0, [false], [0])); // c8
    const inc = setup();
    const fresh = setup();
    try {
      publish(inc, w, 0);
      await finish(inc);
      w.branches.set(MAIN, append(w, w.branches.get(MAIN) as number, [false], [0])); // c9
      w.branches.set('b0', append(w, 0, [false], [0])); // c10: b0 force-pushed onto c0 again
      publish(inc, w, 0);
      await finish(inc);
      publish(fresh, w, 0);
      await finish(fresh);
      const c0 = sha(1);
      const c1 = sha(2);
      // Fresh: the default stream pages [c9 c7] [c6 c5] [c4 c3] [c2 c1]; c2 is the boundary, c1 arrives on its page
      // stored but never walked. The default pass stops at the boundary c2 and does not follow c1 to c0.
      expect(rows(fresh, false).get(c1)).toMatchObject({ closed: 0 });
      expect(rows(fresh, true).get(c0)).toMatchObject({ reachable: 1, on_default_branch: 0 });
      // Incremental: the first default stream paged [c7 c6] [c5 c4] [c3 c2] and stopped at the boundary c2.
      expect(rows(inc, false).has(c1)).toBe(false);
      expect(rows(inc, false).get(c0)).toMatchObject({ reachable: 1, on_default_branch: 0 });
      expect(ancestors(w, [w.branches.get(MAIN) as number]).has(c0)).toBe(true);
    } finally {
      inc.close();
      fresh.close();
    }
  });
});
