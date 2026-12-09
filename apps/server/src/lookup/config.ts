// The public lookup's configuration is parsed in ../config.ts (loadLookupConfig), next to every other variable the server
// reads; this module re-exports it for the lookup code.
export { LOOKUP_DAILY_LIMIT_DEFAULT, LOOKUP_QUOTA_ALARM_DEFAULT, loadLookupConfig, type LookupConfig, type LookupQuotaAlarm } from '../config.js';
