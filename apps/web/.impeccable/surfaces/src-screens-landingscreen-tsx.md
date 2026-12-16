---
version: 1
slug: "src-screens-landingscreen-tsx"
primary_target: "src/landing/LandingScreen.tsx"
related_targets: ["src/components/AppShell.tsx"]
---

# Landing (/) — hosted instance, logged-out visitor

Mode: Persuade. Audience: a developer (or a curious peer) who arrives at a hosted ODW instance without an account. Job: understand in seconds that typing a username shows that account's public year, honestly; act by looking one up. Secondary: sign in with a provider to claim/own a report; owner login stays a quiet footer link. Proof: product truth only (what is read, what is not, lower bounds, no rankings). No testimonials, counts or invented claims; any sample figure is labelled "Sample".

## Direction contract

THESIS: The page is a survey reading slip, not a hero banner: a measurement form whose first line you fill in. It refuses the category default of headline + screenshot + three feature cards.

OWN-WORLD: Climate Record paper and navy, survey blue rules, mono readings with slashed zero, square 2px edges, no shadow; record red appears only on the one sample "record" cell. Ruled form rows, mono row labels, hatch for "not collected".

STORY: Visitor reads "Read the public record of any developer", types a login in the form line, picks GitHub (or GitLab when on), submits to /lookup/:provider/:login. Below, slip rows state what is read, what is not, and how long it is kept, each a ruled row with a mono label (amended: no footnotes; the rows are short enough to state their own source). Then sign-in path, then footer with privacy, erasure, contact.

FIRST VIEWPORT: wordmark top left, theme menu right; slip in 7/5: Fraunces title in the left 7 columns; lede and the ruled input line "provider / login ____ [Read the year]" at 44px+ in the right 5; below both, across the full measure, a sample year strip (53x7 heat cells, synthetic, labelled Sample) that fills week by week once. Amended after the first capture: the strip in a 5-column cell made 9px squares that no longer read as a year. Primary action = submit button in the form line.

FORM: Ölçüm fişi (survey reading slip), position 4 on my ordered list; seed: rolled in the design session (concept-seed, unscoped); the user locked this card as THE ROLL; the roll key was not retained.

Signature motion: the sample strip fills week by week once on load (CSS stagger), reduced-motion shows it filled.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
