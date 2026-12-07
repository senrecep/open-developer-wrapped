import frauncesDisplay600 from "../../node_modules/@fontsource/fraunces/files/fraunces-latin-600-normal.woff2?url&inline";
import plexMono500 from "../../node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-500-normal.woff2?url&inline";
import plexMono600 from "../../node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-600-normal.woff2?url&inline";
import plexSans400 from "../../node_modules/@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-400-normal.woff2?url&inline";
import plexSans500 from "../../node_modules/@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-500-normal.woff2?url&inline";
import plexSans600 from "../../node_modules/@fontsource/ibm-plex-sans/files/ibm-plex-sans-latin-600-normal.woff2?url&inline";
import { CARD_FONT_FAMILIES } from "@odw/reports/share";
import { cardFontFaceCss } from "./export";

// The card's faces (SIL OFL 1.1, Latin subset) as data URIs, so the composer preview and the downloaded SVG draw in
// the same type as the server PNG, with no request. Loaded on demand: only the share composer pays for the bytes.
export const CARD_FONT_CSS = cardFontFaceCss([
  { family: CARD_FONT_FAMILIES.display, weight: 600, src: frauncesDisplay600 },
  { family: CARD_FONT_FAMILIES.sans, weight: 400, src: plexSans400 },
  { family: CARD_FONT_FAMILIES.sans, weight: 500, src: plexSans500 },
  { family: CARD_FONT_FAMILIES.sans, weight: 600, src: plexSans600 },
  { family: CARD_FONT_FAMILIES.mono, weight: 500, src: plexMono500 },
  { family: CARD_FONT_FAMILIES.mono, weight: 600, src: plexMono600 },
]);
