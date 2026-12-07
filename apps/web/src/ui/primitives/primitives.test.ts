import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ICONS } from "../icons";
import {
  assertBandSum,
  Band,
  Banner,
  bandRects,
  bandSumLine,
  Button,
  EmptyState,
  Footnote,
  FootnoteList,
  FootnoteRef,
  InstrumentPanel,
  Reading,
  ReadingRow,
  readingDisplay,
  RecordStamp,
  RuledTable,
  Toggle,
  type BandSegment,
} from "./index";

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe("band arithmetic", () => {
  const segs: BandSegment[] = [
    { key: "a", label: "Alpha", value: 3, tone: "cat-1" },
    { key: "b", label: "Beta", value: 0, tone: "cat-2" },
    { key: "c", label: "Other", value: 7, tone: "other" },
  ];
  it("writes the sum line with the caller's formatting", () => {
    expect(bandSumLine(segs, 10, (n) => `${n}h`)).toBe("3h + 0h + 7h = 10h");
  });
  it("lays out non-zero parts left to right across the width", () => {
    expect(bandRects(segs, 10, 1000)).toEqual([
      { key: "a", x: 0, width: 300, tone: "cat-1" },
      { key: "c", x: 300, width: 700, tone: "other" },
    ]);
    expect(bandRects(segs, 0, 1000)).toEqual([]);
  });
  it("rejects parts that do not add up, and negative parts", () => {
    expect(() => assertBandSum(segs, 10)).not.toThrow();
    expect(() => assertBandSum(segs, 11)).toThrow(/not the stated total 11/);
    expect(() => assertBandSum([{ key: "x", label: "X", value: -1, tone: "cat-1" }], -1)).toThrow(RangeError);
    expect(() => html(h(Band, { ariaLabel: "Split", segments: segs, total: 12, formatValue: String }))).toThrow();
  });
  it("renders an labelled SVG band, a legend and the visible sum", () => {
    const out = html(h(Band, { ariaLabel: "Hours by kind", segments: segs, total: 10, formatValue: String }));
    expect(out).toContain('role="img"');
    expect(out).toContain('aria-label="Hours by kind"');
    expect(out).toContain("3 + 0 + 7 = 10");
    expect(out.match(/<li>/g)).toHaveLength(3);
    expect(out).not.toContain("style=");
  });
});

describe("readings never show a missing value as 0", () => {
  it("maps each state to its display", () => {
    expect(readingDisplay("value", "12")).toEqual({ text: "12", atLeast: false });
    expect(readingDisplay("zero", "0")).toEqual({ text: "0", atLeast: false });
    expect(readingDisplay("partial", "40")).toEqual({ text: "40", atLeast: true });
    expect(readingDisplay("unavailable", "0")).toEqual({ text: "Unavailable", atLeast: false });
    expect(readingDisplay("not_collected", "0")).toEqual({ text: "Not collected", atLeast: false });
  });
  it("marks partial readings with >= and an explanation for screen readers", () => {
    const out = html(h(ReadingRow, null, h(Reading, { label: "Commits", value: "40", state: "partial" })));
    expect(out).toContain("<dl");
    expect(out).toContain('data-state="partial"');
    expect(out).toContain("≥");
    expect(out).toMatch(/class="sr-only">at least/);
  });
  it("prints words for unavailable and not collected, and no unit", () => {
    for (const state of ["unavailable", "not_collected"] as const) {
      const out = html(h(Reading, { label: "Reviews", value: "0", unit: "h", state }));
      expect(out).not.toMatch(/>0</);
      expect(out).not.toContain("reading-unit");
    }
  });
});

describe("panels, stamps, footnotes, tables", () => {
  it("labels the panel section by its heading at the requested level", () => {
    const out = html(h(InstrumentPanel, { id: "langs", title: "Languages", headingLevel: 3, meta: "2026", children: "body" }));
    expect(out).toContain('<section class="instrument" aria-labelledby="langs-title" id="langs">');
    expect(out).toContain('<h3 id="langs-title"');
  });
  it("stamps a record in text, without animation hooks", () => {
    expect(html(h(RecordStamp, null, "Longest streak"))).toBe('<span class="record-stamp">RECORD · Longest streak</span>');
  });
  it("links footnote references and back-links both ways", () => {
    const ref = html(h(FootnoteRef, { id: "a", n: 1 }));
    expect(ref).toContain('id="fnref-a" href="#fn-a"');
    const list = html(h(FootnoteList, null, h(Footnote, { id: "a", n: 1, children: "Counted from default branches." })));
    expect(list).toContain('id="fn-a"');
    expect(list).toContain('href="#fnref-a"');
  });
  it("renders a ruled table with a caption, column scopes and row headers", () => {
    const out = html(
      h(RuledTable<{ name: string; n: string }>, {
        caption: "Top repositories",
        columns: [{ key: "name", header: "Repository" }, { key: "n", header: "Commits", numeric: true }],
        rows: [{ name: "alpha", n: "12" }],
        rowKey: (r) => r.name,
      }),
    );
    expect(out).toContain('<caption class="sr-only">Top repositories</caption>');
    expect(out).toContain('<th scope="col" class="num align-right">Commits</th>');
    expect(out).toContain('<th scope="row" class="align-left">alpha</th>');
  });
});

describe("controls", () => {
  it("disables and marks a loading button busy", () => {
    const out = html(h(Button, { loading: true }, "Save"));
    expect(out).toContain("disabled");
    expect(out).toContain('aria-busy="true"');
    expect(out).toContain('type="button"');
  });
  it("draws the toggle check only when pressed", () => {
    expect(html(h(Toggle, { pressed: true, onPressedChange: () => {}, children: "Show" }))).toContain('aria-pressed="true"');
    expect(html(h(Toggle, { pressed: true, onPressedChange: () => {}, children: "Show" }))).toContain('data-icon="Check"');
    expect(html(h(Toggle, { pressed: false, onPressedChange: () => {}, children: "Show" }))).not.toContain('data-icon="Check"');
  });
  it("frames banners with an icon and announces errors", () => {
    expect(html(h(Banner, { tone: "warning" }, "Partial"))).toMatch(/^<div class="banner warning" role="note"><svg/);
    expect(html(h(Banner, { tone: "error" }, "Failed"))).toContain('role="alert"');
  });
  it("renders an empty state with its title", () => {
    expect(html(h(EmptyState, { title: "Nothing yet" }))).toContain("Nothing yet");
  });
});

describe("icons", () => {
  it("are 24px stroke SVGs in currentColor, hidden from assistive tech", () => {
    expect(Object.keys(ICONS)).toHaveLength(22);
    for (const [name, Icon] of Object.entries(ICONS)) {
      const out = html(h(Icon));
      expect(out, name).toContain('viewBox="0 0 24 24"');
      expect(out, name).toContain('stroke="currentColor"');
      expect(out, name).toContain('aria-hidden="true"');
      expect(out, name).toContain('fill="none"');
    }
  });
});
