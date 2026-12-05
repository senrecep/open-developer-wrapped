// One test per classifier row (report §9.3), in table order.
import { describe, expect, it } from 'vitest';
import { classify, SECONDARY_DEFAULT_WAIT_MS, type ClassifyInput } from './classify.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const RESET_S = Date.UTC(2026, 5, 1, 0, 10, 0) / 1000;

function input(o: Partial<ClassifyInput> & { body?: unknown }): ClassifyInput {
  const { body, ...rest } = o;
  return {
    api: 'rest',
    path: '/user/repos',
    status: 200,
    headers: {},
    bodyText: body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body),
    now: NOW,
    ...rest,
  };
}

describe('classify', () => {
  it('row 1: 403 with x-ratelimit-remaining 0 is a primary limit with resetAt and the wait until reset', () => {
    const r = classify(input({ status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(RESET_S) }, body: { message: 'API rate limit exceeded' } }));
    expect(r).toEqual({ kind: 'error', error: { kind: 'RateLimited', scope: 'primary', resetAt: '2026-06-01T00:10:00.000Z', retryAfterMs: 600_000 } });
  });

  it('row 1: 429 with remaining 0 is primary too; without a reset header no resetAt is invented', () => {
    expect(classify(input({ status: 429, headers: { 'x-ratelimit-remaining': '0' } }))).toEqual({ kind: 'error', error: { kind: 'RateLimited', scope: 'primary' } });
  });

  it('row 2: 403 with retry-after is a secondary limit with that wait', () => {
    const r = classify(input({ status: 403, headers: { 'x-ratelimit-remaining': '4000', 'retry-after': '30' }, body: { message: 'You have exceeded a secondary rate limit.' } }));
    expect(r).toEqual({ kind: 'error', error: { kind: 'RateLimited', scope: 'secondary', retryAfterMs: 30_000 } });
  });

  it('row 3: 403 naming the secondary limit without retry-after waits at least a minute', () => {
    const r = classify(input({ status: 403, headers: { 'x-ratelimit-remaining': '4000' }, body: { message: 'You have exceeded a secondary rate limit. Please wait.' } }));
    expect(r).toEqual({ kind: 'error', error: { kind: 'RateLimited', scope: 'secondary', retryAfterMs: SECONDARY_DEFAULT_WAIT_MS } });
  });

  it('row 4: 403 with x-github-sso is sso_required (the header value is not copied)', () => {
    const r = classify(input({ status: 403, headers: { 'x-github-sso': 'required; url=https://github.com/orgs/x/sso?authorization_request=SYNTHETIC' }, body: { message: 'Resource protected by organization SAML enforcement.' } }));
    expect(r).toEqual({ kind: 'error', error: { kind: 'Forbidden', cause: 'sso_required' } });
    expect(JSON.stringify(r)).not.toContain('SYNTHETIC');
  });

  it.each([
    ['Although you appear to have the correct authorization credentials, the organization has an IP allow list enabled', 'ip_allowlist'],
    ['Although you appear to have the correct authorization credentials, the `octo-org` organization has enabled OAuth App access restrictions', 'org_policy'],
    ['This fine-grained personal access token is pending approval by the organization.', 'pending_approval'],
    ['Resource not accessible by personal access token', 'unknown'],
  ] as const)('row 5: other 403 by message: %s -> %s', (message, cause) => {
    expect(classify(input({ status: 403, body: { message } }))).toEqual({ kind: 'error', error: { kind: 'Forbidden', cause } });
  });

  it('429 without any limit header backs off a minute with an unknown scope', () => {
    expect(classify(input({ status: 429 }))).toEqual({ kind: 'error', error: { kind: 'RateLimited', scope: 'unknown', retryAfterMs: SECONDARY_DEFAULT_WAIT_MS } });
  });

  it('row 6: GraphQL 200 with a RATE_LIMITED error is a primary limit', () => {
    const r = classify(input({ api: 'graphql', path: '/graphql', headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(RESET_S) }, body: { data: null, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] } }));
    expect(r).toMatchObject({ kind: 'error', error: { kind: 'RateLimited', scope: 'primary', resetAt: '2026-06-01T00:10:00.000Z' } });
  });

  it('row 6: GraphQL 200 with errors and remaining 0 is a primary limit even without RATE_LIMITED', () => {
    const r = classify(input({ api: 'graphql', path: '/graphql', headers: { 'x-ratelimit-remaining': '0' }, body: { data: null, errors: [{ message: 'something failed' }] } }));
    expect(r).toEqual({ kind: 'error', error: { kind: 'RateLimited', scope: 'primary' } });
  });

  it('row 6: RATE_LIMITED naming the secondary limit is secondary', () => {
    const r = classify(input({ api: 'graphql', path: '/graphql', body: { errors: [{ type: 'RATE_LIMITED', message: 'You have exceeded a secondary rate limit' }] } }));
    expect(r).toEqual({ kind: 'error', error: { kind: 'RateLimited', scope: 'secondary', retryAfterMs: SECONDARY_DEFAULT_WAIT_MS } });
  });

  it('GraphQL 200 with remaining 0 and no errors is ok (the data is kept; the budget goes to the governor)', () => {
    expect(classify(input({ api: 'graphql', path: '/graphql', headers: { 'x-ratelimit-remaining': '0' }, body: { data: { viewer: {} } } }))).toEqual({ kind: 'ok' });
  });

  it('row 7: GraphQL secondary limit in errors[] honours retry-after', () => {
    const r = classify(input({ api: 'graphql', path: '/graphql', headers: { 'retry-after': '12' }, body: { errors: [{ message: 'You have exceeded a secondary rate limit' }] } }));
    expect(r).toEqual({ kind: 'error', error: { kind: 'RateLimited', scope: 'secondary', retryAfterMs: 12_000 } });
  });

  it('row 8: GraphQL data with errors[] is partial with the error types and paths', () => {
    const r = classify(
      input({
        api: 'graphql',
        path: '/graphql',
        body: {
          data: { repository: {} },
          errors: [
            { type: 'FORBIDDEN', path: ['repository', 'ref', 'target', 'history', 'nodes', 1, 'signature'], message: 'x' },
            { type: 'FORBIDDEN', path: ['repository', 'ref', 'target', 'history', 'nodes', 1, 'signature'], message: 'x' },
            { type: 'not a type!', message: 'y' },
          ],
        },
      }),
    );
    expect(r).toEqual({ kind: 'partial', reason: 'graphql_errors:FORBIDDEN', affected: ['repository.ref.target.history.nodes.1.signature'] });
  });

  it('row 8: a null repository with NOT_FOUND still has data -> partial (the adapter maps it to NotFound)', () => {
    const r = classify(input({ api: 'graphql', path: '/graphql', body: { data: { repository: null }, errors: [{ type: 'NOT_FOUND', path: ['repository'] }] } }));
    expect(r).toEqual({ kind: 'partial', reason: 'graphql_errors:NOT_FOUND', affected: ['repository'] });
  });

  it('GraphQL errors without data: NOT_FOUND, FORBIDDEN and unknown types', () => {
    const g = (errors: unknown[]) => classify(input({ api: 'graphql', path: '/graphql', body: { data: null, errors } }));
    expect(g([{ type: 'NOT_FOUND', path: ['repository'] }])).toEqual({ kind: 'error', error: { kind: 'NotFound', resource: 'repository' } });
    expect(g([{ type: 'NOT_FOUND', path: ['node'] }])).toEqual({ kind: 'error', error: { kind: 'NotFound', resource: 'other' } });
    expect(g([{ type: 'FORBIDDEN', message: 'pending approval' }])).toEqual({ kind: 'error', error: { kind: 'Forbidden', cause: 'pending_approval' } });
    expect(g([{ type: 'INTERNAL' }])).toEqual({ kind: 'error', error: { kind: 'InvalidResponse', detail: 'graphql_error:INTERNAL' } });
    expect(g([{ message: 'no type' }])).toEqual({ kind: 'error', error: { kind: 'InvalidResponse', detail: 'graphql_error' } });
  });

  it.each([502, 504])('row 9: %i asks for a smaller page', (status) => {
    expect(classify(input({ api: 'graphql', path: '/graphql', status, body: '<html>Bad Gateway</html>' }))).toEqual({
      kind: 'error',
      error: { kind: 'Transient', status, retryable: true, halvePageSize: true },
    });
  });

  it('row 10: 401 is AuthExpired and refreshable', () => {
    expect(classify(input({ status: 401, body: { message: 'Bad credentials' } }))).toEqual({ kind: 'error', error: { kind: 'AuthExpired', refreshable: true } });
  });

  it('row 11: 404 on a repository path is NotFound repository; elsewhere other', () => {
    expect(classify(input({ status: 404, path: '/repos/o/r/commits/abc' }))).toEqual({ kind: 'error', error: { kind: 'NotFound', resource: 'repository' } });
    expect(classify(input({ status: 404, path: '/repositories/1/pulls/2/reviews' }))).toEqual({ kind: 'error', error: { kind: 'NotFound', resource: 'repository' } });
    expect(classify(input({ status: 404, path: '/user/emails' }))).toEqual({ kind: 'error', error: { kind: 'NotFound', resource: 'other' } });
  });

  it('other 5xx is Transient with its status; 2xx is ok; other 4xx is InvalidResponse', () => {
    expect(classify(input({ status: 500 }))).toEqual({ kind: 'error', error: { kind: 'Transient', status: 500, retryable: true } });
    expect(classify(input({ status: 503 }))).toEqual({ kind: 'error', error: { kind: 'Transient', status: 503, retryable: true } });
    expect(classify(input({ status: 204 }))).toEqual({ kind: 'ok' });
    expect(classify(input({ status: 422, body: { message: 'No commit found' } }))).toEqual({ kind: 'error', error: { kind: 'InvalidResponse', detail: 'http_422' } });
  });

  it('never copies the response body into the error', () => {
    const r = classify(input({ status: 403, body: { message: 'secret-marker pending approval' } }));
    expect(JSON.stringify(r)).not.toContain('secret-marker');
  });
});
