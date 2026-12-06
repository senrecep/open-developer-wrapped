import { describe, expect, it } from "vitest";
import { attachmentFilename, exportFallbackFilename, retryAfterSeconds } from "./download";

const headers = (h: Record<string, string>) => new Headers(h);

describe("attachmentFilename", () => {
  const fallback = "odw-export-2026-01-02.json";
  it("reads filename and prefers filename*", () => {
    expect(attachmentFilename('attachment; filename="odw-export-2026-03-04.json"', fallback)).toBe("odw-export-2026-03-04.json");
    expect(attachmentFilename("attachment; filename=odw-export.json", fallback)).toBe("odw-export.json");
    expect(attachmentFilename(`attachment; filename="a.json"; filename*=UTF-8''b.json`, fallback)).toBe("b.json");
  });
  it("falls back for a missing or unsafe name", () => {
    expect(attachmentFilename(null, fallback)).toBe(fallback);
    expect(attachmentFilename("attachment", fallback)).toBe(fallback);
    expect(attachmentFilename('attachment; filename="../etc/passwd"', fallback)).toBe(fallback);
    expect(attachmentFilename('attachment; filename=".hidden"', fallback)).toBe(fallback);
    expect(attachmentFilename('attachment; filename="a..json"', fallback)).toBe(fallback);
    expect(attachmentFilename("attachment; filename*=UTF-8''%E0%A4%A", fallback)).toBe(fallback);
    expect(attachmentFilename('attachment; filename="a b.json"', fallback)).toBe(fallback);
  });
});

describe("exportFallbackFilename", () => {
  it("uses the local calendar date", () => {
    expect(exportFallbackFilename(new Date(2026, 0, 2, 12))).toBe("odw-export-2026-01-02.json");
    expect(exportFallbackFilename(new Date(2026, 11, 31, 23))).toBe("odw-export-2026-12-31.json");
  });
});

describe("retryAfterSeconds", () => {
  it("parses whole seconds and ignores other forms", () => {
    expect(retryAfterSeconds(headers({ "retry-after": "120" }))).toBe(120);
    expect(retryAfterSeconds(headers({ "x-retry-after": " 7 " }))).toBe(7);
    expect(retryAfterSeconds(headers({ "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }))).toBeNull();
    expect(retryAfterSeconds(headers({}))).toBeNull();
  });
});
