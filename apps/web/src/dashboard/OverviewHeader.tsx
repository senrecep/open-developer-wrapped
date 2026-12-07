import type { DashboardViewModel } from "@odw/reports";
import { useId, useState } from "react";
import { Link } from "react-router";
import type { DashboardScopeParam } from "../api-client";
import { formatDateTime, relativeTime } from "../components/time";
import { PlayIcon, ShareIcon } from "../ui/icons";
import { Select, Toggle } from "../ui/primitives";
import { toggleConnection, type DashboardSearch } from "./query";
import { providerLabel } from "../capability-presentation";

const SCOPE_OPTIONS: { value: DashboardScopeParam; label: string }[] = [
  { value: "default_branch", label: "Default branch only" },
  { value: "all_branches", label: "All branches" },
  { value: "per_repo", label: "Per repository settings" },
];

/** "Overview 2026". */
export function OverviewTitle({ label }: { label: string }) {
  return (
    <>
      Overview <span className="num">{label}</span>
    </>
  );
}

export function SyncMeta({ header, firstSync }: { header: DashboardViewModel["header"]; firstSync: boolean }) {
  return (
    <p className="sync-meta">
      {header.lastSyncAt ? (
        <span>
          Last synced {relativeTime(header.lastSyncAt)} <span className="muted">({formatDateTime(header.lastSyncAt)})</span>
        </span>
      ) : (
        <span>{firstSync ? "First sync in progress. Numbers appear when it finishes." : "Not synced yet"}</span>
      )}
    </p>
  );
}

export function OverviewControls({
  model,
  search,
  update,
  names,
}: {
  model: DashboardViewModel;
  search: DashboardSearch;
  update: (next: Partial<DashboardSearch>) => void;
  names: ReadonlyMap<string, string>;
}) {
  const chipsId = useId();
  const bodyId = useId();
  const [open, setOpen] = useState(false);
  const { header } = model;
  const chipLabel = useChipLabel(model, names);
  const years = [...new Set([...header.availableYears, search.year])].sort((a, b) => b - a);
  const scopeValue: DashboardScopeParam = search.scope ?? (header.scope === "mixed" ? "per_repo" : header.scope);
  const allIds = header.providers.map((p) => p.connectionId as string);
  const selectedIds = header.providers.filter((p) => p.selected).map((p) => p.connectionId as string);
  const scopeLabel = SCOPE_OPTIONS.find((o) => o.value === scopeValue)?.label ?? "";
  const summary = [String(search.year), scopeLabel, header.providers.length > 0 ? `${selectedIds.length} of ${header.providers.length} connections` : null]
    .filter(Boolean)
    .join(" · ");
  // Below 640px the three controls fold into one summary row; wider screens never show the toggle (see dashboard.css).
  return (
    <div className="controls" data-open={open ? "true" : "false"}>
      <button type="button" className="controls-summary" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((o) => !o)}>
        <span className="controls-summary-text">{summary}</span>
        <span className="controls-summary-action">{open ? "Done" : "Change"}</span>
      </button>
      <div className="controls-body" id={bodyId}>
      <Select label="Year" value={String(search.year)} onChange={(v) => update({ year: Number(v) })} options={years.map((y) => ({ value: String(y), label: String(y) }))} />
      <Select
        label="Branches counted"
        value={scopeValue}
        onChange={(v) => update({ scope: v as DashboardScopeParam })}
        options={SCOPE_OPTIONS}
      />
      {header.providers.length > 0 && (
        <div className="control" role="group" aria-labelledby={chipsId}>
          <span className="control-label" id={chipsId}>Connections</span>
          <div className="chips">
            {header.providers.map((p) => (
              <Toggle
                key={p.connectionId}
                pressed={p.selected}
                onPressedChange={() => update({ connections: toggleConnection(allIds, selectedIds, p.connectionId) })}
              >
                {chipLabel(p.connectionId, p.providerId)}
              </Toggle>
            ))}
          </div>
        </div>
      )}
      </div>
    </div>
  );
}

/** Share (the latest snapshot's share page, else the Wrapped list) and the primary Play Wrapped action. */
export function OverviewActions({ snapshotId }: { snapshotId: string | null }) {
  const play = snapshotId ? `/wrapped/${encodeURIComponent(snapshotId)}` : "/wrapped";
  const share = snapshotId ? `/wrapped/${encodeURIComponent(snapshotId)}/share` : "/wrapped";
  return (
    <div className="actions">
      <Link className="btn secondary" to={share}>
        <ShareIcon />
        <span className="btn-label">Share</span>
      </Link>
      <Link className="btn" to={play}>
        <PlayIcon />
        <span className="btn-label">Play Wrapped</span>
      </Link>
    </div>
  );
}

/** "<Provider> · <name>" from the connections list, else the provider name (numbered when one provider repeats). */
export function useChipLabel(model: DashboardViewModel, names: ReadonlyMap<string, string>) {
  const providers = model.header.providers;
  return (connectionId: string, providerId: string) => {
    const known = names.get(connectionId);
    if (known) return known;
    const name = providerLabel(providerId);
    const same = providers.filter((p) => p.providerId === providerId);
    return same.length > 1 ? `${name} (${providers.findIndex((p) => p.connectionId === connectionId) + 1})` : name;
  };
}
