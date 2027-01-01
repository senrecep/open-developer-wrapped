// Loose zod schemas of the Bitbucket Cloud 2.0 payloads this adapter reads. Unknown keys are stripped, so new fields
// never break a sync; only the fields mapped below are required.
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

export const bbUser = z.object({
  type: optString,
  uuid: optString,
  account_id: optString,
  nickname: optString,
  display_name: optString,
  username: optString,
});
export type BbUser = z.infer<typeof bbUser>;

/** A paginated Bitbucket list: `values` plus an opaque absolute `next` URL. */
export function paged<S extends z.ZodType>(item: S) {
  return z.object({ values: z.array(item), next: optString });
}

export const bbEmail = z.object({ email: z.string(), is_confirmed: z.boolean().nullish() });

export const bbWorkspaceEntry = z.object({
  slug: optString,
  workspace: z.object({ slug: z.string(), uuid: optString }).nullish(),
});

export const bbRepository = z.object({
  uuid: z.string().min(1),
  full_name: z.string().min(1),
  name: z.string(),
  slug: optString,
  description: optString,
  is_private: z.boolean().nullish(),
  mainbranch: z.object({ name: optString }).nullish(),
  parent: z.unknown().optional(),
  created_on: optString,
  updated_on: optString,
  language: optString,
  links: z.object({ html: z.object({ href: optString }).nullish() }).nullish(),
  workspace: z.object({ slug: z.string(), uuid: optString }).nullish(),
});
export type BbRepository = z.infer<typeof bbRepository>;

export const bbBranch = z.object({ name: z.string().min(1), target: z.object({ hash: z.string() }) });

export const bbCommit = z.object({
  hash: z.string(),
  date: z.string(),
  message: optString,
  author: z.object({ raw: optString, user: bbUser.nullish() }).nullish(),
  parents: z.array(z.object({ hash: z.string() })).nullish(),
});
export type BbCommit = z.infer<typeof bbCommit>;

export const bbParticipant = z.object({
  user: bbUser.nullish(),
  role: optString,
  approved: z.boolean().nullish(),
  state: optString,
});

export const bbPullRequest = z.object({
  id: z.number().int().positive(),
  title: optString,
  state: z.string(),
  draft: z.boolean().nullish(),
  author: bbUser.nullish(),
  created_on: z.string(),
  updated_on: optString,
  merge_commit: z.object({ hash: z.string() }).nullish(),
  participants: z.array(bbParticipant).nullish(),
});
export type BbPullRequest = z.infer<typeof bbPullRequest>;

const dated = z.object({ date: optString, user: bbUser.nullish() });

export const bbActivity = z.object({
  update: z.object({ state: optString, date: optString, author: bbUser.nullish() }).nullish(),
  approval: dated.nullish(),
  changes_requested: dated.nullish(),
  request_changes: dated.nullish(),
});
export type BbActivity = z.infer<typeof bbActivity>;

export const bbComment = z.object({
  id: z.number().int(),
  created_on: z.string(),
  user: bbUser.nullish(),
  inline: z.unknown().optional(),
  deleted: z.boolean().nullish(),
});

export const bbPrCommit = z.object({ hash: z.string() });

export const bbDiffstat = z.object({ lines_added: z.number().int().nonnegative().nullish(), lines_removed: z.number().int().nonnegative().nullish() });

export const bbSourceFile = z.object({ path: z.string(), size: z.number().int().nonnegative().nullish() });

export const bbTokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: optString,
  token_type: optString,
  expires_in: z.number().nonnegative().nullish(),
  scopes: optString,
  scope: optString,
});
