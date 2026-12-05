Only folder in apps/web that may name a provider (report section 9.7 gate, dependency rule R12).

`index.ts` holds every provider-specific string the SPA shows: provider names, auth method titles and token
creation steps, the write-scope warning, manual-revoke help, coverage reason and source labels, sync issue labels,
job type and rate-limit bucket labels, alias kind and source labels, extra token-form fields and the token expiry
note, issue hints, capability and support labels, and opt-in titles with their cost preview. Screens pass ids through these functions
and never branch on them; every function falls back to neutral text for unknown keys.
