// Loose zod schemas of the GitLab REST v4 payloads this adapter reads. Unknown keys are stripped, so new fields never
// break a sync; only the fields mapped by the adapter are required. Note and comment bodies are never part of a schema
// except where a system note is matched transiently (approval instants), and they are never stored.
import { z } from 'zod';
import { ProviderFailure } from './sdk-seam.js';

/** Parses `value` with `schema`; a mismatch is InvalidResponse naming only `what`. */
export function parseOrThrow<S extends z.ZodType>(schema: S, value: unknown, what: string): z.infer<S> {
  const r = schema.safeParse(value);
  if (!r.success) throw new ProviderFailure({ kind: 'InvalidResponse', detail: `schema:${what}` });
  return r.data;
}

/** JSON.parse that maps a syntax error to InvalidResponse. */
export function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ProviderFailure({ kind: 'InvalidResponse', detail: `json:${what}` });
  }
}

const optString = z.string().nullish();
const id = z.number().int().nonnegative();

export const glUser = z.object({
  id,
  username: optString,
  name: optString,
  bot: z.boolean().nullish(),
});
export type GlUser = z.infer<typeof glUser>;

/** `GET /user`: the viewer, with the primary and commit e-mail when the token may read them. */
export const glCurrentUser = glUser.extend({
  email: optString,
  public_email: optString,
  commit_email: optString,
});

export const glEmail = z.object({ email: z.string(), confirmed_at: optString });

export const glPersonalAccessToken = z.object({
  id,
  scopes: z.array(z.string()),
  active: z.boolean().nullish(),
  revoked: z.boolean().nullish(),
  expires_at: optString,
  user_id: id.nullish(),
});

/** `GET /oauth/token/info` (Doorkeeper): `scope` on current versions, `scopes` on older ones. */
export const glTokenInfo = z.object({
  resource_owner_id: id.nullish(),
  scope: z.array(z.string()).nullish(),
  scopes: z.array(z.string()).nullish(),
  expires_in: z.number().nullish(),
});

export const glMetadata = z.object({ version: z.string(), enterprise: z.boolean().nullish() });
export const glVersion = z.object({ version: z.string() });

export const glNamespace = z.object({
  id,
  kind: optString,
  path: optString,
  full_path: optString,
});

export const glProject = z.object({
  id,
  name: z.string(),
  path: optString,
  path_with_namespace: z.string().min(1),
  description: optString,
  default_branch: optString,
  visibility: optString,
  archived: z.boolean().nullish(),
  forked_from_project: z.unknown().optional(),
  created_at: optString,
  updated_at: optString,
  last_activity_at: optString,
  web_url: optString,
  namespace: glNamespace.nullish(),
});
export type GlProject = z.infer<typeof glProject>;

export const glBranch = z.object({ name: z.string().min(1), commit: z.object({ id: z.string() }) });

export const glCommit = z.object({
  id: z.string(),
  parent_ids: z.array(z.string()).nullish(),
  message: optString,
  author_name: optString,
  author_email: optString,
  authored_date: z.string(),
  committer_name: optString,
  committer_email: optString,
  committed_date: optString,
  stats: z
    .object({
      additions: z.number().int().nonnegative().nullish(),
      deletions: z.number().int().nonnegative().nullish(),
      total: z.number().int().nonnegative().nullish(),
    })
    .nullish(),
});
export type GlCommit = z.infer<typeof glCommit>;

export const glMergeRequest = z.object({
  id,
  iid: z.number().int().positive(),
  project_id: id,
  title: optString,
  state: z.string(),
  draft: z.boolean().nullish(),
  work_in_progress: z.boolean().nullish(),
  author: glUser.nullish(),
  reviewers: z.array(glUser).nullish(),
  created_at: z.string(),
  updated_at: optString,
  merged_at: optString,
  closed_at: optString,
  merge_commit_sha: optString,
  squash_commit_sha: optString,
  references: z.object({ full: optString }).nullish(),
});
export type GlMergeRequest = z.infer<typeof glMergeRequest>;

export const glPrCommit = z.object({ id: z.string() });

export const glApprovals = z.object({
  approved_by: z.array(z.object({ user: glUser, approved_at: optString })).nullish(),
});

export const glReviewer = z.object({ user: glUser, state: optString });

export const glNote = z.object({
  id,
  type: optString,
  system: z.boolean().nullish(),
  author: glUser.nullish(),
  created_at: z.string(),
  /** Read transiently to recognise "approved this merge request" system notes; never stored or returned. */
  body: optString,
});
export type GlNote = z.infer<typeof glNote>;

export const glDiscussion = z.object({ notes: z.array(glNote).nullish() });

export const glEvent = z.object({ project_id: id.nullish(), action_name: optString, created_at: optString });

export const glLanguages = z.record(z.string(), z.number().nonnegative());

export const glTokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: optString,
  token_type: optString,
  expires_in: z.number().nonnegative().nullish(),
  scope: optString,
});
