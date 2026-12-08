# Sharing a Wrapped

A Wrapped can be turned into a share card: a single image that summarises the period without exposing private
details. Sharing happens on your instance and in your browser: you download a file and decide yourself where it goes.
ODW has no share service and no third-party renderer. If you want a link instead of a file, you can publish the card
as a [public page](#public-page) on your own instance and revoke it at any time.

The design decisions behind this page are recorded in the
[P6 amendments](RESEARCH_AND_ARCHITECTURE_REPORT.md#p6-amendments-2026-12-06) (P6-A2 to P6-A11) and in report §11.5.

## Opening the composer

Open a Wrapped and choose **Share**. The composer lives at `/wrapped/:id/share`, needs the admin session like every
other page, and shows:

- a live preview of the card;
- the redaction options (below), all starting at the private defaults;
- a "What's in this image" list that states, line by line, what the current card shows and what it hides;
- the download buttons.

Options are not stored (P6-A7). Every time you open the composer it starts again from the defaults, so a choice made
for one card never carries over silently to the next.

Only a Wrapped can be shared, not the dashboard or a monthly report (P6-A8).

## Card sizes

| Size | Pixels | Typical use |
|---|---|---|
| Story | 1080 × 1920 | Phone stories, vertical posts |
| Landscape | 1200 × 630 | Link previews, social posts |
| Square | 1080 × 1080 | Feeds that crop to a square |

## What the card can contain

The card is built from an allow-list (P6-A3), not by removing fields from the full Wrapped. It can contain only:

- the period (`2025`, `March 2025`, or a custom range such as `1 Jan 2025 – 30 Jun 2025`);
- your display name, or its initials;
- up to six figures, in this order, each only when your accounts provide it: commits, active days, longest streak
  (days), pull requests opened, pull requests merged, reviews given. While coverage has gaps a figure is shown as a
  lower bound (`1,234+`). The longest streak is the exception: it is a lower bound only when the streak may be longer
  (some days around it could not be collected), the same rule as the Wrapped glance tile and streak screen;
- up to three top repositories with their commit count and share of commits;
- the languages, on the Wrapped basis (share of activity, whole percents adding up to 100%, each named language with
  the same percent as on the Wrapped languages screen): up to three top languages, then "Other languages" for every
  other named language and "Unknown language" for activity in repositories without language data (shown "<1%" when
  it rounds under 1%). The two aggregate rows are fixed labels, drawn in a neutral grey, and name nothing;
- the archetype;
- the provider split: commits by host (pull requests and reviews are not counted), only when commits came from more
  than one host, marked partial while coverage has gaps;
- the activity pattern (contribution heatmap and by-hour profile);
- the fixed title and the footer "Made with Open Developer Wrapped".

It never contains email addresses, commit messages, pull request titles, descriptions, avatars, profile images or
any other free text from your providers. When the report has private repositories, the list says where their
owners appear with exactly one of four lines: "Private repository owners: shown in the shown names and as
organisation labels", "... shown in the shown names", "... shown as organisation labels" or "... hidden". The
"What's in this image" list always ends with "Never included: emails, commit messages, pull request titles".

## Redaction defaults and options

| Element | Default | Option |
|---|---|---|
| Private repository names | Hidden: shown as `Private repo #n`, where `n` is the repository's rank among your private repositories in the Wrapped | Reveal the names of private repositories you pick by rank (ranks 1 to 50) |
| Owners (organisations) of private repositories | Hidden | Show them: `Private repo #2 · acme` |
| Public repository names | Shown | Hide them: `Public repo #n` |
| Email addresses, commit messages, pull request titles | Never included | None |
| Counts | Exact (`1,234`) | Round to a bucket: `under 10`, `250+`, `1k+`, `2.5k+` |
| Activity pattern | Automatic: hidden when any private repository contributed to the period, shown otherwise | Always hide, or show |
| Name | Display name | Initials only |
| Avatar | Never included | None |
| Provider split | Shown | Hide it |

How the rules are applied:

- **"Private" means "not provably public"** (P6-A4). A repository counts as public only when its provider reported it
  as public. Anything else, including `internal` repositories and repositories whose visibility is unknown, is
  treated as private. A repository that was renamed or moved counts as public only when every name it had is public.
- **Activity "automatic"** (P6-A5) fails closed: if the server cannot tell whether private repositories contributed
  to the heatmap or hour profile, the pattern is hidden. "Show" is an explicit choice you make in the composer.
- **A display name that looks like an email address** is never printed; the card falls back to initials (P6-A6).
- Public names are shown exactly as the provider reports them. A revealed private repository shows only its
  repository name, without its owner or any group path (`tool`, not `acme/tool`); the full name appears only when
  "Show organisation" is also on (§11.5: owners hidden for private repositories). Language names that do not match a
  plain-name pattern are never printed; their share is counted in "Other languages".
- Reveal limit: only private repositories ranked 1 to 50 can be revealed; the card itself shows at most three
  repositories.

## Downloading

| Output | What you get |
|---|---|
| PNG | `odw-wrapped-<period>-<size>.png`, drawn in your browser from the card's SVG (P6-A9). No server-side renderer and no extra dependency |
| Static HTML | `odw-wrapped-<period>.html`: one self-contained page with the card as inline SVG, no scripts, and its own Content Security Policy `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'` plus `referrer: no-referrer` (P6-A10). It makes no network requests when opened |
| Print / PDF | The browser's print dialog with a print stylesheet; choose "Save as PDF" to get a PDF (P6-A11) |

Producing any of these makes **zero external requests**: no fonts, images or scripts are loaded from anywhere but
your instance, and the card uses system fonts (P5-A7).

## Public page

The **Public page** panel on the Share screen publishes the card as a page on your own instance that anyone with the
link can open without signing in: `https://wrapped.example.invalid/p/<slug>`. Nothing is published until you confirm.

**Publishing.** **Publish public page** opens a dialog that lists exactly what becomes public: the same "What's in
this image" list as the composer, for the options selected at that moment. **Publish** stores those options with the
Wrapped and returns the link. One Wrapped has at most one live page.

**What the page shows.** Only the share projection the card is drawn from, never the Wrapped itself: the display name
(or initials), the period, the six readings, at most three top repositories under the same naming rules as the card,
and the languages. It offers the card as PNG downloads in every size and theme, plus embed code. Private repository
names, owners and the activity pattern follow your options exactly as on the card. The page uses no session, sets no
cookie, loads nothing from another origin, and asks search engines not to index it (`robots: noindex`).

**Embedding.** The panel and the page both offer three snippets: README markdown, HTML, and the bare image URL. They
point at `/embed/<slug>/card.png` (or `.svg`), which serves the landscape card by default; add `?size=square` or
`?size=story` and `&theme=night` or `&theme=survey` for the others. Card images are cacheable for 5 minutes.

**Updating.** When the composer options differ from the published ones, **Update to current options** shows the list
for the new options and republishes under the same link.

**Revoking.** **Revoke** asks first, then removes the page at once: the page, its JSON and its images answer "not
found" from that moment. A browser or proxy that already fetched an image may keep showing it for up to 5 minutes. A
revoked link never comes back; publishing again creates a new one.

**Stale and missing.** When the Wrapped behind a page goes stale, its data is deleted, or the slug never existed, the
page answers the same "not found" in every case, so a visitor cannot tell which. The panel marks a stale page and
offers the update.

**Origin.** Links and snippets are built from `ODW_PUBLIC_URL`, so that variable must be the address visitors use.
Operator notes (reverse-proxy caching, rate limits, restores) are in [security.md](security.md#operator-checklist).

## Stale Wrapped

A Wrapped is a snapshot. When newer synced data or a changed setting makes it stale, it cannot be shared: the
composer refuses with a "snapshot stale" message (P6-A2). Create a fresh Wrapped for the period, then share that one.
This keeps a card from showing figures that no longer match what the instance holds.

## What sharing does not do

- Downloading does not publish anything. A public URL exists only after you choose **Publish public page**
  ([Public page](#public-page)); there is no link shortener and no upload to anyone else.
- It does not contact any third party, including the providers.
- It does not change the Wrapped or store the options.

What you post after downloading is up to you. Check the "What's in this image" list before you post. Once a file has
left your machine, ODW cannot recall it.

See also [privacy.md](privacy.md), "Share and export", and [security.md](security.md).
