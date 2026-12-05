// The provider contract (provider-sdk testkit) against the GitHub MSW fixtures.
import { contractChecks, type ContractScenario } from '@odw/provider-sdk/testkit';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { githubProvider } from './index.js';
import { AUTH_METHOD } from './manifest.js';
import { HELLO, PR7, conn, makeDeps, lifecycle, oauthCredentials, useFixtures } from './test-support/github.js';

const SCENARIOS: Record<ContractScenario, string[]> = {
  happy: ['happy'],
  http401: ['error-401'],
  http403: ['error-403'],
  http404: ['error-404'],
  http429: ['primary-429'],
  http5xx: ['error-500'],
  // Needs no request: the App method reports the contribution calendar as unavailable.
  unsupported: [],
};

const scenarios = { use: (name: ContractScenario) => useFixtures(...SCENARIOS[name]) };

beforeAll(lifecycle.beforeAll);
afterEach(lifecycle.afterEach);
afterAll(() => {
  expect(lifecycle.afterAll()).toEqual([]);
});

describe('github provider contract (fine-grained PAT)', () => {
  const checks = contractChecks({ factory: githubProvider, makeDeps: () => makeDeps(), conn: conn(), repo: HELLO, pr: PR7, scenarios });
  for (const c of checks.filter((x) => x.name !== 'unsupported capabilities are reported and honoured')) {
    it(c.name, () => c.run());
  }
});

describe('github provider contract (GitHub App user token)', () => {
  // A PAT connection has every capability available; the App method is where 'unavailable' shows up (calendar).
  const checks = contractChecks({
    factory: githubProvider,
    makeDeps: () => makeDeps(oauthCredentials()),
    conn: conn(AUTH_METHOD.app),
    repo: HELLO,
    pr: PR7,
    scenarios,
  });
  for (const c of checks.filter((x) => x.name === 'unsupported capabilities are reported and honoured')) {
    it(c.name, () => c.run());
  }
});
