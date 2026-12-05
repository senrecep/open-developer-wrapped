import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Frontier, type WalkRow } from './traversal.js';

const OLD_BEFORE = '2025-01-01T00:00:00.000Z';
const OLD = '2024-06-01T00:00:00.000Z';
const NEW = '2025-06-01T00:00:00.000Z';

type Graph = Map<string, { parents: string[]; old: boolean }>;

class MemSource {
  readonly rows = new Map<string, WalkRow>();
  get(sha: string): WalkRow | undefined {
    return this.rows.get(sha);
  }
  store(g: Graph, sha: string): void {
    if (this.rows.has(sha)) return;
    const n = g.get(sha);
    if (n === undefined) return;
    this.rows.set(sha, {
      parents: n.parents,
      committerDate: n.old ? OLD : NEW,
      closed: false,
      oldRun: null,
      isBoundary: false,
    });
  }
}

/** Walks `tip` the way the engine does: provider pages in BFS order from the tip, arriving `pageSize` rows at a time. */
function walk(
  g: Graph,
  src: MemSource,
  tip: string,
  k: number,
  pageSize: number,
): Map<string, { oldRun: number; isBoundary: boolean }> {
  const f = new Frontier(src, tip, { oldBefore: OLD_BEFORE, boundaryK: k });
  const order: string[] = [];
  const seen = new Set<string>([tip]);
  for (let i = 0; i < order.length || i === 0; i++) {
    const sha = i === 0 ? tip : order[i];
    if (i === 0) order.push(tip);
    for (const p of g.get(sha as string)?.parents ?? []) {
      if (!seen.has(p)) {
        seen.add(p);
        order.push(p);
      }
    }
  }
  for (let i = 0; i < order.length && !f.done; i += pageSize) {
    const page = order.slice(i, i + pageSize);
    for (const s of page) src.store(g, s);
    f.arrive(page);
  }
  expect(f.done).toBe(true);
  const out = new Map<string, { oldRun: number; isBoundary: boolean }>();
  for (const c of f.completion()) {
    out.set(c.sha, { oldRun: c.oldRun, isBoundary: c.isBoundary });
    const row = src.rows.get(c.sha) as WalkRow;
    src.rows.set(c.sha, {
      ...row,
      closed: true,
      oldRun: c.oldRun,
      isBoundary: c.isBoundary,
    });
  }
  return out;
}

const graphArb = fc
  .array(
    fc.record({
      parents: fc.array(fc.nat(), { maxLength: 2 }),
      old: fc.boolean(),
    }),
    { minLength: 2, maxLength: 40 },
  )
  .map((nodes) => {
    const g: Graph = new Map();
    nodes.forEach((n, i) => {
      const parents = i === 0 ? [] : [...new Set(n.parents.map((p) => `c${p % i}`))];
      g.set(`c${i}`, { parents, old: n.old });
    });
    return g;
  });

function closedSet(src: MemSource): Set<string> {
  return new Set([...src.rows].filter(([, r]) => r.closed).map(([s]) => s));
}

describe('Frontier', () => {
  it('stops at a boundary after K old rows and resumes no further', () => {
    const g: Graph = new Map();
    for (let i = 0; i < 10; i++) g.set(`c${i}`, { parents: i === 0 ? [] : [`c${i - 1}`], old: i < 8 });
    const src = new MemSource();
    const closed = walk(g, src, 'c9', 3, 100);
    expect(closed.get('c9')).toEqual({ oldRun: 0, isBoundary: false });
    expect(closed.get('c7')).toEqual({ oldRun: 1, isBoundary: false });
    expect(closed.get('c5')).toEqual({ oldRun: 3, isBoundary: true });
    expect(closed.has('c4')).toBe(false);
  });

  it('marks the children of an abandoned parent as boundaries', () => {
    const g: Graph = new Map([['c1', { parents: ['c0'], old: false }]]);
    const src = new MemSource();
    src.store(g, 'c1');
    const f = new Frontier(src, 'c1', { oldBefore: OLD_BEFORE, boundaryK: 3 });
    expect(f.pendingShas()).toEqual(['c0']);
    expect([...f.abandonPending()]).toEqual([['c0', ['c1']]]);
    expect(f.completion()).toEqual([{ sha: 'c1', oldRun: 0, isBoundary: true }]);
  });

  it('property: page size does not change the closed rows of a walk', () => {
    fc.assert(
      fc.property(graphArb, fc.integer({ min: 1, max: 7 }), (g, size) => {
        const tip = `c${g.size - 1}`;
        const a = walk(g, new MemSource(), tip, 3, 1000);
        const b = walk(g, new MemSource(), tip, 3, size);
        expect([...b].sort()).toEqual([...a].sort());
      }),
      { numRuns: 200, seed: 20260701 },
    );
  });

  it('property: incremental walks close a superset of a fresh walk (rev4 A/B, extended history)', () => {
    fc.assert(
      fc.property(graphArb, fc.array(fc.nat(), { minLength: 1, maxLength: 4 }), fc.nat(), (g, tipPicks, splitPick) => {
        const n = g.size;
        const split = 1 + (splitPick % (n - 1));
        // First sync sees commits c0..c(split-1); the second sync sees the whole graph.
        const first: Graph = new Map([...g].filter(([s]) => Number(s.slice(1)) < split));
        const tips1 = [`c${split - 1}`, ...tipPicks.map((t) => `c${t % split}`)];
        const tips2 = [`c${n - 1}`, ...tipPicks.map((t) => `c${t % n}`)];
        const inc = new MemSource();
        for (const t of tips1) walk(first, inc, t, 3, 3);
        for (const t of tips2) walk(g, inc, t, 3, 3);
        const fresh = new MemSource();
        for (const t of tips2) walk(g, fresh, t, 3, 3);
        const incClosed = closedSet(inc);
        for (const sha of closedSet(fresh)) expect(incClosed.has(sha)).toBe(true);
      }),
      { numRuns: 200, seed: 20260702 },
    );
  });

  it('rev4 case A: a branch tip on main below main boundary reopens the cut-off history', () => {
    const g: Graph = new Map();
    for (let i = 0; i < 10; i++) g.set(`c${i}`, { parents: i === 0 ? [] : [`c${i - 1}`], old: i < 8 });
    const src = new MemSource();
    walk(g, src, 'c9', 2, 100); // boundary at c6
    const branch = walk(g, src, 'c3', 2, 100); // tip below the boundary
    expect(branch.get('c3')).toEqual({ oldRun: 0, isBoundary: false });
    expect(branch.get('c1')).toEqual({ oldRun: 2, isBoundary: true });
  });

  it('rev4 case B: a branch forked below the boundary walks its own history', () => {
    const g: Graph = new Map();
    for (let i = 0; i < 10; i++) g.set(`c${i}`, { parents: i === 0 ? [] : [`c${i - 1}`], old: i < 8 });
    g.set('b0', { parents: ['c2'], old: false });
    const src = new MemSource();
    walk(g, src, 'c9', 2, 100);
    const branch = walk(g, src, 'b0', 2, 100);
    expect(branch.has('c2')).toBe(true);
    expect(branch.get('c1')).toEqual({ oldRun: 2, isBoundary: true });
  });

  it('interrupted listing: abandoning and re-walking later still closes the fresh set', () => {
    fc.assert(
      fc.property(graphArb, fc.nat(), (g, cut) => {
        const tip = `c${g.size - 1}`;
        const inc = new MemSource();
        const f = new Frontier(inc, tip, {
          oldBefore: OLD_BEFORE,
          boundaryK: 3,
        });
        const order = [...g.keys()].reverse();
        const stop = cut % order.length;
        for (const s of order.slice(0, stop)) inc.store(g, s);
        f.arrive(order.slice(0, stop));
        // The listing broke off: nothing is closed and the next sync walks again from the tip.
        walk(g, inc, tip, 3, 4);
        const fresh = new MemSource();
        walk(g, fresh, tip, 3, 4);
        expect(closedSet(inc)).toEqual(closedSet(fresh));
      }),
      { numRuns: 200, seed: 20260703 },
    );
  });
});
