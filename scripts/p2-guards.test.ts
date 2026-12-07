import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fixtures from "./check-fixtures.mjs";
import * as prodTree from "./check-prod-tree.mjs";

const here = dirname(fileURLToPath(import.meta.url));
let root: string;

function put(rel: string, content: string | Buffer = ""): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function cli(script: string, args: string[] = []) {
  return spawnSync(process.execPath, [resolve(here, script), ...args], {
    env: { PATH: process.env.PATH ?? "", ODW_GUARD_ROOT: root },
    encoding: "utf8",
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "odw-p2-guard-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// Token-shaped samples are assembled at runtime, so no secret-looking literal is ever committed.
const body = (n: number, ch = "A") => ch.repeat(n);
const sample = {
  ghp: "gh" + "p_" + body(36),
  gho: "gh" + "o_" + body(36, "b"),
  ghs: "gh" + "s_" + body(36, "9"),
  fineGrained: "github" + "_pat_" + body(22) + "_" + body(59, "x"),
  gitlab: "gl" + "pat-" + body(20, "z"),
  atlassian: "ATA" + "TT" + body(30, "Q"),
  pem: "-----BEGIN " + "RSA PRIVATE" + " KEY-----",
  email: "dev" + "@" + "corp.test",
  noreplyReal: "4711+someone" + "@" + "users.noreply.github.com",
  ip: ["10", "20", "30", "40"].join("."),
};

/** A realistic, clean recorded payload: must pass. */
const cleanPayload = JSON.stringify(
  {
    login: "octocat-1",
    id: 583231,
    email: "user1@example.invalid",
    commit: {
      author: { name: "Octo Cat", email: "583231+octocat-1@users.noreply.github.com", date: "2026-03-01T10:00:00Z" },
      committer: { name: "Octo Cat", email: "octocat-2@users.noreply.github.com" },
    },
    ssh_url: "git@github.example.com:octocat-1/hello-world.git",
    clone_url: "https://github.example.com/octocat-1/hello-world.git",
    homepage: "https://docs.example.org/hello",
    owner_mail: "maintainer@mail.example.com",
    node_version: "v22.11.0",
    package: "drizzle-orm@0.45.4",
    remote_addr: "192.0.2.10",
    proxy_addr: "198.51.100.7",
    egress: "203.0.113.254",
    headers: { "content-type": "application/json", vary: "Accept, Authorization, Cookie", etag: 'W/"abc"' },
  },
  null,
  2,
);

describe("check-fixtures: rules", () => {
  it("passes a clean, realistic payload", () => {
    expect(fixtures.scanText(cleanPayload)).toEqual([]);
  });

  it("knows the documentation IPv4 ranges", () => {
    expect(fixtures.isDocumentationIPv4([192, 0, 2, 1])).toBe(true);
    expect(fixtures.isDocumentationIPv4([198, 51, 100, 255])).toBe(true);
    expect(fixtures.isDocumentationIPv4([203, 0, 113, 0])).toBe(true);
    expect(fixtures.isDocumentationIPv4([192, 0, 3, 1])).toBe(false);
    expect(fixtures.isDocumentationIPv4([10, 0, 0, 1])).toBe(false);
  });

  it("allows only example domains and octocat-style noreply addresses", () => {
    expect(fixtures.isAllowedEmail("user1@example.com")).toBe(true);
    expect(fixtures.isAllowedEmail("a@sub.example.org")).toBe(true);
    expect(fixtures.isAllowedEmail("x@example.invalid")).toBe(true);
    expect(fixtures.isAllowedEmail("octocat@users.noreply.github.com")).toBe(true);
    expect(fixtures.isAllowedEmail("12+octocat-3@users.noreply.github.com")).toBe(true);
    expect(fixtures.isAllowedEmail(sample.noreplyReal)).toBe(false);
    expect(fixtures.isAllowedEmail(sample.email)).toBe(false);
    expect(fixtures.isAllowedEmail("x@notexample.invalid")).toBe(false);
    expect(fixtures.isAllowedEmail("x@example.com.evil.test")).toBe(false);
  });

  it("flags every provider token shape and private keys, with masked excerpts", () => {
    const text = [sample.ghp, sample.gho, sample.ghs, sample.fineGrained, sample.gitlab, sample.atlassian, sample.pem].join(
      "\n",
    );
    const hits = fixtures.scanText(text);
    expect(hits.map((h: { rule: string; line: number }) => [h.rule, h.line])).toEqual([
      ["github-token", 1],
      ["github-token", 2],
      ["github-token", 3],
      ["github-fine-grained-pat", 4],
      ["gitlab-token", 5],
      ["atlassian-token", 6],
      ["private-key", 7],
    ]);
    const printed = JSON.stringify(hits);
    for (const secret of [sample.ghp, sample.gho, sample.ghs, sample.fineGrained, sample.gitlab, sample.atlassian]) {
      expect(printed).not.toContain(secret);
    }
  });

  it("flags non-example emails, non-documentation IPs and masks them", () => {
    const hits = fixtures.scanText(`{"email": "${sample.email}",\n "a": "${sample.noreplyReal}",\n "ip": "${sample.ip}"}`);
    expect(hits).toEqual([
      { rule: "email", line: 1, excerpt: "d***@corp.test" },
      { rule: "email", line: 2, excerpt: "4***@users.noreply.github.com" },
      { rule: "ipv4", line: 3, excerpt: "10.x.x.x" },
    ]);
  });

  it("ignores version-like dotted numbers and out-of-range octets", () => {
    expect(fixtures.scanText("1.2.3.4.5 v10.0.0.1.2 999.1.1.1 semver 1.2.3")).toEqual([]);
  });

  it("flags credential headers in header-name position only", () => {
    const yes = [
      "Authorization: Bearer redacted",
      '{"authorization": "redacted"}',
      "  proxy-authorization = x",
      "Cookie: a=b",
      '{"Set-Cookie": "a=b"}',
      '[{"name": "Authorization", "value": "redacted"}]',
    ];
    for (const line of yes) {
      expect(fixtures.scanText(line).map((h: { rule: string }) => h.rule)).toContain("credential-header");
    }
    expect(fixtures.scanText("Vary: Accept, Authorization")).toEqual([]);
    expect(fixtures.scanText('{"vary": "Accept, Cookie"}')).toEqual([]);
  });

  it("masks by rule", () => {
    expect(fixtures.mask("email", "dev@corp.test")).toBe("d***@corp.test");
    expect(fixtures.mask("ipv4", "10.1.2.3")).toBe("10.x.x.x");
    expect(fixtures.mask("credential-header", "Authorization")).toBe("Authorization");
    expect(fixtures.mask("github-token", sample.ghp)).toBe(`ghp_***(${sample.ghp.length} chars)`);
  });
});

describe("check-fixtures: tree scan", () => {
  it("scans root, e2e and nested fixtures dirs, skipping node_modules and dist", () => {
    put("fixtures/github/user.json", cleanPayload);
    put("e2e/fixtures/a.json", "{}");
    put("packages/provider-github/test/fixtures/repos.json", "{}");
    put("apps/server/src/fixtures/b.har", "{}");
    put("packages/provider-github/node_modules/x/fixtures/c.json", sample.ghp);
    put("packages/provider-github/dist/fixtures/d.json", sample.ghp);
    put("packages/provider-github/src/not-a-fixture.ts", sample.ghp);
    expect(fixtures.fixtureFiles(root)).toEqual([
      "apps/server/src/fixtures/b.har",
      "e2e/fixtures/a.json",
      "fixtures/github/user.json",
      "packages/provider-github/test/fixtures/repos.json",
    ]);
    expect(fixtures.findViolations(root)).toEqual([]);
  });

  it("scans every subfolder of a fixtures dir (coverage, dist, test-results) except node_modules and .git", () => {
    put("packages/provider-github/fixtures/coverage/x.json", `{"t":"${sample.ghp}"}`);
    put("packages/provider-github/fixtures/dist/y.json", "{}");
    put("fixtures/test-results/z.json", "{}");
    put("fixtures/node_modules/pkg/n.json", sample.ghp);
    put("fixtures/.git/config", sample.ghp);
    expect(fixtures.fixtureFiles(root)).toEqual([
      "fixtures/test-results/z.json",
      "packages/provider-github/fixtures/coverage/x.json",
      "packages/provider-github/fixtures/dist/y.json",
    ]);
    expect(fixtures.findViolations(root).map((v) => [v.file, v.rule])).toEqual([
      ["packages/provider-github/fixtures/coverage/x.json", "github-token"],
    ]);
  });

  it("reports file, line, rule for violations, including binary files", () => {
    put("packages/provider-github/test/fixtures/repos.json", `{\n  "token": "${sample.ghp}"\n}\n`);
    put("fixtures/blob.bin", Buffer.concat([Buffer.from([0, 255, 1]), Buffer.from(`\n${sample.email}`)]));
    expect(fixtures.findViolations(root)).toEqual([
      { file: "fixtures/blob.bin", rule: "email", line: 2, excerpt: "d***@corp.test" },
      {
        file: "packages/provider-github/test/fixtures/repos.json",
        rule: "github-token",
        line: 2,
        excerpt: `ghp_***(${sample.ghp.length} chars)`,
      },
    ]);
  });

  it("CLI exits 0 on a clean tree and 1 on a violating one, never printing the secret", () => {
    put("fixtures/github/user.json", cleanPayload);
    const ok = cli("check-fixtures.mjs");
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("check-fixtures: ok (1 fixture file(s) scanned)");

    put("packages/provider-github/test/fixtures/bad.json", `{"t": "${sample.gitlab}", "ip": "${sample.ip}"}`);
    const bad = cli("check-fixtures.mjs");
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("packages/provider-github/test/fixtures/bad.json:1: gitlab-token");
    expect(bad.stderr).toContain("ipv4 (10.x.x.x)");
    expect(bad.stdout + bad.stderr).not.toContain(sample.gitlab);
  });
});

/** Builds a synthetic `pnpm deploy` output: server dist, .pnpm store entries, @odw packages linked like pnpm does. */
function deployTree(opts: { dirty?: boolean; leaks?: string[]; noMigrations?: boolean; unbuilt?: string } = {}) {
  const t = "out";
  put(`${t}/package.json`, "{}");
  put(`${t}/dist/main.js`, "");
  for (const f of [...prodTree.SERVER_FONT_FILES, "OFL.txt", "PROVENANCE.md"]) put(`${t}/assets/fonts/${f}`, "");
  for (const e of ["better-auth@1.7.29", "zod@4.6.7", "react-native-x@1.0.0", ...(opts.leaks ?? [])]) {
    put(`${t}/node_modules/.pnpm/${e}/node_modules/.keep`);
  }
  for (const name of ["db", "domain", "sync"]) {
    const store = `${t}/node_modules/.pnpm/@odw+${name}@file+packages+${name}/node_modules/@odw/${name}`;
    put(`${store}/package.json`, "{}");
    if (opts.unbuilt !== name) put(`${store}/dist/index.js`, "");
    if (opts.dirty && name === "domain") {
      put(`${store}/src/index.ts`, "");
      put(`${store}/tsconfig.json`, "{}");
      put(`${store}/tsconfig.tsbuildinfo`, "{}");
      put(`${store}/dist/model.test.js`, "");
    }
    // third-party packages nested below an @odw package are out of scope
    put(`${store}/node_modules/zod/src/index.ts`, "");
  }
  const db = `${t}/node_modules/.pnpm/@odw+db@file+packages+db/node_modules/@odw/db`;
  if (!opts.noMigrations) {
    put(`${db}/migrations/0000_init.sql`, "");
    put(`${db}/migrations/meta/_journal.json`, "{}");
  }
  mkdirSync(join(root, t, "node_modules/@odw"), { recursive: true });
  symlinkSync(join(root, db), join(root, t, "node_modules/@odw/db"), "dir");
  symlinkSync(join(root, t, "node_modules/@odw/missing"), join(root, t, "node_modules/@odw/dangling"), "dir");
  if (opts.dirty) {
    put(`${t}/src/main.ts`, "");
    put(`${t}/tsconfig.build.json`, "{}");
  }
  return join(root, t);
}

describe("check-prod-tree: rules", () => {
  it("uses the check-image.sh step 6 expression on .pnpm entry names", () => {
    expect(
      prodTree.devOnlyEntries([
        "vitest@5.1.2_@types+node@25.0.0",
        "react@19.2.0",
        "react-dom@19.2.0_react@19.2.0",
        "react-native-x@1.0.0",
        "@types+node@25.0.0",
        "@esbuild+linux-x64@0.27.0",
        "esbuild@0.27.0",
        "drizzle-orm@0.45.4_better-sqlite3@13.2.0",
        "typescript@6.0.3",
        "better-auth@1.7.29",
        "scheduler@0.27.0",
      ]),
    ).toEqual([
      "@esbuild+linux-x64@0.27.0",
      "@types+node@25.0.0",
      "esbuild@0.27.0",
      "react-dom@19.2.0_react@19.2.0",
      "react@19.2.0",
      "scheduler@0.27.0",
      "typescript@6.0.3",
      "vitest@5.1.2_@types+node@25.0.0",
    ]);
  });

  it("classifies build inputs", () => {
    expect(prodTree.isNonRuntimeName("src", true)).toBe(true);
    expect(prodTree.isNonRuntimeName("dist", true)).toBe(false);
    expect(prodTree.isNonRuntimeName("tsconfig.json", false)).toBe(true);
    expect(prodTree.isNonRuntimeName("tsconfig.build.json", false)).toBe(true);
    expect(prodTree.isNonRuntimeName("tsconfig.tsbuildinfo", false)).toBe(true);
    expect(prodTree.isNonRuntimeName("a.test.js", false)).toBe(true);
    expect(prodTree.isNonRuntimeName("a.test.d.ts", false)).toBe(true);
    expect(prodTree.isNonRuntimeName("index.js", false)).toBe(false);
    expect(prodTree.isNonRuntimeName("testing.js", false)).toBe(false);
  });

  it("parses arguments", () => {
    expect(prodTree.parseArgs([])).toEqual({ tree: undefined, keep: false });
    expect(prodTree.parseArgs(["--tree", "x", "--keep"])).toEqual({ tree: "x", keep: true });
    expect(() => prodTree.parseArgs(["--tree"])).toThrow("--tree needs a directory");
    expect(() => prodTree.parseArgs(["--nope"])).toThrow("unknown argument: --nope");
  });
});

describe("check-prod-tree: tree inspection", () => {
  it("accepts a clean production tree", () => {
    const tree = deployTree();
    expect([...prodTree.odwPackages(tree).keys()].sort()).toEqual(["@odw/db", "@odw/domain", "@odw/sync"]);
    expect(prodTree.inspectTree(tree)).toEqual([]);
  });

  it("lists leaked dev packages and non-runtime files", () => {
    const tree = deployTree({ dirty: true, leaks: ["tsx@4.21.0", "drizzle-kit@0.31.0", "undici-types@7.0.0"] });
    expect(prodTree.inspectTree(tree)).toEqual([
      "dev-only package in production tree: drizzle-kit@0.31.0",
      "dev-only package in production tree: tsx@4.21.0",
      "dev-only package in production tree: undici-types@7.0.0",
      "@odw/server: non-runtime file src",
      "@odw/server: non-runtime file tsconfig.build.json",
      "@odw/domain: non-runtime file dist/model.test.js",
      "@odw/domain: non-runtime file src",
      "@odw/domain: non-runtime file tsconfig.json",
      "@odw/domain: non-runtime file tsconfig.tsbuildinfo",
    ]);
  });

  it("requires built output and db migrations", () => {
    const tree = deployTree({ noMigrations: true, unbuilt: "sync" });
    rmSync(join(tree, "dist/main.js"));
    expect(prodTree.inspectTree(tree)).toEqual([
      "@odw/server: dist/main.js missing (build first)",
      "@odw/sync: dist/ missing (build first)",
      "@odw/db: migrations/*.sql missing",
      "@odw/db: migrations/meta/_journal.json missing",
    ]);
  });

  it("requires the server raster fonts and allows nothing else under assets/", () => {
    const tree = deployTree();
    rmSync(join(tree, "assets/fonts/IBMPlexMono-Regular.ttf"));
    put("out/assets/fonts/extra.woff2", "");
    put("out/assets/logo.png", "");
    expect(prodTree.inspectTree(tree)).toEqual([
      "@odw/server: assets/fonts/IBMPlexMono-Regular.ttf missing",
      "@odw/server: unexpected asset assets/fonts/extra.woff2",
      "@odw/server: unexpected asset assets/logo.png",
    ]);
    expect(prodTree.isAllowedServerAsset("fonts/IBMPlexSans-Regular.ttf")).toBe(true);
    expect(prodTree.isAllowedServerAsset("fonts/OFL.txt")).toBe(true);
    expect(prodTree.isAllowedServerAsset("fonts/PROVENANCE.md")).toBe(true);
    expect(prodTree.isAllowedServerAsset("fonts/../x.ttf")).toBe(false);
  });

  it("rejects a directory that is not a deploy output", () => {
    put("plain/readme.txt", "");
    expect(prodTree.inspectTree(join(root, "plain"))).toEqual([
      `missing node_modules/.pnpm in ${join(root, "plain")} (not a pnpm deploy output)`,
    ]);
  });

  it("CLI --tree exits 0 on a clean tree, 1 with the offending list, 2 on bad input", () => {
    const clean = deployTree();
    const ok = cli("check-prod-tree.mjs", ["--tree", clean]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("check-prod-tree: ok");

    put("out/node_modules/.pnpm/vite@8.0.0/node_modules/.keep");
    const bad = cli("check-prod-tree.mjs", ["--tree", clean]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("dev-only package in production tree: vite@8.0.0");
    expect(bad.stderr).toContain("check-prod-tree: FAIL, 1 problem(s)");

    expect(cli("check-prod-tree.mjs", ["--tree", join(root, "nope")]).status).toBe(2);
    expect(cli("check-prod-tree.mjs", ["--bogus"]).status).toBe(2);
  });
});
