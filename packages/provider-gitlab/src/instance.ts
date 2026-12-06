// Instance probe: version and edition of the GitLab instance a connection talks to. `GET /metadata` (GitLab 15.2+)
// answers both; older instances (and those that hide it) fall back to `GET /version`, whose version string carries
// an `-ee` suffix on Enterprise Edition.
import { MIN_VERSION, instanceKindOf } from './manifest.js';
import { glMetadata, glVersion, parseOrThrow } from './schemas.js';
import { ProviderFailure, isProviderFailure } from './sdk-seam.js';
import type { GitlabTransport } from './transport.js';

export type GitlabEdition = 'ce' | 'ee';

export interface GitlabInstanceInfo {
  version: { major: number; minor: number; patch: number };
  /** The version string as reported (e.g. `17.4.1-ee`). */
  versionRaw: string;
  edition: GitlabEdition;
  kind: 'cloud' | 'self_managed';
  /** Below {@link MIN_VERSION}. */
  tooOld: boolean;
}

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)/;

export function parseGitlabVersion(raw: string): { major: number; minor: number; patch: number } {
  const m = VERSION_RE.exec(raw.trim());
  if (m === null) throw new ProviderFailure({ kind: 'InvalidResponse', detail: 'schema:version' });
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

export function isTooOld(v: { major: number; minor: number }): boolean {
  return v.major < MIN_VERSION.major || (v.major === MIN_VERSION.major && v.minor < MIN_VERSION.minor);
}

export function instanceInfo(versionRaw: string, enterprise: boolean | null | undefined, root: string): GitlabInstanceInfo {
  const version = parseGitlabVersion(versionRaw);
  const edition: GitlabEdition = enterprise === true || /-ee\b/i.test(versionRaw) ? 'ee' : 'ce';
  return { version, versionRaw: versionRaw.trim(), edition, kind: instanceKindOf(root), tooOld: isTooOld(version) };
}

/** Probes the instance once: `/metadata`, else (404) `/version`. */
export async function probeInstance(t: GitlabTransport, signal: AbortSignal): Promise<GitlabInstanceInfo> {
  try {
    const r = await t.get(t.url('/api/v4/metadata'), signal);
    const m = parseOrThrow(glMetadata, r.body, 'metadata');
    return instanceInfo(m.version, m.enterprise, t.root);
  } catch (e) {
    if (!isProviderFailure(e) || e.error.kind !== 'NotFound') throw e;
  }
  const r = await t.get(t.url('/api/v4/version'), signal);
  const v = parseOrThrow(glVersion, r.body, 'version');
  return instanceInfo(v.version, undefined, t.root);
}
