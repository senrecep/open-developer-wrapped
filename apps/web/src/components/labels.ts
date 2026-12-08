import type { ConnectionStatus, JobState, RunOutcome, RunTrigger, RunView } from "../api-client";
import { JOB_STATES } from "../api-client";

// Provider-neutral labels for the closed enums of the connections/sync API. Provider-specific text lives in
// capability-presentation.

export const CONNECTION_STATUS_LABELS: Record<ConnectionStatus, string> = {
  active: "Active",
  needs_reauth: "Needs reconnect",
  pending_approval: "Pending approval",
  rate_limited: "Rate limited",
  error: "Error",
  disabled: "Disabled",
};

export const CONNECTION_STATUS_TONE: Record<ConnectionStatus, "ok" | "warn" | "danger" | "neutral"> = {
  active: "ok",
  needs_reauth: "danger",
  pending_approval: "warn",
  rate_limited: "warn",
  error: "danger",
  disabled: "neutral",
};

export const OUTCOME_LABELS: Record<RunOutcome, string> = {
  ok: "Completed",
  partial: "Partially completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const TRIGGER_LABELS: Record<RunTrigger, string> = {
  manual: "Manual",
  scheduled: "Scheduled",
  initial: "Initial",
};

export const JOB_STATE_LABELS: Record<JobState, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting (rate limit)",
  retry_scheduled: "Retry scheduled",
  succeeded: "Succeeded",
  partial: "Partial",
  failed: "Failed",
  blocked_auth: "Blocked: reconnect needed",
  cancelled: "Cancelled",
};

function known<K extends string>(table: Record<K, string>, key: string): string {
  return Object.hasOwn(table, key) ? table[key as K] : key.replace(/_/g, " ");
}

export const connectionStatusLabel = (s: string) => known(CONNECTION_STATUS_LABELS, s);
export const outcomeLabel = (o: string) => known(OUTCOME_LABELS, o);
export const triggerLabel = (t: string) => known(TRIGGER_LABELS, t);
export const jobStateLabel = (s: string, lastErrorCode?: string | null) =>
  s === "waiting" && lastErrorCode === "stopped" ? "Waiting (server restarted)" : known(JOB_STATE_LABELS, s);

const DONE_STATES: readonly JobState[] = ["succeeded", "partial", "failed", "cancelled"];

/** Run progress: done = succeeded + partial + failed + cancelled; total = every job of the run. */
export function runProgress(run: RunView): { done: number; total: number } {
  let done = 0;
  let total = 0;
  for (const state of JOB_STATES) {
    const n = run.jobCounts[state] ?? 0;
    if (!Number.isFinite(n) || n < 0) continue;
    total += n;
    if (DONE_STATES.includes(state)) done += n;
  }
  return { done, total };
}

/** Status text of a run: its outcome when finished, otherwise "Running". */
export function runStatusLabel(run: RunView): string {
  if (run.finishedAt === null || run.outcome === null) return "Running";
  return outcomeLabel(run.outcome);
}

export function isRunActive(run: RunView): boolean {
  return run.finishedAt === null;
}

/** A sync issue's detail as one line of text: `{ reason: "page_cap", count: 3 }` reads "reason: page_cap, count: 3". */
export function issueDetailText(detail: Readonly<Record<string, unknown>> | string | null | undefined): string {
  if (detail === null || detail === undefined) return "";
  if (typeof detail === "string") return detail;
  if (typeof detail !== "object") return String(detail);
  return Object.entries(detail)
    .filter(([, v]) => v !== null && v !== undefined && typeof v !== "object")
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join(", ");
}
