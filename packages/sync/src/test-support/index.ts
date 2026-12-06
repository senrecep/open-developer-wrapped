// @odw/sync/test-support: the scripted-adapter harness and the frontier world model, for tests only.
export { createHarness, adapterFor, repo, commit, sha, pullRequest, PROVIDER, BASE_URL, VIEWER_EMAILS, silentLogger } from './harness.js';
export type { Harness, Script, EngineOptions, ConnectionOptions } from './harness.js';
export {
  FRONTIER_K,
  FRONTIER_TZ,
  FRONTIER_MAIN,
  FRONTIER_CONNECTION,
  FRONTIER_REPO,
  FRONTIER_AUTHORS,
  worldCommitsArb,
  worldOpArb,
  appendCommits,
  newWorld,
  applyWorldOp,
  worldAncestors,
  publishWorld,
  createFrontierHarness,
  syncWorld,
  aboveBoundaryShas,
} from './frontier-world.js';
export type { FrontierWorld, WorldNode, WorldOp } from './frontier-world.js';
