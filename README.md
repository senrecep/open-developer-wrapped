# Open Developer Wrapped

An open-source, self-hostable developer analytics and year-in-review platform, in the spirit of "Wrapped" summaries.
It is provider-agnostic: GitHub and Bitbucket Cloud first, with GitLab and others later. Each instance uses its own
provider credentials and its own database. It does not need a central service and depends on no maintainer account.

Principles: privacy first, read-only integrations, the fewest permissions possible, no source-code collection. When a
provider cannot supply a number, the app says so instead of estimating it.

## Status

**Phase 1 in progress (core infrastructure).** Phase 0 (research and architecture) was approved on 2026-12-05.
The server, first-run setup wizard and empty dashboard are being built; provider integrations come in later phases.
The approved decisions and the GitHub "Full coverage" amendment are under "Approval record" in the report. Phase 1 deviations and schema changes are listed under "P1 amendments (2026-12-05)" at the end of the same report.

## Quickstart (Docker)

```sh
docker compose -f docker/compose.yaml up -d --build
```

Create the first admin account with the `odw` CLI inside the container (primary path, report section 11.7). It
prompts for name, email and password (the password is not echoed). With `--name` and `--email`, the password can
also be piped on stdin (`-T` disables the TTY):

```sh
docker compose -f docker/compose.yaml exec odw odw admin create
# or: printf '%s\n' "$PASSWORD" | docker compose -f docker/compose.yaml exec -T odw odw admin create --name "Ada" --email ada@example.com
```

Then open http://localhost:3000. The setup wizard continues from the existing admin: sign in and confirm the key
backup to finish setup.

Fallback: open http://localhost:3000 before any admin exists and use the one-time setup token from the wizard. It is
written to `/data/setup-token` inside the container (`docker compose -f docker/compose.yaml exec odw cat /data/setup-token`).

Back up the `odw-secrets` volume, which holds the encryption key, separately from `odw-data`.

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
trusted network and after the admin account exists.

Development without Docker: [docs/dev-setup.md](docs/dev-setup.md). Configuration: [docs/env-reference.md](docs/env-reference.md).
Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). Security: [SECURITY.md](SECURITY.md).

## Documents

| Document | Contents |
|---|---|
| [docs/dev-setup.md](docs/dev-setup.md) | Development setup, commands, tests, e2e |
| [docs/env-reference.md](docs/env-reference.md) | Environment variables |
| [docs/BRIEF.md](docs/BRIEF.md) | Project brief: goals, philosophy, required research and architecture items |
| [docs/RESEARCH_AND_ARCHITECTURE_REPORT.md](docs/RESEARCH_AND_ARCHITECTURE_REPORT.md) | **Start here.** Consolidated Phase 0 report: executive summary, decisions needing approval, research synthesis, architecture, roadmap, risks and open questions |
| [docs/research/01-git-wrapped-source-analysis.md](docs/research/01-git-wrapped-source-analysis.md) | Git Wrapped reference implementation: source analysis |
| [docs/research/02-alternatives.md](docs/research/02-alternatives.md) | Survey of alternative open-source projects |
| [docs/research/03-github-api-capabilities.md](docs/research/03-github-api-capabilities.md) | GitHub API capability analysis |
| [docs/research/04-bitbucket-api.md](docs/research/04-bitbucket-api.md) | Bitbucket Cloud API capability analysis |
| [docs/research/05-gitlab-api-analysis.md](docs/research/05-gitlab-api-analysis.md) | GitLab API capability analysis (future provider), with a short Gitea, Forgejo and Azure DevOps comparison |
| [docs/research/07-architecture.md](docs/research/07-architecture.md) | Full architecture proposal, ADRs and review resolution |
| [docs/research/14-tech-stack-and-self-hosting.md](docs/research/14-tech-stack-and-self-hosting.md) | Technology stack, self-hosting and licence check |

## Licence

Apache-2.0 (see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)).
