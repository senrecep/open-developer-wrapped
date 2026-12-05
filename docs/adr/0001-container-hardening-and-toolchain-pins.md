# ADR 0001: Container hardening and toolchain pins

Status: accepted (Phase 1)

## Context

ODW is self-hosted and stores provider credentials encrypted with a master key. Node 25+ images have no corepack, and
dependency-cruiser 18 cannot parse TypeScript 7.0.

## Decision

- The image runs as the unprivileged `node` user under tini, with a read-only root filesystem, `tmpfs` on `/tmp`,
  all capabilities dropped and `no-new-privileges`. Only `/data` and `/secrets` are writable.
- The master key lives on its own volume (`odw-secrets`) so it can be backed up and restored independently of the database.
- pnpm 12.26.0 is installed with `npm install -g` in the image and run through `npx -y pnpm@12.26.0` elsewhere.
- TypeScript stays on 6.0.3 until dependency-cruiser supports 7.
- `pnpm deploy --prod --filter @odw/server` builds the runtime tree; no extra pnpm 12 flags were needed.

## Consequences

Operators must back up two volumes. Revisit the TypeScript pin when dependency-cruiser ships TS 7 support.
