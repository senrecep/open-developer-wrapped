import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as credentialGuard from "./ci-credential-guard.mjs";
import * as noFetch from "./check-no-fetch.mjs";
import * as literals from "./check-provider-literals.mjs";

const here = dirname(fileURLToPath(import.meta.url));
let root: string;

function put(rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function cli(script: string, env: Record<string, string> = {}) {
  const base: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "" };
  return spawnSync(process.execPath, [resolve(here, script)], {
    env: { ...base, ...env, ODW_GUARD_ROOT: root },
    encoding: "utf8",
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "odw-guard-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("ci-credential-guard", () => {
  const example = [
    "ODW_PUBLIC_URL=",
    "SESSION_SECRET=",
    "# ODW_GITHUB_CLIENT_ID=",
    "ODW_GITHUB_CLIENT_SECRET=",
    "BITBUCKET_CLIENT_ID=",
    "GITHUB_TOKEN=",
    "",
  ].join("\n");

  it("extracts provider credential names and skips GitHub Actions GITHUB_* vars", () => {
    expect(credentialGuard.credentialNames(example)).toEqual([
      "BITBUCKET_CLIENT_ID",
      "ODW_GITHUB_CLIENT_ID",
      "ODW_GITHUB_CLIENT_SECRET",
    ]);
  });

  it("passes when all are empty, even if Actions sets GITHUB_TOKEN", () => {
    put(".env.example", example);
    const r = cli("ci-credential-guard.mjs", { GITHUB_TOKEN: "set-by-actions", ODW_GITHUB_CLIENT_ID: "  " });
    expect(r.status).toBe(0);
  });

  it("fails on a non-empty credential and never prints its value", () => {
    put(".env.example", example);
    const r = cli("ci-credential-guard.mjs", { ODW_GITHUB_CLIENT_SECRET: "super-secret-value" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("ODW_GITHUB_CLIENT_SECRET");
    expect(r.stderr + r.stdout).not.toContain("super-secret-value");
  });
});

describe("check-provider-literals (R12)", () => {
  it("flags literals in core packages and web, with line numbers", () => {
    put("packages/analytics/src/a.ts", 'export const x = 1;\nexport const p = "github";\n');
    put("apps/web/src/page.tsx", "export const q = 'gitlab';\n");
    put("packages/sync/src/a.test.ts", "const t = `bitbucket`;\n");
    const v = literals.findViolations(root);
    expect(v).toEqual(
      expect.arrayContaining([
        { file: "packages/analytics/src/a.ts", line: 2, literal: "github" },
        { file: "apps/web/src/page.tsx", line: 1, literal: "gitlab" },
        { file: "packages/sync/src/a.test.ts", line: 1, literal: "bitbucket" },
      ]),
    );
    expect(v).toHaveLength(3);
    expect(cli("check-provider-literals.mjs").status).toBe(1);
  });

  it("allows provider packages, providers.ts, capability-presentation and fixtures", () => {
    put("packages/provider-github/src/index.ts", 'export const id = "github";\n');
    put("apps/server/src/providers.ts", 'export const m = { github: "github" };\n');
    put("apps/web/src/capability-presentation/x.tsx", 'export const id = "bitbucket";\n');
    put("packages/sync/src/fixtures/f.ts", 'export const id = "gitlab";\n');
    expect(literals.findViolations(root)).toEqual([]);
    expect(cli("check-provider-literals.mjs").status).toBe(0);
  });

  it("ignores comments, other strings and non-source files", () => {
    put("packages/domain/src/a.ts", '// "github"\n/* "gitlab" */\nexport const s = "GitHub";\nexport const t = "githubx";\n');
    put("packages/domain/README.md", 'say "github"\n');
    expect(literals.findViolations(root)).toEqual([]);
  });
});

describe("check-no-fetch (R10)", () => {
  it("flags global fetch calls in server and packages", () => {
    put("apps/server/src/a.ts", 'const r = await fetch("http://x");\n');
    put("packages/sync/src/b.ts", "export const g = () => globalThis.fetch(u);\n");
    put("packages/provider-github/src/c.ts", "export const h = () => fetch(u);\n");
    const v = noFetch.findViolations(root);
    expect(v.map((x) => x.file).sort()).toEqual([
      "apps/server/src/a.ts",
      "packages/provider-github/src/c.ts",
      "packages/sync/src/b.ts",
    ]);
    expect(cli("check-no-fetch.mjs").status).toBe(1);
  });

  it("allows provider-sdk http, member fetch, comments, other identifiers and web", () => {
    put("packages/provider-sdk/src/http/client.ts", "export const f = () => fetch(u);\n");
    put("apps/server/src/app.ts", "const r = app.fetch(req);\nconst s = refetch(1);\n// fetch(x)\n");
    put("apps/web/src/api.ts", "export const w = () => fetch('/api/me');\n");
    expect(noFetch.findViolations(root)).toEqual([]);
    expect(cli("check-no-fetch.mjs").status).toBe(0);
  });

  it("flags non-call references to the global fetch (aliasing, element access, destructuring)", () => {
    put("apps/server/src/alias.ts", 'const f = fetch;\nexport const r = () => f("https://x");\n');
    put("packages/sync/src/elem.ts", 'export const r = () => globalThis["fetch"]("https://x");\n');
    put("packages/sync/src/destr.ts", "const { fetch: g } = globalThis;\nexport const r = () => g(u);\n");
    put("packages/sync/src/member.ts", "const h = globalThis.fetch;\nexport const r = () => h(u);\n");
    put("packages/sync/src/arg.ts", "export const r = wrap(fetch);\n");
    put("packages/sync/src/short.ts", "export const o = { fetch };\n");
    const v = noFetch.findViolations(root);
    expect(v).toEqual(
      expect.arrayContaining([
        { file: "apps/server/src/alias.ts", line: 1 },
        { file: "packages/sync/src/elem.ts", line: 1 },
        { file: "packages/sync/src/destr.ts", line: 1 },
        { file: "packages/sync/src/member.ts", line: 1 },
        { file: "packages/sync/src/arg.ts", line: 1 },
        { file: "packages/sync/src/short.ts", line: 1 },
      ]),
    );
    expect(v).toHaveLength(6);
    expect(cli("check-no-fetch.mjs").status).toBe(1);
  });

  it("allows a local binding named fetch (parameter, shorthand), member names and type-only references", () => {
    put(
      "apps/server/src/local.ts",
      [
        "type Handler = (req: Request) => Response;",
        "export function listen(fetch: Handler, port: number) {",
        "  return serve({ fetch, port });",
        "}",
        "export const o = { fetch: 1 };",
        "export class C { fetch() { return 1; } }",
        "export type F = typeof fetch;",
        "export const s = 'fetch';",
        "",
      ].join("\n"),
    );
    expect(noFetch.findViolations(root)).toEqual([]);
  });
});

describe("guards are not blinded by regex literals (F3)", () => {
  const src = 'export const t = (s: string) => s.replace(/\\/*$/, "");\nexport const p = "github";\nexport const r = () => fetch("https://x");\n';

  it("R12 still sees a literal after a regex containing /*", () => {
    put("packages/sync/src/re.ts", src);
    expect(literals.findViolations(root)).toEqual([{ file: "packages/sync/src/re.ts", line: 2, literal: "github" }]);
    expect(cli("check-provider-literals.mjs").status).toBe(1);
  });

  it("R10 still sees a fetch after a regex containing /*", () => {
    put("packages/sync/src/re.ts", src);
    expect(noFetch.findViolations(root)).toEqual([{ file: "packages/sync/src/re.ts", line: 3 }]);
    expect(cli("check-no-fetch.mjs").status).toBe(1);
  });

  it("ignores provider ids inside regex literals and JSX comments", () => {
    put("apps/web/src/r.tsx", 'export const re = /"github"/;\nexport const el = <div>{/* "gitlab" */}</div>;\n');
    expect(literals.findViolations(root)).toEqual([]);
  });
});
