// The provider contract (provider-sdk testkit) against the GitHub Enterprise Server MSW fixtures (fixtures/ghes).
import { contractChecks, type ContractScenario } from '@odw/provider-sdk/testkit';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HELLO, PR7, lifecycle } from './test-support/github.js';
import { ghesConn, ghesProvider, makeGhesDeps, useGhesFixtures } from './test-support/ghes.js';

const SCENARIOS: Record<ContractScenario, string[]> = {
  happy: ['happy'],
  http401: ['error-401'],
  http403: ['error-403'],
  http404: ['error-404'],
  http429: ['error-429'],
  http5xx: ['error-5xx'],
  // Release 3.8.0 (below the minimum) with rate limiting disabled: the contribution calendar is unavailable.
  unsupported: ['unsupported'],
};

const scenarios = { use: (name: ContractScenario) => useGhesFixtures(...SCENARIOS[name]) };

beforeAll(lifecycle.beforeAll);
afterEach(lifecycle.afterEach);
afterAll(() => {
  expect(lifecycle.afterAll()).toEqual([]);
});

describe('github provider contract on GitHub Enterprise Server (fine-grained PAT)', () => {
  const checks = contractChecks({ factory: ghesProvider, makeDeps: () => makeGhesDeps(), conn: ghesConn(), repo: HELLO, pr: PR7, scenarios });
  it('covers every contract check', () => {
    expect(checks.length).toBeGreaterThanOrEqual(9);
  });
  for (const c of checks) {
    it(c.name, () => c.run());
  }
});
