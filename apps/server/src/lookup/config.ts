// The public lookup's configuration is parsed in ../config.ts (loadLookupConfig), next to every other variable the server
// reads; this module re-exports it for the lookup code.
export { LOOKUP_DAILY_LIMIT_DEFAULT, loadLookupConfig, type LookupConfig } from '../config.js';
