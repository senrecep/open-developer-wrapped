import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { conditions: ["@odw/source"] },
  ssr: { resolve: { conditions: ["@odw/source"], externalConditions: ["@odw/source"] } },
  test: {
    include: ["packages/*/src/**/*.test.ts", "apps/server/src/**/*.test.ts", "scripts/**/*.test.ts", "apps/web/src/**/*.test.ts"],
    environment: "node",
    pool: "forks",
  },
});
