# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Use GitHub private vulnerability reporting: open the repository's **Security** tab and choose
**Report a vulnerability**. Include the affected version, reproduction steps and the impact you expect.
Never include real tokens, keys or personal data in a report; redact them first.

You can expect an acknowledgement within a few days and a status update as the fix progresses.
Fixes are released as patch versions of the supported lines below, with credit if you want it.

## Supported versions

| Version | Supported |
|---|---|
| `main` (Phase 1, pre-release) | Yes, best effort |
| Tagged releases | Only the latest minor release line, once releases exist |
| Anything older | No |

There is no stable release yet; this table is updated at the first tagged release.

## Scope notes

ODW is self-hosted. Each operator owns their instance, data volume and encryption key. Reports about a
misconfigured deployment (for example a published port without TLS) are welcome as documentation fixes.
The threat model and hardening choices are described in the architecture report (section 11).
`/healthz` is intentionally exempt from the Host header allow-list (for container health checks) and returns only
`{status}`; this is not a vulnerability (docs/env-reference.md).
