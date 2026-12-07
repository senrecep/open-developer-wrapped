import { useEffect, useId, useMemo, useState } from "react";
import { Link, Navigate } from "react-router";
import {
  api,
  errorMessage,
  type ExclusionMode,
  type IssueView,
  type Me,
  type RepoGroup,
  type RepoGroupKind,
  type RepoListItem,
  type RepoPatch,
  type ReposResponse,
  type RepoScope,
  type RepoSettingsPatch,
} from "../api-client";
import { issueBadgeLabel, issueHint, issueLabel, providerLabel } from "../capability-presentation";
import { isUnauthorized, SessionGate } from "../components/AppShell";
import { PageHeader } from "../components/shell";
import { connectionLabels as namesOf } from "../connections/connection-labels";
import { NoticeList, useNotices } from "../components/Notices";
import { relativeTime } from "../components/time";
import { useAsync } from "../components/useAsync";
import { addGroup, applyRepoPatch, applySettings, canCreateGroup, removeGroup, replaceRepo, repoCaveats, revertRepoPatch, type RepoCaveat } from "../repos/model";
import { onSubmit } from "../ui";

export function ReposScreen() {
  return <SessionGate>{(me) => <Repos me={me} />}</SessionGate>;
}

const SCOPE_LABELS: Record<RepoScope, string> = {
  default_branch: "Default branch only",
  all_branches: "All branches",
};
const SCOPES = Object.keys(SCOPE_LABELS) as RepoScope[];

const ACCESS: Record<RepoListItem["accessState"], { text: string; tone: "ok" | "warn" | "danger" }> = {
  accessible: { text: "Accessible", tone: "ok" },
  lost: { text: "Access lost", tone: "warn" },
  deleted: { text: "Deleted", tone: "danger" },
};

const GROUP_KINDS: { value: RepoGroupKind; label: string; help: string }[] = [
  { value: "mirror_set", label: "Copies of one project", help: "Mirrors or forks that share commits; each commit counts once." },
  { value: "lineage", label: "Renamed or moved", help: "One project that changed name or host over time." },
  { value: "custom", label: "Custom", help: "Shown together in top repositories." },
];

const EXCLUSION_MODES: { value: ExclusionMode; label: string; help: string }[] = [
  {
    value: "sha_set",
    label: "Everywhere the same commits appear",
    help: "Commits of an excluded repository are also left out of its forks and mirrors, matched by commit id.",
  },
  {
    value: "this_copy_only",
    label: "This copy only",
    help: "Only the excluded repository is left out. The same commits still count through its other copies.",
  },
];

const NO_ISSUES: IssueView[] = [];

/** The full caveat sentence: what happened, then what it means for this repository. */
function caveatText(providerId: string | null, code: RepoCaveat): string {
  const hint = issueHint(providerId, code);
  return hint === null ? `${issueLabel(code)}.` : `${issueLabel(code)}. ${hint}`;
}

const scopeLabel = (s: string) => (Object.hasOwn(SCOPE_LABELS, s) ? SCOPE_LABELS[s as RepoScope] : s.replace(/_/g, " "));
const accessOf = (s: string) => (Object.hasOwn(ACCESS, s) ? ACCESS[s as RepoListItem["accessState"]] : { text: s.replace(/_/g, " "), tone: "warn" as const });

/**
 * Repository settings (report §13.3): which branches count, which repositories are left out, and which ones are copies
 * of each other. Every change is shown at once and rolled back when the server refuses it.
 */
function Repos({ me }: { me: Me }) {
  const [data, setData] = useState<ReposResponse | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [nonce, setNonce] = useState(0);
  const [notices, push, dismiss] = useNotices();
  const [unauthorized, setUnauthorized] = useState(false);
  const connections = useAsync(() => api.connections().catch(() => ({ connections: [] })), []);
  const providers = useAsync(() => api.providers().catch(() => ({ providers: [] })), []);
  // Open sync issues mark repositories in filtered mode or with a commit walk stopped early; the table works without them.
  const sync = useAsync(() => api.sync().catch(() => ({ issues: [] as IssueView[] })), []);
  const issues = sync.status === "ok" ? sync.value.issues : NO_ISSUES;

  useEffect(() => {
    let live = true;
    setLoadError(null);
    api.repos.list().then(
      (value) => live && setData(value),
      (error: unknown) => live && setLoadError(error),
    );
    return () => {
      live = false;
    };
  }, [nonce]);

  const connectionLabels = useMemo(() => {
    const names = new Map((providers.status === "ok" ? providers.value.providers : []).map((p) => [p.id, p.displayName] as const));
    const list = connections.status === "ok" ? connections.value.connections : [];
    return namesOf(list, (id) => providerLabel(id, names.get(id)));
  }, [connections, providers]);
  const connectionOf = (r: RepoListItem) => connectionLabels.get(r.connectionId) ?? providerLabel(r.providerId);

  /** Reports a refused change; a lost session sends the user to sign in again. */
  function failed(what: string, e: unknown) {
    if (isUnauthorized(e)) setUnauthorized(true);
    push({ tone: "error", text: `${what} ${errorMessage(e)}` });
  }

  async function patchRepo(before: RepoListItem, patch: RepoPatch) {
    setData((d) => d && applyRepoPatch(d, before.id, patch));
    try {
      const saved = await api.repos.patch(before.id, patch);
      setData((d) => d && replaceRepo(d, saved));
    } catch (e) {
      setData((d) => d && revertRepoPatch(d, before, patch));
      failed(`Could not change ${before.fullName}; it was put back.`, e);
    }
  }

  async function saveSettings(patch: RepoSettingsPatch) {
    if (!data) return;
    const undo: RepoSettingsPatch = {};
    if (patch.defaultScope !== undefined) undo.defaultScope = data.defaultScope;
    if (patch.exclusionMode !== undefined) undo.exclusionMode = data.exclusionMode;
    setData((d) => d && applySettings(d, patch));
    try {
      const saved = await api.repos.settings(patch);
      setData((d) => d && applySettings(d, { defaultScope: saved.defaultScope, exclusionMode: saved.exclusionMode }));
    } catch (e) {
      setData((d) => d && applySettings(d, undo));
      failed("Could not save the setting; it was put back.", e);
    }
  }

  async function createGroup(name: string, kind: RepoGroupKind, repositoryIds: string[]): Promise<boolean> {
    try {
      const group = await api.repos.createGroup({ name: name.trim(), kind, repositoryIds });
      setData((d) => d && addGroup(d, group));
      push({ tone: "ok", text: `Group "${group.name}" created.` });
      return true;
    } catch (e) {
      failed("Could not create the group.", e);
      return false;
    }
  }

  async function deleteGroup(group: RepoGroup) {
    setData((d) => d && removeGroup(d, group.id));
    try {
      await api.repos.deleteGroup(group.id);
      push({ tone: "ok", text: `Group "${group.name}" deleted.` });
    } catch (e) {
      setData((d) => d && addGroup(d, group));
      failed(`Could not delete "${group.name}"; it was put back.`, e);
    }
  }

  if (unauthorized || isUnauthorized(loadError)) return <Navigate to="/login" replace />;

  return (
    <div className="stack">
      <PageHeader title="Repositories" />
      <p className="muted">
        Choose which branches count and which repositories are left out of your numbers. Changes apply to the next dashboard refresh; nothing is
        changed on the code host.
      </p>
      <NoticeList notices={notices} onDismiss={dismiss} />
      {data === null && loadError === null && <p role="status">Loading repositories...</p>}
      {data === null && loadError !== null && (
        <div role="alert" className="stack">
          <p className="error">Could not load repositories. {errorMessage(loadError)}</p>
          <p><button type="button" className="btn secondary" onClick={() => setNonce((n) => n + 1)}>Try again</button></p>
        </div>
      )}
      {data && (
        <>
          <Settings data={data} onSave={(p) => void saveSettings(p)} />
          <RepoTable data={data} issues={issues} connectionOf={connectionOf} onPatch={(r, p) => void patchRepo(r, p)} />
          <Groups data={data} onCreate={createGroup} onDelete={(g) => void deleteGroup(g)} />
        </>
      )}
      <p className="muted">
        What scope and exclusions change is explained in <Link className="tap" to="/about-data#scope">About the data: scope</Link> and{" "}
        <Link className="tap" to="/about-data#exclusions">exclusions</Link>.
      </p>
    </div>
  );
}

function Settings({ data, onSave }: { data: ReposResponse; onSave: (p: RepoSettingsPatch) => void }) {
  const headingId = useId();
  const scopeId = useId();
  const scopeHelpId = useId();
  const modeName = useId();
  return (
    <section className="instrument panel-section stack" aria-labelledby={headingId}>
      <h2 id={headingId}>Counting rules</h2>
      <div className="field">
        <label htmlFor={scopeId}>Branches counted by default</label>
        <select id={scopeId} aria-describedby={scopeHelpId} value={data.defaultScope} onChange={(e) => onSave({ defaultScope: e.target.value as RepoScope })}>
          {SCOPES.map((s) => <option key={s} value={s}>{SCOPE_LABELS[s]}</option>)}
        </select>
        <p id={scopeHelpId} className="muted">
          Default branch only counts work that reached the main line. All branches also counts commits on feature branches that were never merged.
          A repository can override this below.
        </p>
      </div>
      <fieldset className="stack">
        <legend>When you exclude a repository, leave out its commits</legend>
        <ul className="radio-list">
          {EXCLUSION_MODES.map((m) => {
            const helpId = `${modeName}-${m.value}`;
            return (
              <li key={m.value}>
                <label className="check-target">
                  <input
                    type="radio"
                    name={modeName}
                    value={m.value}
                    checked={data.exclusionMode === m.value}
                    aria-describedby={helpId}
                    onChange={() => onSave({ exclusionMode: m.value })}
                  />
                  {m.label}
                </label>
                <p id={helpId} className="muted">{m.help}</p>
              </li>
            );
          })}
        </ul>
      </fieldset>
    </section>
  );
}

function RepoTable({ data, issues, connectionOf, onPatch }: {
  data: ReposResponse;
  issues: IssueView[];
  connectionOf: (r: RepoListItem) => string;
  onPatch: (r: RepoListItem, p: RepoPatch) => void;
}) {
  const headingId = useId();
  const groupNames = new Map(data.groups.map((g) => [g.id, g.name] as const));
  const caveatsOf = new Map(data.repos.map((r) => [r.id, repoCaveats(r, issues)] as const));
  // One legend line per caveat present in the table (the hints carry no provider wording, so any repository's will do).
  const legend = [...new Set([...caveatsOf.values()].flat())];
  return (
    <section className="instrument panel-section stack" aria-labelledby={headingId}>
      <h2 id={headingId}>Your repositories</h2>
      {data.repos.length === 0 ? (
        <p className="muted">No repositories yet. They appear after the first sync of a connection.</p>
      ) : (
        <>
          {legend.map((code) => (
            <p key={code} className="muted" data-repo-caveat-legend={code}>
              <span className="badge info">{issueBadgeLabel(code)}</span> {caveatText(null, code)}
            </p>
          ))}
          <div className="table-wrap">
            <table className="ruled repo-table" aria-label="Repositories">
              <thead>
                <tr>
                  <th scope="col">Repository</th>
                  <th scope="col">Connection</th>
                  <th scope="col">Branches counted</th>
                  <th scope="col">Excluded</th>
                  <th scope="col">Groups</th>
                  <th scope="col">Last synced</th>
                </tr>
              </thead>
              <tbody>
                {data.repos.map((r) => {
                  const access = accessOf(r.accessState);
                  const caveats = caveatsOf.get(r.id) ?? [];
                  return (
                    <tr key={r.id} data-repo-id={r.id}>
                      <th scope="row">
                        <code>{r.fullName}</code>
                        <div className="badges">
                          <span className={`badge ${access.tone}`}>{access.text}</span>
                          {caveats.map((code) => (
                            <span key={code} className="badge info" title={caveatText(r.providerId, code)} data-repo-caveat={code}>
                              {issueBadgeLabel(code)}
                            </span>
                          ))}
                          {r.isFork === true && <span className="badge neutral">Fork</span>}
                          {r.excluded && <span className="badge neutral">Excluded</span>}
                        </div>
                      </th>
                      <td>{connectionOf(r)}</td>
                      <td>
                        <select
                          aria-label={`Branches counted for ${r.fullName}`}
                          value={r.scopeSource === "default" ? "default" : r.scope}
                          onChange={(e) => onPatch(r, { scope: e.target.value === "default" ? null : (e.target.value as RepoScope) })}
                        >
                          <option value="default">Default ({scopeLabel(data.defaultScope)})</option>
                          {SCOPES.map((s) => <option key={s} value={s}>{SCOPE_LABELS[s]}</option>)}
                        </select>
                      </td>
                      <td>
                        <label className="check-target">
                          <input type="checkbox" checked={r.excluded} aria-label={`Exclude ${r.fullName}`} onChange={(e) => onPatch(r, { excluded: e.target.checked })} />
                          <span aria-hidden="true">Exclude</span>
                        </label>
                      </td>
                      <td>{r.groupIds.length === 0 ? <span className="muted">None</span> : r.groupIds.map((g) => groupNames.get(g) ?? g).join(", ")}</td>
                      <td>{r.lastSyncedAt ? relativeTime(r.lastSyncedAt) : <span className="muted">Never</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function Groups({
  data,
  onCreate,
  onDelete,
}: {
  data: ReposResponse;
  onCreate: (name: string, kind: RepoGroupKind, repositoryIds: string[]) => Promise<boolean>;
  onDelete: (g: RepoGroup) => void;
}) {
  const headingId = useId();
  const nameId = useId();
  const kindId = useId();
  const kindHelpId = useId();
  const membersHelpId = useId();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<RepoGroupKind>("mirror_set");
  const [members, setMembers] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const fullNames = new Map(data.repos.map((r) => [r.id, r.fullName] as const));
  const ready = canCreateGroup(name, members);
  const kindHelp = GROUP_KINDS.find((k) => k.value === kind)?.help ?? "";

  async function submit() {
    if (!ready || busy) return;
    setBusy(true);
    try {
      if (await onCreate(name, kind, members)) {
        setName("");
        setMembers([]);
      }
    } finally {
      setBusy(false);
    }
  }

  const toggle = (id: string, on: boolean) => setMembers((m) => (on ? [...m.filter((x) => x !== id), id] : m.filter((x) => x !== id)));

  return (
    <section className="instrument panel-section stack" aria-labelledby={headingId}>
      <h2 id={headingId}>Repository groups</h2>
      <p className="muted">Group copies of the same project so their shared commits count once, and they show as one entry in top repositories.</p>
      {data.groups.length === 0 ? (
        <p className="muted">No groups yet.</p>
      ) : (
        <ul className="notes">
          {data.groups.map((g) => (
            <li key={g.id} className="row">
              <span>
                <strong>{g.name}</strong> ({GROUP_KINDS.find((k) => k.value === g.kind)?.label ?? g.kind}):{" "}
                {g.repositoryIds.map((id) => fullNames.get(id) ?? id).join(", ")}
              </span>
              <button type="button" className="btn small secondary" aria-label={`Delete group ${g.name}`} onClick={() => onDelete(g)}>Delete</button>
            </li>
          ))}
        </ul>
      )}
      {data.repos.length >= 2 && (
        <form className="stack" noValidate onSubmit={onSubmit(submit)} aria-label="Create a group">
          <h3>Create a group</h3>
          <div className="field">
            <label htmlFor={nameId}>Group name</label>
            <input id={nameId} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor={kindId}>Kind</label>
            <select id={kindId} value={kind} aria-describedby={kindHelpId} onChange={(e) => setKind(e.target.value as RepoGroupKind)}>
              {GROUP_KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
            </select>
            <p id={kindHelpId} className="muted">{kindHelp}</p>
          </div>
          <fieldset aria-describedby={membersHelpId}>
            <legend>Repositories in the group</legend>
            <p id={membersHelpId} className="muted">Pick at least two. {members.length} selected.</p>
            <div className="member-list">
              {data.repos.map((r) => (
                <label key={r.id} className="check-target">
                  <input type="checkbox" checked={members.includes(r.id)} onChange={(e) => toggle(r.id, e.target.checked)} />
                  <code>{r.fullName}</code>
                </label>
              ))}
            </div>
          </fieldset>
          {!ready && (name.trim() !== "" || members.length > 0) && (
            <p className="muted">{name.trim() === "" ? "Give the group a name." : "Pick at least two repositories."}</p>
          )}
          <p><button type="submit" className="btn" disabled={!ready || busy}>Create group</button></p>
        </form>
      )}
    </section>
  );
}
