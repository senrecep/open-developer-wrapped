// zod schemas for the GitHub responses this adapter reads. Objects strip unknown keys (zod default), so anything not
// listed here (file patches, comment bodies, file names, ...) is discarded at parse time and never reaches a DTO.
import { z } from 'zod';
import { ProviderFailure } from './sdk-seam.js';

/** Parses `value` or throws InvalidResponse naming only the schema (never the payload). */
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

const nullableString = z.string().nullable();

// ---------- REST ----------

export const restAccount = z.object({
  login: z.string(),
  id: z.number().int(),
  node_id: z.string(),
  type: z.string().optional(),
});

export const restUser = restAccount.extend({ name: nullableString.optional() });

export const restEmails = z.array(
  z.object({ email: z.string(), verified: z.boolean(), primary: z.boolean().optional() }),
);

export const restRepository = z.object({
  id: z.number().int(),
  node_id: z.string(),
  name: z.string(),
  full_name: z.string(),
  owner: restAccount,
  private: z.boolean(),
  visibility: z.string().optional(),
  description: nullableString.optional(),
  fork: z.boolean(),
  archived: z.boolean().optional(),
  created_at: nullableString.optional(),
  updated_at: nullableString.optional(),
  pushed_at: nullableString.optional(),
  html_url: z.string(),
  default_branch: z.string().optional(),
});
export type RestRepository = z.infer<typeof restRepository>;

export const restRepositoryList = z.array(restRepository);

export const restInstallations = z.object({
  installations: z.array(z.object({ id: z.number().int() })),
});

export const restInstallationRepositories = z.object({
  repositories: z.array(restRepository),
});

/**
 * The sums, the number of files, the message and the signature verdict: `files[].patch`, names and contents are
 * stripped here, like the signature payload itself.
 */
export const restCommitDetail = z.object({
  sha: z.string(),
  commit: z
    .object({
      message: z.string(),
      verification: z.object({ verified: z.boolean(), reason: z.string() }).optional(),
    })
    .optional(),
  stats: z.object({ additions: z.number().int(), deletions: z.number().int() }).optional(),
  files: z.array(z.object({})).optional(),
});

export const restReviews = z.array(
  z.object({
    id: z.number().int(),
    node_id: z.string().optional(),
    user: restAccount.nullable(),
    state: z.string(),
    submitted_at: nullableString.optional(),
  }),
);

/** Review comment bodies, paths, diff hunks and positions are never parsed. */
export const restReviewComments = z.array(
  z.object({
    id: z.number().int(),
    node_id: z.string().optional(),
    user: restAccount.nullable(),
    created_at: z.string(),
  }),
);

export const restPullCommits = z.array(z.object({ sha: z.string() }));

export const restLanguages = z.record(z.string(), z.number());

/** GitHub Enterprise Server `GET /api/v3/meta` (only the release is read; other fields are ignored). */
export const restGhesMeta = z.object({ installed_version: z.string().optional() });

export const restSearchIssues = z.object({
  total_count: z.number().int(),
  incomplete_results: z.boolean(),
  items: z.array(z.object({ repository_url: z.string() })),
});

// ---------- OAuth endpoints (github.com) ----------

export const oauthError = z.object({
  error: z.string(),
  interval: z.number().int().positive().optional(),
});

export const oauthToken = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  scope: z.string().optional(),
  expires_in: z.number().int().positive().optional(),
  refresh_token: z.string().min(1).optional(),
  refresh_token_expires_in: z.number().int().positive().optional(),
});

export const deviceCode = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.string().min(1),
  expires_in: z.number().int().positive(),
  interval: z.number().int().positive().optional(),
});

// ---------- GraphQL ----------

const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: nullableString });

export const gqlActor = z.object({
  __typename: z.string(),
  login: z.string(),
  id: z.string().optional(),
});
export type GqlActor = z.infer<typeof gqlActor>;

export const gqlViewer = z.object({
  viewer: z.object({ id: z.string(), databaseId: z.number().int().nullable(), login: z.string(), name: nullableString }),
});

export const gqlViewerRepositories = z.object({
  viewer: z.object({
    repositories: z.object({
      pageInfo,
      nodes: z.array(
        z
          .object({
            id: z.string(),
            nameWithOwner: z.string(),
            description: nullableString,
            pushedAt: nullableString,
            updatedAt: nullableString,
            defaultBranchRef: z.object({ name: z.string() }).nullable(),
            languages: z
              .object({
                totalCount: z.number().int(),
                edges: z.array(z.object({ size: z.number().int(), node: z.object({ name: z.string() }) }).nullable()),
              })
              .nullable(),
          })
          .nullable(),
      ),
    }),
  }),
});

export const gqlRepoRefs = z.object({
  repository: z
    .object({
      refs: z
        .object({
          pageInfo,
          nodes: z.array(z.object({ name: z.string(), target: z.object({ oid: z.string() }).nullable() }).nullable()),
        })
        .nullable(),
    })
    .nullable(),
});

const gitActor = z.object({
  email: nullableString.optional(),
  date: nullableString.optional(),
  name: nullableString.optional(),
  user: z.object({ id: z.string(), login: z.string() }).nullable().optional(),
});

export const gqlCommitNode = z.object({
  oid: z.string(),
  committedDate: z.string(),
  authoredDate: z.string(),
  parents: z.object({ totalCount: z.number().int(), nodes: z.array(z.object({ oid: z.string() }).nullable()) }),
  author: gitActor.nullable(),
  committer: gitActor.nullable().optional(),
  /**
   * `Commit.authors(first: 5)`: the primary author first, then the co-authors GitHub parsed from the message's
   * `Co-authored-by:` trailers. Optional so documents recorded before contract 1.2.0 still parse.
   */
  authors: z
    .object({
      nodes: z.array(z.object({ email: nullableString.optional(), user: z.object({ id: z.string() }).nullable().optional() }).nullable()),
    })
    .nullable()
    .optional(),
  message: z.string().optional(),
  additions: z.number().int().nullable().optional(),
  deletions: z.number().int().nullable().optional(),
  changedFilesIfAvailable: z.number().int().nullable().optional(),
  /** GitHub Enterprise Server name of the same count (GRAPHQL_DOCUMENTS_GHES). */
  changedFiles: z.number().int().nullable().optional(),
  signature: z.object({ isValid: z.boolean(), state: z.string() }).nullable().optional(),
});
export type GqlCommitNode = z.infer<typeof gqlCommitNode>;

/** `object` is null for an unknown oid and `{}` for a non-commit object (the fragment selects nothing there). */
export const gqlCommitAuthorDate = z.object({
  repository: z
    .object({
      object: z.object({ authoredDate: z.string().optional(), author: z.object({ date: nullableString.optional() }).nullable().optional() }).nullable(),
    })
    .nullable(),
});

export const gqlRefHistory = z.object({
  repository: z
    .object({
      ref: z
        .object({
          target: z
            .object({
              history: z.object({ pageInfo, nodes: z.array(gqlCommitNode.nullable()) }).optional(),
            })
            .nullable(),
        })
        .nullable(),
    })
    .nullable(),
});

export const gqlPullRequestNode = z.object({
  id: z.string(),
  number: z.number().int(),
  title: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  mergedAt: nullableString,
  closedAt: nullableString,
  additions: z.number().int(),
  deletions: z.number().int(),
  changedFiles: z.number().int(),
  commits: z.object({ totalCount: z.number().int() }),
  author: gqlActor.nullable(),
  repository: z.object({
    id: z.string(),
    nameWithOwner: z.string(),
    defaultBranchRef: z.object({ name: z.string() }).nullable(),
  }),
});
export type GqlPullRequestNode = z.infer<typeof gqlPullRequestNode>;

export const gqlViewerPullRequests = z.object({
  viewer: z.object({
    id: z.string(),
    pullRequests: z.object({ pageInfo, nodes: z.array(gqlPullRequestNode.nullable()) }),
  }),
});

export const gqlViewerReviewedPullRequests = z.object({
  viewer: z.object({
    id: z.string(),
    contributionsCollection: z.object({
      pullRequestReviewContributions: z.object({
        pageInfo,
        nodes: z.array(z.object({ occurredAt: z.string(), pullRequest: gqlPullRequestNode.nullable() }).nullable()),
      }),
    }),
  }),
});

export const gqlContributionsYear = z.object({
  viewer: z.object({
    contributionsCollection: z.object({
      restrictedContributionsCount: z.number().int(),
      contributionCalendar: z.object({
        weeks: z.array(
          z.object({ contributionDays: z.array(z.object({ date: z.string(), contributionCount: z.number().int() })) }),
        ),
      }),
    }),
  }),
});

const contributedRepo = z.object({
  repository: z.object({ id: z.string(), nameWithOwner: z.string(), isPrivate: z.boolean() }),
});

export const gqlCommitContributionRepos = z.object({
  viewer: z.object({
    contributionsCollection: z.object({
      commitContributionsByRepository: z.array(contributedRepo),
      pullRequestContributionsByRepository: z.array(contributedRepo),
    }),
  }),
});
