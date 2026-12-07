// @number-flow/react is the one animation dependency of the Wrapped story. It must stay inside src/wrapped so the rest
// of the app never pulls it in (and never needs its shadow style past the CSP).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("..", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(tsx?|css)$/.test(name) ? [path] : [];
  });
}

describe("@number-flow/react scope", () => {
  it("is imported only under src/wrapped", () => {
    const users = sourceFiles(SRC)
      .filter((f) => !f.endsWith("number-flow-scope.test.ts"))
      .filter((f) => /["']@number-flow\/react["']/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).split(sep).join("/"));
    expect(users.length).toBeGreaterThan(0);
    expect(users.filter((f) => !f.startsWith("wrapped/"))).toEqual([]);
  });
});
