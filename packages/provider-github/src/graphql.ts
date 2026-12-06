// Persisted GraphQL documents (report §11.7). GitHub has no server-side persisted queries, so the SDK guard accepts a
// GraphQL POST only when its `query` is byte-equal to one of these documents. Every variation (page size, optional
// filters, 'graph' vs 'full' fields, PR ordering) is therefore a variable or an @include directive: documents are
// never built from strings at runtime. None selects Blob, Tree, text or object(expression:) (no file contents), and
// none is a mutation or subscription. The one object(oid:) lookup reads only a Commit's author dates.

const VIEWER = `query viewer {
  viewer {
    id
    databaseId
    login
    name
  }
}`;

const VIEWER_REPOSITORIES = `query viewerRepositories($first: Int!, $after: String) {
  viewer {
    repositories(first: $first, after: $after, ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER], orderBy: {field: PUSHED_AT, direction: DESC}) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        nameWithOwner
        description
        pushedAt
        updatedAt
        defaultBranchRef {
          name
        }
        languages(first: 100, orderBy: {field: SIZE, direction: DESC}) {
          totalCount
          edges {
            size
            node {
              name
            }
          }
        }
      }
    }
  }
}`;

const REPO_REFS = `query repoRefs($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    refs(refPrefix: "refs/heads/", first: $first, after: $after, orderBy: {field: ALPHABETICAL, direction: ASC}) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        name
        target {
          oid
        }
      }
    }
  }
}`;

const REF_HISTORY = `query refHistory($owner: String!, $name: String!, $qualifiedName: String!, $first: Int!, $after: String, $since: GitTimestamp, $author: CommitAuthor, $full: Boolean!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $qualifiedName) {
      target {
        ... on Commit {
          history(first: $first, after: $after, since: $since, author: $author) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              oid
              committedDate
              authoredDate
              parents(first: 100) {
                totalCount
                nodes {
                  oid
                }
              }
              author {
                email
                date
                name @include(if: $full)
                user {
                  id
                  login
                }
              }
              authors(first: 5) {
                nodes {
                  email
                  user {
                    id
                  }
                }
              }
              committer @include(if: $full) {
                email
                user {
                  id
                  login
                }
              }
              message @include(if: $full)
              additions @include(if: $full)
              deletions @include(if: $full)
              changedFilesIfAvailable @include(if: $full)
              signature @include(if: $full) {
                isValid
                state
              }
            }
          }
        }
      }
    }
  }
}`;

const VIEWER_PULL_REQUESTS = `query viewerPullRequests($first: Int!, $after: String, $states: [PullRequestState!], $orderField: IssueOrderField!) {
  viewer {
    id
    pullRequests(first: $first, after: $after, states: $states, orderBy: {field: $orderField, direction: DESC}) {
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        id
        number
        title
        state
        isDraft
        createdAt
        updatedAt
        mergedAt
        closedAt
        additions
        deletions
        changedFiles
        commits {
          totalCount
        }
        author {
          __typename
          login
          ... on User {
            id
          }
          ... on Bot {
            id
          }
        }
        repository {
          id
          nameWithOwner
          defaultBranchRef {
            name
          }
        }
      }
    }
  }
}`;

const VIEWER_REVIEWED_PULL_REQUESTS = `query viewerReviewedPullRequests($from: DateTime!, $to: DateTime!, $first: Int!, $after: String) {
  viewer {
    id
    contributionsCollection(from: $from, to: $to) {
      pullRequestReviewContributions(first: $first, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          occurredAt
          pullRequest {
            id
            number
            title
            state
            isDraft
            createdAt
            updatedAt
            mergedAt
            closedAt
            additions
            deletions
            changedFiles
            commits {
              totalCount
            }
            author {
              __typename
              login
              ... on User {
                id
              }
              ... on Bot {
                id
              }
            }
            repository {
              id
              nameWithOwner
              defaultBranchRef {
                name
              }
            }
          }
        }
      }
    }
  }
}`;

const PR_REVIEWS = `query prReviews($owner: String!, $name: String!, $number: Int!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviews(first: $first, after: $after) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          state
          submittedAt
          author {
            __typename
            login
            ... on User {
              id
            }
            ... on Bot {
              id
            }
          }
        }
      }
    }
  }
}`;

const CONTRIBUTIONS_YEAR = `query contributionsYear($from: DateTime!, $to: DateTime!) {
  viewer {
    contributionsCollection(from: $from, to: $to) {
      restrictedContributionsCount
      contributionCalendar {
        weeks {
          contributionDays {
            date
            contributionCount
          }
        }
      }
    }
  }
}`;

const COMMIT_CONTRIBUTION_REPOS = `query commitContributionRepos($from: DateTime!, $to: DateTime!) {
  viewer {
    contributionsCollection(from: $from, to: $to) {
      commitContributionsByRepository(maxRepositories: 100) {
        repository {
          id
          nameWithOwner
          isPrivate
        }
      }
      pullRequestContributionsByRepository(maxRepositories: 100) {
        repository {
          id
          nameWithOwner
          isPrivate
        }
      }
    }
  }
}`;

// The author date with its original UTC offset for one commit: the REST commit detail normalises it to UTC, and a
// promoted observation needs the raw value a full listing would have written (§12.4 step 4).
const COMMIT_AUTHOR_DATE = `query commitAuthorDate($owner: String!, $name: String!, $oid: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        authoredDate
        author {
          date
        }
      }
    }
  }
}`;

export const GRAPHQL_DOCUMENTS = Object.freeze({
  viewer: VIEWER,
  viewerRepositories: VIEWER_REPOSITORIES,
  repoRefs: REPO_REFS,
  refHistory: REF_HISTORY,
  viewerPullRequests: VIEWER_PULL_REQUESTS,
  viewerReviewedPullRequests: VIEWER_REVIEWED_PULL_REQUESTS,
  prReviews: PR_REVIEWS,
  contributionsYear: CONTRIBUTIONS_YEAR,
  commitContributionRepos: COMMIT_CONTRIBUTION_REPOS,
  commitAuthorDate: COMMIT_AUTHOR_DATE,
} as const);

export type GraphqlDocumentId = keyof typeof GRAPHQL_DOCUMENTS;

export const GRAPHQL_DOCUMENT_IDS = Object.keys(GRAPHQL_DOCUMENTS) as GraphqlDocumentId[];

/**
 * GitHub Enterprise Server documents: the github.com set with one field renamed. GHES has no
 * `Commit.changedFilesIfAvailable` (github.com only); its `Commit.changedFiles` carries the same count.
 */
export const GRAPHQL_DOCUMENTS_GHES: Readonly<Record<GraphqlDocumentId, string>> = Object.freeze(
  Object.fromEntries(
    GRAPHQL_DOCUMENT_IDS.map((id) => [id, GRAPHQL_DOCUMENTS[id].replaceAll('changedFilesIfAvailable', 'changedFiles')]),
  ) as Record<GraphqlDocumentId, string>,
);

/** The persisted documents of one deployment (github.com or GHES). */
export type GraphqlDocumentSet = Readonly<Record<GraphqlDocumentId, string>>;
