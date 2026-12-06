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
| `1.0.x` | Yes |
| `main` | Best effort; fixes land here first |
| Pre-1.0 snapshots of `main` | No |

Security fixes are released as `1.0.x` patch versions. When a new minor line is released, this table is updated and
names the supported lines.

## Scope notes

ODW is self-hosted. Each operator owns their instance, data volume and encryption key. Reports about a
misconfigured deployment (for example a published port without TLS) are welcome as documentation fixes.
The threat model, the §11 security checklist with evidence for each control, and the controls deferred past 1.0
are in [docs/security.md](docs/security.md); the full reasoning is in the architecture report (section 11).
`/healthz` is intentionally exempt from the Host header allow-list (for container health checks) and returns only
`{status}`; this is not a vulnerability ([docs/env-reference.md](docs/env-reference.md)).
