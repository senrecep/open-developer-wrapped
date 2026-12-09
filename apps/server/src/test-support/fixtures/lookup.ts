// Fakes for the public username lookup: a provider HttpClient answering the lookup's one GraphQL request per login
// (no network), a Turnstile verifier with a set verdict, and a synthetic instance token. Fixture accounts are
// `octocat` (a user) and `example-org` (an organization) only.
import { randomBytes } from 'node:crypto';
import type { HttpClient, HttpRequest, HttpResponse } from '@odw/provider-sdk';
import type { TurnstileVerdict, TurnstileVerifier } from '../../lookup/turnstile.js';

/** A random token per test run, so any leak check matches only this value. */
export const SYNTHETIC_LOOKUP_TOKEN = ['synthetic', 'lookup', randomBytes(12).toString('hex')].join('-');
export const OCTOCAT_ID = '583231';

/** Body of a successful lookup of `login` (a user account). */
export function lookupUserBody(login = 'octocat', id = Number(OCTOCAT_ID), rateLimit = { limit: 5000, remaining: 4900, resetAt: '2026-06-01T01:00:00Z' }): string {
  return JSON.stringify({
    data: {
      rateLimit,
      repositoryOwner: {
        __typename: 'User',
        databaseId: id,
        login,
        contributionsCollection: {
          hasAnyRestrictedContributions: true,
          restrictedContributionsCount: 7,
          totalCommitContributions: 120,
          totalIssueContributions: 4,
          totalPullRequestContributions: 9,
          totalPullRequestReviewContributions: 3,
          totalRepositoriesWithContributedCommits: 30,
          contributionCalendar: {
            totalContributions: 143,
            weeks: [{ contributionDays: [{ date: '2026-01-02', contributionCount: 5 }, { date: '2026-05-31', contributionCount: 2 }] }],
          },
          commitContributionsByRepository: [
            { repository: { nameWithOwner: 'example-org/private-thing', isPrivate: true, primaryLanguage: { name: 'Go' } }, contributions: { totalCount: 90 } },
            { repository: { nameWithOwner: 'octocat/hello-world', isPrivate: false, primaryLanguage: { name: 'TypeScript' } }, contributions: { totalCount: 20 } },
          ],
        },
      },
    },
  });
}

export const ORGANIZATION_BODY = JSON.stringify({ data: { repositoryOwner: { __typename: 'Organization' } } });
export const NOT_FOUND_BODY = JSON.stringify({ data: { repositoryOwner: null }, errors: [{ type: 'NOT_FOUND' }] });

export type LookupAnswer = Partial<HttpResponse> | Error | Promise<Partial<HttpResponse>>;

export interface FakeLookupHttp extends HttpClient {
  sent: HttpRequest[];
  /** Logins the fake was asked for, in order. */
  logins: string[];
  /** Changes the answer for every later request. */
  answer(fn: (login: string) => LookupAnswer): void;
}

/**
 * Provider client of the lookup: `octocat` is a user, `example-org` an organization, anything else unknown (unless
 * `answer` says otherwise).
 */
export function fakeLookupHttp(): FakeLookupHttp {
  const sent: HttpRequest[] = [];
  const logins: string[] = [];
  let fn: (login: string) => LookupAnswer = (login) =>
    login === 'octocat' ? { bodyText: lookupUserBody() } : login === 'example-org' ? { bodyText: ORGANIZATION_BODY } : { bodyText: NOT_FOUND_BODY };
  return {
    sent,
    logins,
    answer(next) {
      fn = next;
    },
    async send(req) {
      sent.push(req);
      const login = (JSON.parse(req.body ?? '{}') as { variables?: { login?: string } }).variables?.login ?? '';
      logins.push(login);
      const out = await fn(login);
      if (out instanceof Error) throw out;
      return { status: 200, headers: {}, bodyText: '{}', ...out };
    },
  };
}

export interface FakeVerifier extends TurnstileVerifier {
  tokens: string[];
  verdict: TurnstileVerdict;
}

export function fakeVerifier(verdict: TurnstileVerdict = 'ok'): FakeVerifier {
  const v: FakeVerifier = {
    tokens: [],
    verdict,
    async verify(token) {
      v.tokens.push(token);
      return v.verdict;
    },
  };
  return v;
}
