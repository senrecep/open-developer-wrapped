// Capability types live in @odw/domain (R2) and are re-exported here.
export type {
  CapabilityKey,
  CapabilityMap,
  CapabilitySemantics,
  CapabilityState,
  ResolvedCapabilities,
  UnavailableReason,
} from '@odw/domain';
export * from './contract.js';
export type * from './dto.js';
export * from './errors.js';
export type * from './infra.js';
export { abortError, isAbortError, throwIfAborted } from './abort.js';
export {
  MAX_CO_AUTHORS,
  MAX_CO_AUTHOR_LINE,
  coAuthorTrailerEmail,
  isPrimaryAuthorEntry,
  parseCoAuthorTrailers,
  toCoAuthors,
} from './co-authors.js';
export {
  classifyCommon,
  failureFromResponse,
  isSuccess,
  parseRetryAfterMs,
  readJson,
  serverDateOf,
  type ResponseClassifier,
} from './classify.js';
export { createRateGovernor, MAX_RATE_BACKOFF_MS, type RateGovernorOptions, type SnapshotRateGovernor } from './governor.js';
export * from './http/index.js';
export {
  nextLinkUrl,
  paginateConnection,
  paginateLink,
  paginateNextField,
  withCostCap,
  type ConnectionPage,
  type ConnectionPaginatorOptions,
  type LinkPaginatorOptions,
  type NextFieldPaginatorOptions,
} from './pagination.js';
export { contractRangeSatisfied, createProviderRegistry, validateProviderFactory } from './registry.js';
export { dtoSchemas, parseDto, type DtoSchemaDriftChecks, type DtoSchemaName } from './schemas.js';
