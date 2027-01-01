# Open Developer Wrapped

An open-source, self-hostable developer analytics and year-in-review platform, in the spirit of "Wrapped" summaries.
It is provider-agnostic: GitHub (github.com and GitHub Enterprise Server), Bitbucket Cloud and GitLab (GitLab.com and
self-managed), with others possible through the same provider contract. Each instance uses its own
provider credentials and its own database. It does not need a central service and depends on no maintainer account.

Principles: privacy first, read-only integrations, the fewest permissions possible, no source-code collection. When a
provider cannot supply a number, the app says so instead of estimating it. One exception: the languages of a Bitbucket
repository without a language label are estimated from file extensions and sizes.

## Status

**v1.2.5 covers P1-P8 and the Climate Record redesign with opt-in public pages: GitHub (github.com and GitHub Enterprise Server 3.9+), Bitbucket Cloud and GitLab (GitLab.com and self-managed 16.0+), the dashboard, Wrapped, share/export, self-hosting, co-authored commits, the commit walk cost cap, large-repository filtered mode, and password-confirmed account security (passkeys, password change, sign out other sessions), and several GitHub fine-grained tokens per account, one per resource owner.**

Changes per release are in [CHANGELOG.md](CHANGELOG.md). The approved design and every phase's amendments are in
[docs/RESEARCH_AND_ARCHITECTURE_REPORT.md](docs/RESEARCH_AND_ARCHITECTURE_REPORT.md).

## Quickstart (Docker)

```sh
docker compose -f docker/compose.yaml up -d --build
```

Create the first admin account with the `odw` CLI inside the container (primary path, report section 11.7). It
prompts for name, email and password (the password is not echoed). With `--name` and `--email`, the password can
also be piped on stdin (`-T` disables the TTY):

```sh
docker compose -f docker/compose.yaml exec odw odw admin create
# or: printf '%s\n' "$PASSWORD" | docker compose -f docker/compose.yaml exec -T odw odw admin create --name "Admin" --email admin@example.com
```

Then open http://localhost:3000. The setup wizard continues from the existing admin: sign in and confirm the key
backup to finish setup.

Fallback: open http://localhost:3000 before any admin exists and use the one-time setup token from the wizard. It is
written to `/data/setup-token` inside the container (`docker compose -f docker/compose.yaml exec odw cat /data/setup-token`).

Back up the `odw-secrets` volume, which holds the encryption key, separately from `odw-data`
([docs/backup-restore.md](docs/backup-restore.md), "Backing up the key").

Full installation, upgrade and rollback steps: [docs/self-hosting.md](docs/self-hosting.md).

### Backups

Scheduled backups are off until you add the backup overlay. Pass the same `-f` files to every later command:

```sh
docker compose -f docker/compose.yaml -f docker/compose.backup.yaml up -d
docker compose -f docker/compose.yaml -f docker/compose.backup.yaml exec odw odw backup now
docker compose -f docker/compose.yaml -f docker/compose.backup.yaml exec odw odw backup verify /backups/odw-2026-12-06.db
```

Restore with the server stopped:

```sh
docker compose -f docker/compose.yaml -f docker/compose.backup.yaml stop odw
docker compose -f docker/compose.yaml -f docker/compose.backup.yaml run --rm odw odw restore /backups/odw-2026-12-06.db --yes
docker compose -f docker/compose.yaml -f docker/compose.backup.yaml up -d
```

Backups hold your activity metadata in plaintext and never the key. Details, including the opt-in Litestream
overlay (`docker/compose.litestream.yaml`): [docs/backup-restore.md](docs/backup-restore.md).

### Exposing the instance

Compose publishes the app on `127.0.0.1:3000` only, so a fresh instance (and its setup wizard) is not reachable from
the network. For remote access, use the Caddy overlay (automatic HTTPS). Point DNS for your domain at the host, open
ports 80 and 443, and run from the repository root:

```sh
ODW_DOMAIN=odw.example.com docker compose -f docker/compose.yaml -f docker/compose.caddy.yaml up -d
```

The overlay removes odw's host port, so Caddy is the only way in, and sets `ODW_PUBLIC_URL`, `ODW_ALLOWED_HOSTS` and
`ODW_TRUSTED_PROXIES` for you ([docker/compose.caddy.yaml](docker/compose.caddy.yaml),
[docker/Caddyfile](docker/Caddyfile)). Caddy sits at a pinned address that odw trusts for `X-Forwarded-For`, so the
login lockout is per client.

With another reverse proxy, set `ODW_PUBLIC_URL`, `ODW_ALLOWED_HOSTS` and `ODW_TRUSTED_PROXIES` (the proxy's exact
address; without it every client behind the proxy shares one login lockout, see
[docs/env-reference.md](docs/env-reference.md)). `ODW_HOST_PORT` changes the host port. `ODW_BIND=0.0.0.0` publishes
on every interface over plain HTTP; Docker-published ports bypass host firewalls such as ufw, so only do this on a
trusted network and after the admin account exists. nginx and Traefik examples: [docs/reverse-proxy.md](docs/reverse-proxy.md).

### Overlays

| Overlay | Adds | Command |
|---|---|---|
| `docker/compose.caddy.yaml` | Caddy with automatic HTTPS | `ODW_DOMAIN=odw.example.com docker compose -f docker/compose.yaml -f docker/compose.caddy.yaml up -d` |
| `docker/compose.backup.yaml` | Daily backups to the `odw-backups` volume | `docker compose -f docker/compose.yaml -f docker/compose.backup.yaml up -d` |
| `docker/compose.litestream.yaml` | Opt-in replication to object storage (plaintext replicas) | `docker compose -f docker/compose.yaml -f docker/compose.litestream.yaml up -d` |

Overlays combine: list every file you use, in the same order, on every command ([docs/docker.md](docs/docker.md)).

Development without Docker: [docs/dev-setup.md](docs/dev-setup.md). Configuration: [docs/env-reference.md](docs/env-reference.md).
Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). Security: [SECURITY.md](SECURITY.md).

## Documents

| Document | Contents |
|---|---|
| [CHANGELOG.md](CHANGELOG.md) | Changes per release |
| [SECURITY.md](SECURITY.md) | Supported versions and how to report a vulnerability |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to contribute |
| **Running an instance** | |
| [docs/self-hosting.md](docs/self-hosting.md) | Installation, first admin, upgrade, rollback, safe exposure |
| [docs/docker.md](docs/docker.md) | The image, volumes, compose file and overlays, everyday commands |
| [docs/reverse-proxy.md](docs/reverse-proxy.md) | Caddy overlay, nginx and Traefik examples, trusted proxies |
| [docs/backup-restore.md](docs/backup-restore.md) | Scheduled and manual backups, verify, restore, key backup, Litestream |
| [docs/env-reference.md](docs/env-reference.md) | Environment variables |
| [docs/security.md](docs/security.md) | Threat model and the §11 security checklist with evidence |
| [docs/privacy.md](docs/privacy.md) | What is collected, sharing, export, delete everything, backups, logs |
| **Using it** | |
| [docs/auth-setup.md](docs/auth-setup.md) | Connecting an account: credential kinds and what they can access |
| [docs/github-setup.md](docs/github-setup.md) | Registering a GitHub App, creating GitHub tokens, GitHub Enterprise Server |
| [docs/bitbucket-setup.md](docs/bitbucket-setup.md) | Atlassian API tokens and Bitbucket OAuth consumers |
| [docs/gitlab-setup.md](docs/gitlab-setup.md) | GitLab personal access tokens, GitLab OAuth applications and self-managed GitLab |
| [docs/api-limitations.md](docs/api-limitations.md) | What each provider API cannot report and how the app shows it |
| [docs/sharing.md](docs/sharing.md) | Share cards: sizes, redaction defaults and options, downloads |
| **Developing** | |
| [docs/dev-setup.md](docs/dev-setup.md) | Development setup, commands, tests, e2e |
| [docs/testing.md](docs/testing.md) | Test layers, guards and how to run them |
| [docs/architecture.md](docs/architecture.md) | Package map, data flow, dependency rules, snapshots |
| [docs/provider-guide.md](docs/provider-guide.md) | The provider contract for adapter authors |
| [docs/release-checklist.md](docs/release-checklist.md) | Steps for cutting a release |
| [docs/adr/0001-container-hardening-and-toolchain-pins.md](docs/adr/0001-container-hardening-and-toolchain-pins.md) | ADR 0001: container hardening and toolchain pins |
| **Design and research** | |
| [docs/RESEARCH_AND_ARCHITECTURE_REPORT.md](docs/RESEARCH_AND_ARCHITECTURE_REPORT.md) | **Start here for design.** Consolidated report: research, architecture, roadmap, risks, and the P1 to P8 amendments |
| [docs/BRIEF.md](docs/BRIEF.md) | Project brief: goals, philosophy, required research and architecture items |
| [docs/research/01-git-wrapped-source-analysis.md](docs/research/01-git-wrapped-source-analysis.md) | Git Wrapped reference implementation: source analysis |
| [docs/research/02-alternatives.md](docs/research/02-alternatives.md) | Survey of alternative open-source projects |
| [docs/research/03-github-api-capabilities.md](docs/research/03-github-api-capabilities.md) | GitHub API capability analysis |
| [docs/research/04-bitbucket-api.md](docs/research/04-bitbucket-api.md) | Bitbucket Cloud API capability analysis |
| [docs/research/05-gitlab-api-analysis.md](docs/research/05-gitlab-api-analysis.md) | GitLab API capability analysis (the research behind the P7 provider), with a short Gitea, Forgejo and Azure DevOps comparison |
| [docs/research/07-architecture.md](docs/research/07-architecture.md) | Full architecture proposal, ADRs and review resolution |
| [docs/research/14-tech-stack-and-self-hosting.md](docs/research/14-tech-stack-and-self-hosting.md) | Technology stack, self-hosting and licence check |
| [docs/spikes/README.md](docs/spikes/README.md) | P1 spike reports index |
| [docs/spikes/OQ-GH1.md](docs/spikes/OQ-GH1.md) | Spike: contribution calendar under a GitHub App user token |
| [docs/spikes/OQ-GH5.md](docs/spikes/OQ-GH5.md) | Spike: author email filter on GitHub commit history |
| [docs/spikes/OQ-GH7.md](docs/spikes/OQ-GH7.md) | Spike: GitHub `noreply` commit email format |
| [docs/spikes/OQ-BB1.md](docs/spikes/OQ-BB1.md) | Spike: Bitbucket commit date semantics |
| [docs/spikes/OQ-BB2.md](docs/spikes/OQ-BB2.md) | Spike: shape of an authenticated Bitbucket 429 |

## Licence

Apache-2.0 (see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)).
