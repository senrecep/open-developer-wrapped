// The P2 frontier property (EC11) carried through to analytics (§16 P3): random histories with rebases, force-pushes,
// merges of old branches, branch create/delete, interrupted listings and killed walks are synced incrementally into
// one database and once from scratch into another. Over every SHA the fresh sync stores above its boundary, the
// canonical build the dashboard runs on — buildCanonical(loadAnalyticsInput(db)) — must agree: the attributed SHA
// set, activityAt, isMerge and repository membership, and the daily commit counts (civil dates in the developer's
// time zone) for every date whose commits are all above the boundary. Lives here, not in packages/sync, because sync
// tests must not import analytics (rule R7).
import { buildCanonical } from '@odw/analytics';
import type { CanonicalBuild } from '@odw/analytics';
import {
  aboveBoundaryShas,
  applyWorldOp,
  createFrontierHarness,
  FRONTIER_K,
  FRONTIER_TZ,
  newWorld,
  publishWorld,
  syncWorld,
  worldCommitsArb,
  worldOpArb,
  type Harness,
} from '@odw/sync/test-support';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { loadAnalyticsInput } from '../read-model/load-input.js';

const civilDate = new Intl.DateTimeFormat('en-CA', { timeZone: FRONTIER_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/** One sync of the frontier connection on a new engine, optionally killed at a commits page or with a partial branch listing. */
async function runSync(h: Harness, kill: { page: number; cursorLoss: boolean } | null, partial: boolean): Promise<void> {
  const e = h.newEngine(undefined, { boundaryK: FRONTIER_K });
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
  await e.stop();
  delete h.script.beforeCommitsPage;
  delete h.script.partialBranches;
  if (kill !== null) {
    // A hard crash: a job left queued is seen as running at boot and requeued.
    h.handle.sqlite.prepare("UPDATE sync_job SET state = 'running' WHERE state = 'queued'").run();
    h.reopen();
  }
  h.script.staleCursors = kill?.cursorLoss === true;
}

/** A clean final sync on a new engine (the walk completes), then stop. */
async function finish(h: Harness): Promise<void> {
  h.newEngine(undefined, { boundaryK: FRONTIER_K });
  await syncWorldOnCurrent(h);
  await h.engine.stop();
  h.script.staleCursors = false;
}

async function syncWorldOnCurrent(h: Harness): Promise<void> {
  const e = h.engine;
  e.start();
  await e.settled();
  e.requestSync('k1', 'manual');
  await e.settled();
}

interface Canonical {
  build: CanonicalBuild;
  /** Repository id → full name (local ids differ between the two databases). */
  names: Map<string, string>;
}

function canonical(h: Harness): Canonical {
  const input = loadAnalyticsInput(h.db, { now: h.clock.now() });
  return { build: buildCanonical(input, { dateBasis: 'author' }), names: new Map(input.repositories.map((r) => [r.id, r.fullName])) };
}

function repositoryId(h: Harness): string {
  return (h.handle.sqlite.prepare('SELECT id FROM repository').get() as { id: string }).id;
}

/** What the property compares for one SHA. */
function view(c: Canonical, sha: string): unknown {
  const commit = c.build.commits.get(sha as never);
  return {
    attributed: c.build.attribution.has(sha as never),
    activityAt: commit?.activityAt ?? null,
    isMerge: commit?.isMerge ?? null,
    repos: (c.build.repoMembership.get(sha as never) ?? []).map((id) => c.names.get(id) ?? `?${id}`).sort(),
  };
}

/** Civil date → SHAs of every canonical commit on it, and → attributed non-merge commit count. */
function byDate(c: Canonical): { shas: Map<string, Set<string>>; counts: Map<string, number> } {
  const shas = new Map<string, Set<string>>();
  const counts = new Map<string, number>();
  for (const [sha, commit] of c.build.commits) {
    const date = civilDate.format(new Date(commit.activityAt));
    let set = shas.get(date);
    if (set === undefined) shas.set(date, (set = new Set()));
    set.add(sha);
    if (c.build.attribution.has(sha) && !commit.isMerge) counts.set(date, (counts.get(date) ?? 0) + 1);
  }
  return { shas, counts };
}

describe('analytics over incremental and fresh syncs (EC11 carried to analytics)', () => {
  it('property: the canonical build agrees above the fresh sync boundary', async () => {
    let compared = 0;
    let attributed = 0;
    let datesCompared = 0;
    let kills = 0;
    await fc.assert(
      fc.asyncProperty(worldCommitsArb, fc.array(worldOpArb, { minLength: 1, maxLength: 10 }), fc.nat(), async (initial, ops, finalOrder) => {
        const w = newWorld(initial);
        const inc = createFrontierHarness();
        const fresh = createFrontierHarness();
        try {
          for (const op of ops) {
            if (op.t !== 'sync') {
              applyWorldOp(w, op);
              continue;
            }
            if (op.kill !== null) kills++;
            publishWorld(inc, w, op.order);
            await runSync(inc, op.kill, op.partial);
          }
          publishWorld(inc, w, finalOrder);
          await finish(inc);
          publishWorld(fresh, w, 0);
          await syncWorld(fresh, w);
          await fresh.engine.stop();

          const above = aboveBoundaryShas(fresh, repositoryId(fresh));
          expect(above.size).toBeGreaterThan(0);
          const a = canonical(inc);
          const b = canonical(fresh);

          const attributedAbove = (c: Canonical) => [...c.build.attribution.keys()].filter((s) => above.has(s)).sort();
          expect(attributedAbove(a), 'attributed SHA set').toEqual(attributedAbove(b));
          attributed += attributedAbove(b).length;
          for (const sha of above) {
            expect(view(a, sha), sha).toEqual(view(b, sha));
            compared++;
          }

          const da = byDate(a);
          const db = byDate(b);
          for (const date of new Set([...da.shas.keys(), ...db.shas.keys()])) {
            const all = [...(da.shas.get(date) ?? []), ...(db.shas.get(date) ?? [])];
            if (!all.every((s) => above.has(s))) continue;
            expect(da.counts.get(date) ?? 0, date).toBe(db.counts.get(date) ?? 0);
            datesCompared++;
          }
        } finally {
          inc.close();
          fresh.close();
        }
      }),
      { numRuns: 100, seed: 20261205 },
    );
    // The generators must reach the interesting shapes, or the property proves little.
    expect(compared).toBeGreaterThan(0);
    expect(attributed).toBeGreaterThan(0);
    expect(datesCompared).toBeGreaterThan(0);
    expect(kills).toBeGreaterThan(0);
  }, 600_000);
});
