// Frontier traversal of one branch walk (§12.4). Pure: it reads stored rows through `RowSource` and never writes.
//
// - A row is old when its walk date < rangeStart − 30 d: the committer date, else the provider date (Bitbucket);
//   a row with neither is not old.
// - old_run is 0 at the walk tip and at every non-old row, otherwise 1 + the minimum over the row's children on the
//   traversal. Labels are corrected downwards until they reach a fixpoint (label-correcting search).
// - A row is a boundary when it is old and old_run ≥ K; its parents are not followed.
// - A closed row (fully processed by an earlier walk) is a stop unless its label here is lower than its stored
//   old_run, in which case the lower run may open ancestors an earlier boundary cut off.
// - M (pending) holds the walk tip while it is unstored, plus the unstored parents of traversed non-stop,
//   non-boundary rows, each with the minimum run of the children that want it.
// The walk completes when M is empty; `completion()` then lists the rows to close.

export interface WalkRow {
  parents: readonly string[];
  /** The walk date: the committer date, else the provider date when the provider has no committer date. */
  committerDate: string | null;
  closed: boolean;
  oldRun: number | null;
  isBoundary: boolean;
}

export interface RowSource {
  get(sha: string): WalkRow | undefined;
}

export interface TraversalOptions {
  /** Canonical instant; rows committed strictly before it are old. */
  oldBefore: string;
  /** Boundary threshold K (100 in production). */
  boundaryK: number;
}

export interface ClosedRow {
  sha: string;
  oldRun: number;
  isBoundary: boolean;
}

interface Pending {
  /** Minimum label of the children that want this SHA; -1 for the walk tip. */
  minChildRun: number;
  children: Set<string>;
}

export class Frontier {
  private readonly labels = new Map<string, number>();
  private readonly pending = new Map<string, Pending>();
  private readonly forcedBoundaries = new Set<string>();
  /** 0-1 search queues: rows labeled 0 are processed before the rest, so most rows settle once. */
  private readonly zeros: string[] = [];
  private readonly rest: string[] = [];
  private restHead = 0;

  constructor(
    private readonly source: RowSource,
    readonly tip: string,
    private readonly opts: TraversalOptions,
  ) {
    if (source.get(tip) === undefined) this.pending.set(tip, { minChildRun: -1, children: new Set() });
    else this.relax(tip, 0);
    this.drain();
  }

  /** True when no SHA is pending: the walk can complete. */
  get done(): boolean {
    return this.pending.size === 0;
  }

  pendingShas(): string[] {
    return [...this.pending.keys()];
  }

  /** Children (traversed rows) that want a pending SHA. */
  childrenOf(sha: string): string[] {
    return [...(this.pending.get(sha)?.children ?? [])];
  }

  /** Every SHA the traversal labeled (including stops). */
  traversed(): string[] {
    return [...this.labels.keys()];
  }

  label(sha: string): number | undefined {
    return this.labels.get(sha);
  }

  /** Call after rows were stored; pending SHAs among them enter the traversal. */
  arrive(shas: Iterable<string>): void {
    for (const sha of shas) {
      const p = this.pending.get(sha);
      if (p === undefined) continue;
      const row = this.source.get(sha);
      if (row === undefined) continue;
      this.pending.delete(sha);
      this.relax(sha, p.minChildRun < 0 ? 0 : this.isOld(row) ? p.minChildRun + 1 : 0);
    }
    this.drain();
  }

  /**
   * Gives up on pending SHAs the provider never returned (missing_parent): they leave M and the children that
   * wanted them become boundaries. Returns the children per SHA.
   */
  abandonPending(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const [sha, p] of this.pending) {
      out.set(sha, [...p.children]);
      for (const c of p.children) this.forcedBoundaries.add(c);
    }
    this.pending.clear();
    return out;
  }

  /** Rows to write when the walk completes: every traversed row that is not a stop. */
  /**
   * The rows to close, ancestors before descendants: closed in this order in several transactions, every prefix
   * leaves no closed row with an unclosed parent among them, so a walk stopped part-way finds the rest again.
   */
  completion(): ClosedRow[] {
    const rows = new Map<string, { row: WalkRow; closed: ClosedRow }>();
    for (const [sha, label] of this.labels) {
      const row = this.source.get(sha);
      if (row === undefined || this.isStop(row, label)) continue;
      rows.set(sha, {
        row,
        closed: { sha, oldRun: label, isBoundary: this.forcedBoundaries.has(sha) || this.isBoundary(row, label) },
      });
    }
    // Iterative post-order over parents within the set.
    const out: ClosedRow[] = [];
    const done = new Set<string>();
    for (const start of rows.keys()) {
      if (done.has(start)) continue;
      const stack: Array<{ sha: string; next: number }> = [{ sha: start, next: 0 }];
      done.add(start);
      while (stack.length > 0) {
        const top = stack[stack.length - 1]!;
        const entry = rows.get(top.sha)!;
        const parents = entry.row.parents;
        if (top.next < parents.length) {
          const p = parents[top.next++]!;
          if (rows.has(p) && !done.has(p)) {
            done.add(p);
            stack.push({ sha: p, next: 0 });
          }
          continue;
        }
        stack.pop();
        out.push(entry.closed);
      }
    }
    return out;
  }

  private isOld(row: WalkRow): boolean {
    return row.committerDate !== null && row.committerDate < this.opts.oldBefore;
  }

  private isStop(row: WalkRow, label: number): boolean {
    return row.closed && row.oldRun !== null && label >= row.oldRun;
  }

  private isBoundary(row: WalkRow, label: number): boolean {
    return this.isOld(row) && label >= this.opts.boundaryK;
  }

  private relax(sha: string, candidate: number): void {
    const cur = this.labels.get(sha);
    if (cur !== undefined && cur <= candidate) return;
    this.labels.set(sha, candidate);
    if (candidate === 0) this.zeros.push(sha);
    else this.rest.push(sha);
  }

  private drain(): void {
    for (;;) {
      let sha: string;
      if (this.zeros.length > 0) sha = this.zeros.pop() as string;
      else if (this.restHead < this.rest.length) sha = this.rest[this.restHead++] as string;
      else {
        this.rest.length = 0;
        this.restHead = 0;
        break;
      }
      const label = this.labels.get(sha) as number;
      const row = this.source.get(sha);
      if (row === undefined) continue;
      if (this.isStop(row, label) || this.isBoundary(row, label)) continue;
      for (const p of row.parents) {
        const pr = this.source.get(p);
        if (pr !== undefined) {
          this.relax(p, this.isOld(pr) ? label + 1 : 0);
          continue;
        }
        const pend = this.pending.get(p);
        if (pend === undefined) this.pending.set(p, { minChildRun: label, children: new Set([sha]) });
        else {
          if (pend.minChildRun >= 0 && label < pend.minChildRun) pend.minChildRun = label;
          pend.children.add(sha);
        }
      }
    }
  }
}
