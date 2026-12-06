// The provider contract (provider-sdk testkit) against the GitLab MSW fixtures, for gitlab.com (EE) and a self-managed
// CE instance under a relative URL root.
import { contractChecks, type ContractScenario } from '@odw/provider-sdk/testkit';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HELLO, MR7, conn, factory, lifecycle, makeDeps, useFixtures, type Edition } from './test-support/gitlab.js';

const SCENARIOS: Record<ContractScenario, string> = {
  happy: 'happy',
  http401: 'error-401',
  http403: 'error-403-insufficient-scope',
  http404: 'error-404',
  http429: 'error-429',
  http5xx: 'error-5xx',
  // Only the instance probe: the calendar and commit verification are unavailable without a request.
  unsupported: 'unsupported',
};

beforeAll(lifecycle.beforeAll);
afterEach(lifecycle.afterEach);
afterAll(() => {
  expect(lifecycle.afterAll()).toEqual([]);
});

for (const edition of ['ee', 'ce'] as const satisfies readonly Edition[]) {
  describe(`gitlab provider contract (${edition}, personal access token)`, () => {
    const f = factory(edition);
    const checks = contractChecks({
      factory: f,
      makeDeps: () => makeDeps(edition, undefined, f),
      conn: conn(edition),
      repo: HELLO,
      pr: MR7,
      scenarios: { use: (name) => useFixtures(`${edition}/${SCENARIOS[name]}`) },
    });
    for (const c of checks) {
      it(c.name, () => c.run());
    }
  });
}
