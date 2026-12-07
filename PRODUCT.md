# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Primary: a developer who self-hosts their own instance (single admin). They connect their provider accounts, sync, explore
the dashboard, play their Wrapped story for a year or period, and share it as a card or an opt-in public page.
Secondary: visitors who land on a published public Wrapped page or see an embedded card (e.g. in a README) and never sign in.

## Product Purpose

Open Developer Wrapped (ODW) is an open-source, self-hostable, provider-agnostic developer analytics and year-in-review
app. It turns read-only provider data (commits, pull requests, reviews, languages, activity) into an accurate dashboard
and a shareable Wrapped story. Success: the developer trusts the numbers, enjoys the story, and is proud to share it.

## Positioning

Self-hosted and privacy-first: no maintainer-operated service, no central auth, credentials and data stay on the
owner's server. Provider-neutral: GitHub, Bitbucket, GitLab and future providers are equal citizens, and a year can be
the sum of several providers. Accurate and transparent: coverage gaps are shown (lower bounds such as `1,234+`) instead
of invented metrics.

## Operating Context

- Admin web app (`apps/web`, React) behind an admin session: Setup, Connections, Sync, Repos, Identity (alias
  confirmation), Dashboard, Wrapped story, Share composer, Settings (data, security), About data.
- Share cards are built from an allow-list projection (`packages/reports/src/share`), rendered in the browser and
  downloaded; sizes Story 1080×1920, Square 1080×1080, Landscape 1200×630.
- Public page (planned, confirmed 2026-12-07): opt-in per Wrapped at an unguessable slug, revocable, serving only the
  allow-list projection, plus a live 1200×630 embed image for README/HTML.

## Capabilities and Constraints

- Read-only provider integrations; tokens never reach frontend code and are never logged.
- No email addresses, commit messages, PR titles/descriptions, avatars or free provider text on share surfaces.
- No maintainer credentials, usernames, emails, personal repo names, or deployment details in the app or repo.
- Data can be partial while sync is running; every figure must tolerate gaps and show them honestly.

## Brand Commitments

- Name: "Open Developer Wrapped" / "ODW". No logo exists yet; a wordmark may be designed.
- Open-source and privacy trust cues are part of the brand ("your data stays on your server", what a card shows/hides).
- Provider-neutral: no single provider's branding leads; provider marks only identify sources.
- Inspiration from other wrapped products is allowed; their names, branding, tier labels and layouts are not copied.

## Evidence on Hand

Real data comes only from the owner's own synced accounts. Do not fabricate testimonials, user counts, rankings or
percentile claims ("Top x%") — ODW has no population data.

## Product Principles

1. Truth over spectacle: every number is traceable and gaps are visible.
2. Privacy by projection: share surfaces show only what is explicitly allowed.
3. Owner in control: nothing is public until the owner publishes it, and it can be revoked.
4. Equal providers: the year is about the developer, not a platform.
5. Worth sharing: the story and cards should feel like a celebration.

## Accessibility & Inclusion

WCAG 2.2 AA: contrast, full keyboard use, visible focus, `prefers-reduced-motion` respected. Both dark and light themes.
