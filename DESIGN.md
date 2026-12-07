---
name: Open Developer Wrapped (Climate Record)
description: A year of your own repository activity, read like an instrument log on graph paper. Nothing is ranked against anyone.
colors:
  paper: "#f4f1e8"
  paper-solid: "#f7f5ee"
  other: "#e6e2d8"
  ink: "#0f1a2b"
  ink-2: "#3f4c5e"
  rule: "#1d3557"
  rule-soft: "#c9cfd6"
  navy: "#1d3557"
  blue: "#2f5486"
  survey: "#5b7fa6"
  rail-ink: "#f4f1e8"
  rail-ink-2: "#b9c4d3"
  ramp-0: "#dfe3e6"
  ramp-1: "#b6c6da"
  ramp-2: "#8fa9c6"
  ramp-3: "#2f5486"
  ramp-4: "#0f1a2b"
  cat-4: "#3c7684"
  cat-5: "#6a6890"
  cat-6: "#52704a"
  cat-7: "#7a6650"
  record: "#d1495b"
  record-ink: "#a8323f"
  partial: "#a87512"
  partial-ink: "#7a5410"
  partial-bg: "#f3e8cc"
  danger-ink: "#8c3418"
  ok-ink: "#2c6a3f"
typography:
  display:
    fontFamily: "Fraunces, Georgia, Times New Roman, serif"
    fontSize: "clamp(40px, 6vw, 72px)"
    fontWeight: 600
    lineHeight: 1.08
    letterSpacing: "-0.01em"
  title:
    fontFamily: "Fraunces, Georgia, Times New Roman, serif"
    fontSize: "22px"
    fontWeight: 600
    lineHeight: 1.25
  reading:
    fontFamily: "IBM Plex Mono, ui-monospace, Menlo, Consolas, monospace"
    fontSize: "32px"
    fontWeight: 500
    lineHeight: 1.1
  body:
    fontFamily: "IBM Plex Sans, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.5
  small:
    fontFamily: "IBM Plex Sans, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "IBM Plex Sans, system-ui, Segoe UI, Roboto, sans-serif"
    fontSize: "11px"
    fontWeight: 600
    letterSpacing: "0.06em"
rounded:
  sm: "2px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "40px"
  xxl: "64px"
  touch: "44px"
components:
  button-primary:
    backgroundColor: "{colors.blue}"
    textColor: "{colors.paper-solid}"
    rounded: "{rounded.sm}"
    padding: "8px 16px"
    height: "44px"
  button-primary-hover:
    backgroundColor: "{colors.navy}"
  button-secondary:
    backgroundColor: "{colors.paper-solid}"
    textColor: "{colors.blue}"
    rounded: "{rounded.sm}"
    padding: "8px 16px"
    height: "44px"
  button-danger:
    backgroundColor: "{colors.paper-solid}"
    textColor: "{colors.danger-ink}"
    rounded: "{rounded.sm}"
    height: "44px"
  instrument-panel:
    backgroundColor: "{colors.paper-solid}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "16px"
  reading:
    textColor: "{colors.ink}"
    typography: "{typography.reading}"
    padding: "8px 16px"
  record-stamp:
    textColor: "{colors.record-ink}"
    rounded: "{rounded.sm}"
    padding: "2px 8px"
  badge:
    textColor: "{colors.ink-2}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "2px 8px"
  banner-warning:
    backgroundColor: "{colors.partial-bg}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "8px 16px"
  chip-pressed:
    backgroundColor: "{colors.navy}"
    textColor: "{colors.rail-ink}"
    rounded: "{rounded.sm}"
    height: "44px"
  rail:
    backgroundColor: "{colors.navy}"
    textColor: "{colors.rail-ink}"
    width: "208px"
  nav-item-active:
    backgroundColor: "{colors.rail-ink}"
    textColor: "{colors.navy}"
    height: "44px"
---

# Design System: Open Developer Wrapped (Climate Record)

Source of truth for values: `apps/web/src/ui/tokens.css`. Base rules: `apps/web/src/ui/ui.css`. Components: `apps/web/src/ui/primitives/`, `components/shell`, `components/panel`, `dashboard`, `wrapped`, `share`, `public`. The frontmatter holds the light-theme values; dark values and the semantics below are from the same `tokens.css`. `tokens.test.ts` checks every contrast pair in both themes.

## Overview

**Creative North Star: "The Climate Record"**

The year is a record of observations, not a slideshow of KPI cards. The interface reads like an instrument log: figures on graph paper, ruled tables, hairline instrument frames, footnoted caveats. Every number is a reading taken from the owner's own repositories, and every split reconciles to its total. Nothing is ranked against other people. Colour carries meaning first and decoration never.

Light is a cream survey sheet with a faint blue grid and ink-navy text. Dark is a night chart: navy ground with a cyan grid. The shell is a navy rail beside paper pages. The Wrapped story, share cards and public page use the same world at larger scale: one huge mono figure per sheet, Fraunces for titles, the same hairlines.

**Key Characteristics:**
- Graph-paper ground on a 20px step; flat, no shadows, no glass.
- Hairline (1px) frames with 2px corners.
- Tabular, lining figures everywhere; readings in IBM Plex Mono.
- One ink, one meaning: red only for records, ochre only for partial coverage.
- Gaps are shown, never hidden: hatch for unavailable, dashed for not collected, ochre mark plus footnote for partial.

## Colors

A cream-and-ink survey palette with blue data series; dark mode re-derives every role for a navy night chart and keeps the same meanings.

### Primary
- **Survey Blue** (`blue` #2f5486 light, #7fb2e5 dark): links, primary action, main series, focus ring.
- **Chart Cyan-Blue** (`survey` #5b7fa6 light, #5ec8e5 dark): secondary series, seen-progress marks, wrapped bars.

### Secondary
- **Rail Navy** (`navy` #1d3557 light, #14223a dark): the rail, top bar, drawer, pressed chips and toggles, button hover. Text on it is `rail-ink` (#f4f1e8) and `rail-ink-2` (#b9c4d3).

### Neutral
- **Cream Paper** (`paper` #f4f1e8 / dark #0d1726): page ground under the grid. `paper-solid` (#f7f5ee / #111d30) is for frames, inputs, tables. `other` (#e6e2d8 / #24324a) is the neutral fill and the "other" category.
- **Navy Ink** (`ink` #0f1a2b / #e7edf5): body text. `ink-2` (#3f4c5e / #a9b6c8): secondary text.
- **Rules** (`rule` #1d3557 / #5e7a99 for frames and table heads; `rule-soft` #c9cfd6 / #2a3a52 for inner rules).
- **Heat ramp** `ramp-0..4`: empty to most. Light #dfe3e6 #b6c6da #8fa9c6 #2f5486 #0f1a2b; dark #1a2638 #1d4a63 #2a7896 #4fb0d0 #a6ecf8.
- **Categories** `cat-1..7` in order for languages and repos; light #2f5486 #5b7fa6 #1d3557 #3c7684 #6a6890 #52704a #7a6650. Beyond seven folds into `other`.

### Semantic
- **Record Red** (`record` #d1495b, `record-ink` #a8323f; dark #ff6b7d, #ff8592): personal records only.
- **Partial Ochre** (`partial` #a87512, `partial-ink` #7a5410, `partial-bg` #f3e8cc; dark #d9a441, #e3b965, #2a2110): data the app could not fully collect.
- **Danger** (`danger-ink` #8c3418 / #f2a58e) for errors and destructive actions; **OK** (`ok-ink` #2c6a3f / #8fd19e) for success.

### Named Rules
**The One Ink One Meaning Rule.** Red marks a record and nothing else, never an error or emphasis. Ochre marks partial coverage and always comes with the word "partial" and a footnote, never colour alone.

**The Theme Mirror Rule.** The `prefers-color-scheme` dark block and the `[data-theme="dark"]` block stay identical; a test enforces it. Theme is chosen by the person and stored as `odw-theme`.

**The Floor Rule.** WCAG 2.2 AA in both themes: body text 4.5:1 on paper, paper-solid, partial-bg and other; focus ring and every data mark 3:1; adjacent heat steps and the top step are checked by test. Change a token and let the test decide.

## Typography

**Display Font:** Fraunces 600 (Georgia fallback)
**Body Font:** IBM Plex Sans 400/500/600 (system-ui fallback)
**Label/Mono Font:** IBM Plex Mono 400/500/600

**Character:** a precise grotesk for the interface, a tabular mono for every reading, and a single serif voice for page titles and the Wrapped stage. All three are self-hosted woff2 (`font-src 'self'`); the server raster vendors the same three.

### Hierarchy
- **Display** (Fraunces 600, `clamp(40px, 6vw, 72px)`, 1.05-1.1): Wrapped archetype name (`clamp(32px, 7vw, 64px)`), Wrapped title (`clamp(28px, 5vw, 56px)`), public page name.
- **Figure** (Plex Mono 500, `clamp(64px, 14vw, 168px)`, 1, tracking -0.04em): the one large reading on a Wrapped sheet.
- **Title** (Fraunces 600, 22px, 1.25): page `h1`. Panel and section headings are Plex Sans 600 at 15-22px.
- **Reading** (Plex Mono 500, 32px, 1.1; 24px on phones): dashboard instrument readings.
- **Body** (Plex Sans 400, 15px, 1.5; prose capped near 60-68ch).
- **Small** (13px): footnotes, meta, captions.
- **Label** (Plex Sans 600, 11px, tracking 0.06em, uppercase): reading labels, table heads, rail group names, legend labels, badges.

### Named Rules
**The One Numeral Rule.** All numbers use `tabular-nums lining-nums`; readings and chart labels use the mono face and `slashed-zero`. A figure keeps its numerals at every size.

## Layout

A 208px fixed navy rail at 1024px and up; below that a 56px sticky navy top bar with a native-dialog drawer. Page content sits in a 1200px max container with 24/40/64px padding (16/24/40px on small screens). Page headers are a title row above a 1px `rule`, 60px minimum. The dashboard reads top to bottom: six readings, the 365-day strip, monthly normals beside a records column (3:2 split from 1280px), reconciled provider and language bands, then the ranked repo roster.

Spacing scale is 4/8/16/24/40/64px (`--space-1..6`). Touch targets are 44px (`--touch`). Readings go 6, 3, 2 columns (breakpoints 1280 and 768 on the dashboard tiles; 1024 and 640 on the panel readings). On phones the period and filter controls fold into one summary row, with icon-only Share and Play buttons on the same row, so readings begin in the first screen. Wrapped sheets are a max 52rem column; the public page is a 3, 2, 1 column card grid (1024, 640) with every card letterboxed in a 4:3 frame; the share composer is a two-column layout from 1024px with sticky options.

## Elevation & Depth

Flat. Depth comes from hairline frames, a heavier 1px `rule` on tables and panel heads, tonal layering of `paper-solid` over the graph-paper `paper`, and a 50% navy scrim behind native dialogs and the drawer. The only shadow in the app is a 1px bottom hairline under a share-card preview (`0 1px 0 rule-soft`).

### Named Rules
**The No Shadow Rule.** Surfaces are flat and square-ish. No glow, blur, glass or floating card.

## Shapes

Corners are 2px everywhere (`--radius`); rules are 1px (`--hairline`). Frames are full boxes, never side stripes. Empty states and opt-in blocks use dashed hairlines; the record stamp is the one tilted element (-1.2deg, static). Spinners and the record stamp's tilt are the only non-orthogonal forms; spinners and line icons are the only circles (no avatars).

## Components

### Buttons
- **Shape:** 2px corners, 44px minimum height and width, 8px 16px padding, icon gap 8px.
- **Primary:** Survey Blue fill, paper-solid text; hover goes to Rail Navy.
- **Secondary:** paper-solid fill, blue text, `rule` border. **Quiet:** transparent, border appears on hover. **Danger:** paper-solid, `danger-ink` text and border. **Link:** underlined text. Disabled is 60% opacity.
- **Focus:** 2px `focus` outline, 2px offset; on navy surfaces the ring is paper (`focus-on-navy`).

### Instrument Panel and Readings
A hairline frame with a ruled title bar (title in Plex Sans 600, meta in label type), readings in a hairline-celled `dl`, and numbered footnotes at the foot. A reading is label, mono value, unit, detail and a state: `value`, `zero` (value in ink-2), `partial` (ochre square mark plus a footnote), `unavailable` (diagonal hatch cell), `not_collected` (dashed frame, italic word). A footnote reference sits after the value, not in the label. Dashboard tile figures never wrap: they shrink with the tile (`clamp(1.25rem, 15cqi, 32px)`), and the "How it is counted" link sits directly under the figure, above any missing-repositories disclosure.

### Record Stamp
Mono 12px uppercase, `record-ink` text with a `record` hairline frame, tilted -1.2deg. The only red element; wraps rather than widening a phone column.

### Ruled Table
Required caption, row-header first column, numbers right-aligned in mono, label-type heads under a 1px `rule`, `rule-soft` between rows.

### Band
A 24px stacked SVG bar whose segments must sum to the total (dev build throws otherwise), separated by 2px paper-solid strokes, with a legend and a visible sum line. Categories use `cat-1..7` then `other`; partial and record tones exist.

### Charts
Dashboard charts (365-day strip heatmap, monthly normals, punch card, funnel) use `ramp-0..4` for intensity, `blue` for bars, `rule-soft` grid lines, 11px labels, horizontal scroll inside a measured container when narrow. Wrapped charts (monthly bars with the peak in `blue` and a record in `record`, heat grid, share meter, bands) use the same tokens with `wr-` classes and carry captions and text equivalents.

### Chips, Toggles, Badges, Banners
Chips and toggles are 44px, `rule-soft` or `rule` bordered; pressed is Rail Navy with rail-ink text. Badges are 11px uppercase with a full currentColor hairline (ok, warn, danger, neutral). Banners are full frames with an icon (info blue, warning ochre on `partial-bg`, error `danger-ink`) and a title, never a side stripe. The overview has one ochre status line above the readings: it folds partial coverage and a stale sync into one sentence, with the explanation behind a single Details disclosure.

### Navigation
Rail items are 44px, rail-ink on navy, hover shows a `rail-ink-2` hairline, the current page is inverted (navy on rail-ink, weight 600). Group names are label type. The wordmark is a Fraunces 26px mark over a 12px name. A skip link leads to `main`. The drawer is a native dialog sliding in over 240ms.

### Wrapped Player
A sheet: graph-paper ground behind a 1px `rule` frame, `space-5` padding (24/16 on phones). One Fraunces title, one large mono figure, a ruled list of supporting readings, footnote-style notes under a short rule. Controls are 44px: previous and next, and a row of 44px progress cells with 4px bars (seen in `survey`, current 8px in `ink`). The controls never leave the screen and never cover the sheet: on screens at least 32rem tall the stage shell is bounded to the viewport, the sheet scrolls inside its frame and the controls are the column's last row. Figures are Plex Mono; a unit after a figure ("days", "PRs") is set in Plex Sans. Insights sit under a hairline rule, never beside a stripe. The welcome sheet is text only: title, name and "From" the providers, with no avatar or chips. Top repositories are one ruled row each: rank, mono name, share bar and mono count on one line on desktop; on phones a long name wraps onto a second line (break opportunity after the slash) while rank, bar and count stay in their columns. Summary and archetype sheets use ruled lists.

The heat grid under the year carries a quiet month scale: one hairline `rule-soft` tick at each month start with a 11px mono label beside it (on phones the alternate labels drop). When the sheet has more content below its visible end, a "More below" cue (11px mono uppercase label on a short fade to `paper-solid`, non-interactive, `aria-hidden`) shows at the foot of the scrolling sheet and disappears at the end.

### Share Card
Drawn by `@odw/reports/share` as pure SVG with fixed palettes, never reading the page theme. Formats: story 1080x1920, square 1080x1080, landscape 1200x630. Themes: `paper` (cream, ink-navy), `night` (navy, cyan grid), `survey` (navy sheet, paper-colour rules). Fonts are the same three Plex and Fraunces files in `apps/server/assets/fonts` for the server raster. The web preview and the SVG download embed the latin woff2 subsets as data URIs in an inner `<style>` (`apps/web/src/share/card-fonts.ts`, a lazy chunk), so the card renders in its own type without a network request. Layout: the supporting readings are one ruled five-cell row on square and landscape (uniform label and figure size) and a ruled label/value list on story; the language and provider legends are ruled tables with the percentage set right after the name; leftover height is spread evenly over the gaps (at most 72px each). Colours are plain `#rrggbb` with the grid pre-blended. Every PNG goes through `renderCardPng`, which writes tEXt chunks recording Software, Source, Creation Time and Period.

### Public Page
`/p/:slug` is a Fraunces name, a mono lede, a 3-column grid of letterboxed card images with captions, three ruled tables and a footer rule. A lower-bound figure ("≥ 64") carries a numbered footnote in the readings panel and in the record table. It only sees the allow-list projection from `packages/reports/src/share/build.ts`. The embed snippet is a code block with a copy action.

### Loading State
A one-line `loading-state` status message in `ink-2` (role `status`) is the announcement; `Skeleton` placeholders are 12px `ramp-0` rules with 2px corners, the last at 60% width, `aria-hidden`, shown only where the shape of the content is known. A busy button shows a 14px stroked ring with one open quarter, spinning at `--dur-3` only when motion is welcome. No shimmer, no pulsing blocks.

### Favicon
`apps/web/public/favicon.svg` (plus a 32px `.ico`) is a 32px cream square with a 2px navy hairline frame and 2px corners holding three navy bars and one tall `record` red bar, the same mark language as the charts. In dark it switches ground to `ink` and frame and bars to `rail-ink-2`; the red bar stays.

### Icons
22 stroked SVG icons, 24px grid, 2px stroke, round joins, `currentColor`, `aria-hidden`.

### Motion
At most one authored moment per screen: a NumberFlow count-in on a reading, the Wrapped sheet entrance (24px rise and fade, `--dur-3`), the drawer slide. Easing is `--ease-out-expo` (cubic-bezier(0.16, 1, 0.3, 1)); durations 120/240/480ms. Colour transitions on controls use `--dur-1`. Under `prefers-reduced-motion: reduce` every duration is 0 and animations stop; the content is identical.

## Do's and Don'ts

### Do:
- **Do** use only token values; the frontmatter and `tokens.css` are the source.
- **Do** put the word and a footnote on every partial figure, and a hatch or dashed cell on unavailable or not-collected ones.
- **Do** make every split add up and show the sum line.
- **Do** keep every control at 44px and give each chart a caption and a text equivalent.
- **Do** use inline SVG icons only, with `aria-hidden`.
- **Do** check any new colour pair against the floor in both themes before it ships.

### Don't:
- **Don't** use record red for anything but a personal record.
- **Don't** show rankings, percentiles or comparisons with other people.
- **Don't** add eyebrow text above headings.
- **Don't** use Unicode symbols or emoji as icons.
- **Don't** use side-stripe borders, gradient text, glass or blur panels, or rounded floating cards.
- **Don't** use inline `style` attributes; the CSP has no `'unsafe-inline'`.
- **Don't** load third-party fonts or assets.
