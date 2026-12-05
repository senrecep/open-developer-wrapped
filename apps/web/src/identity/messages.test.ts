import { describe, expect, it } from "vitest";
import { evidenceText, looksLikeEmail, reattributionMessage } from "./messages";

describe("reattributionMessage", () => {
  it("states the attributed commits and that statistics follow", () => {
    expect(reattributionMessage({ attributed: 42, unattributed: 0, promoted: 3, statsJobsEnqueued: 2 })).toBe(
      "Recomputed: 42 commits attributed. Updated statistics arrive with the next background job.",
    );
  });
  it("uses the singular and mentions unmatched commits", () => {
    expect(reattributionMessage({ attributed: 1, unattributed: 5, promoted: 0, statsJobsEnqueued: 0 })).toBe(
      "Recomputed: 1 commit attributed. 5 commits still match no confirmed alias. Updated statistics arrive with the next background job.",
    );
  });
});

describe("evidenceText", () => {
  it("formats counts and handles missing values", () => {
    expect(evidenceText(1)).toBe("1 commit");
    expect(evidenceText(0)).toBe("0 commits");
    expect(evidenceText(undefined)).toBe("Unknown");
    expect(evidenceText(-1)).toBe("Unknown");
  });
});

describe("looksLikeEmail", () => {
  it("accepts addresses and rejects other text", () => {
    expect(looksLikeEmail(" octocat@example.com ")).toBe(true);
    expect(looksLikeEmail("octocat")).toBe(false);
    expect(looksLikeEmail("a b@example.com")).toBe(false);
    expect(looksLikeEmail("<x>@example.com")).toBe(false);
  });
});
