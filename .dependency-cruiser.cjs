/**
 * Dependency rules R1-R12 from docs/RESEARCH_AND_ARCHITECTURE_REPORT.md §15.
 * R10 (no global fetch outside HttpClient) and R12 (provider literals) are also
 * enforced by scripts/check-provider-literals.mjs and the lint step, because
 * dependency-cruiser only sees imports.
 */
const PKG = (name) => `^packages/${name}/`;
const NODE_BUILTIN = "^(node:)?(assert|async_hooks|buffer|crypto|events|path|url|util|stream|string_decoder|timers)$";

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "R1-analytics-only-domain",
      comment: "packages/analytics may import only packages/domain",
      severity: "error",
      from: { path: PKG("analytics") },
      to: { path: "^(packages|apps)/", pathNot: [PKG("analytics"), PKG("domain")] },
    },
    {
      name: "R1-analytics-no-npm",
      comment: "packages/analytics: no third-party runtime deps (allow-list is empty for now)",
      severity: "error",
      from: { path: PKG("analytics"), pathNot: "\\.test\\.ts$" },
      to: { dependencyTypes: ["npm", "npm-dev", "npm-optional", "npm-peer", "npm-no-pkg", "npm-unknown"] },
    },
    {
      name: "R2-domain-pure",
      comment: "packages/domain imports no workspace package and no npm runtime dependency",
      severity: "error",
      from: { path: PKG("domain"), pathNot: "\\.test\\.ts$" },
      to: {
        pathNot: [PKG("domain")],
        dependencyTypesNot: ["core"],
      },
    },
    {
      name: "R3-provider-isolation",
      comment: "a provider package may import only provider-sdk and domain, never another provider",
      severity: "error",
      from: { path: "^packages/(provider-(?!sdk)[^/]+)/" },
      to: { path: "^(packages|apps)/", pathNot: ["^packages/$1/", PKG("provider-sdk"), PKG("domain")] },
    },
    {
      name: "R4-provider-no-persistence",
      comment: "providers must not import db, sync, analytics, reports or apps",
      severity: "error",
      from: { path: "^packages/provider-" },
      to: { path: ["^packages/(db|sync|analytics|reports)/", "^apps/"] },
    },
    {
      name: "R5-web-no-server-code",
      comment: "apps/web must not import db, sync, provider-* or apps/server",
      severity: "error",
      from: { path: "^apps/web/" },
      to: { path: ["^packages/(db|sync|provider-[^/]+)/", "^apps/server/"] },
    },
    {
      name: "R5-web-presentation-only",
      comment: "apps/web takes view-model and domain types only: of the workspace packages, just reports and domain (§6)",
      severity: "error",
      from: { path: "^apps/web/" },
      to: { path: "^packages/", pathNot: [PKG("reports"), PKG("domain")] },
    },
    {
      name: "R5-web-reports-runtime-share-only",
      comment:
        "apps/web may import values only from @odw/reports/share; every other import of packages/reports stays type-only, so analytics never reaches the bundle (P6-A12)",
      severity: "error",
      from: { path: "^apps/web/" },
      to: { path: PKG("reports"), pathNot: "^packages/reports/src/share/", dependencyTypesNot: ["type-only"] },
    },
    {
      name: "R6-reports-pure",
      comment: "packages/reports imports analytics and domain only",
      severity: "error",
      from: { path: PKG("reports") },
      to: { path: "^(packages|apps)/", pathNot: [PKG("reports"), PKG("analytics"), PKG("domain")] },
    },
    {
      name: "R7-sync-no-metrics",
      comment: "packages/sync must not import analytics or reports",
      severity: "error",
      from: { path: PKG("sync") },
      to: { path: "^packages/(analytics|reports)/" },
    },
    {
      name: "R8-apps-are-leaves",
      comment: "no package imports from apps/*",
      severity: "error",
      from: { path: "^packages/" },
      to: { path: "^apps/" },
    },
    {
      name: "R9-no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "R10-no-undici",
      comment: "only provider-sdk's HttpClient may import undici",
      severity: "error",
      from: { pathNot: "^packages/provider-sdk/src/http/" },
      to: { path: "(^|/)node_modules/undici/" },
    },
    {
      name: "R11-secrets-only-from-connections",
      comment: "only apps/server/src/connections (and the CLI/bootstrap in main.ts) may import apps/server/src/secrets",
      severity: "error",
      from: {
        pathNot: [
          "^apps/server/src/secrets/",
          "^apps/server/src/connections/",
          "^apps/server/src/cli/",
          "^apps/server/src/main\\.ts$",
          "^apps/server/src/bootstrap\\.ts$",
        ],
      },
      to: { path: "^apps/server/src/secrets/" },
    },
    {
      name: "R11-connections-no-metrics",
      comment: "connections never imports analytics or reports",
      severity: "error",
      from: { path: "^apps/server/src/connections/" },
      to: { path: "^packages/(analytics|reports)/" },
    },
    {
      name: "no-unresolvable",
      comment: "every import must resolve (catches imports of undeclared workspace packages)",
      severity: "error",
      from: {},
      to: { couldNotResolve: true },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "(^|/)(dist|node_modules)/" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.base.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["@odw/source", "import", "types", "default"],
      extensions: [".ts", ".tsx", ".js", ".mjs"],
    },
    combinedDependencies: true,
  },
};
