// The provider contract (provider-sdk testkit) against the Bitbucket MSW fixtures.
import { contractChecks, type ContractScenario } from '@odw/provider-sdk/testkit';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { bitbucketProvider } from './index.js';
import { HELLO, PR7, conn, lifecycle, makeDeps, useFixtures } from './test-support/bitbucket.js';

const SCENARIOS: Record<ContractScenario, string[]> = {
  happy: ['happy'],
  http401: ['error-401'],
  http403: ['error-403'],
  http404: ['error-404'],
  http429: ['rate-429'],
  http5xx: ['error-500'],
  // Needs no request: the contribution calendar and commit verification are statically unavailable.
  unsupported: [],
};

const scenarios = { use: (name: ContractScenario) => useFixtures(...SCENARIOS[name]) };

beforeAll(lifecycle.beforeAll);
afterEach(lifecycle.afterEach);
afterAll(() => {
  expect(lifecycle.afterAll()).toEqual([]);
});

describe('bitbucket provider contract (API token)', () => {
  const checks = contractChecks({
    factory: bitbucketProvider,
    makeDeps: () => makeDeps(),
    conn: conn(),
    repo: HELLO,
    pr: PR7,
    scenarios,
    queries: { pullRequests: { scope: { repo: HELLO }, states: ['open', 'merged', 'closed'], order: 'updated_desc' } },
  });
  for (const c of checks) {
    it(c.name, () => c.run());
  }
});
