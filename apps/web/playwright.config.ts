import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defineConfig } from "@playwright/test";

const PORT = 3100;
const repoRoot = resolve(import.meta.dirname, "../..");

// The main process creates the temp dir once; workers inherit it through the environment.
const e2eDir = process.env["ODW_E2E_DIR"] ?? mkdtempSync(join(tmpdir(), "odw-e2e-"));
process.env["ODW_E2E_DIR"] = e2eDir;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: { baseURL: `http://localhost:${PORT}` },
  webServer: {
    command: `apps/web/node_modules/.bin/vite build apps/web --config apps/web/vite.config.ts && apps/server/node_modules/.bin/tsx --conditions=@odw/source apps/server/src/main.ts`,
    cwd: repoRoot,
    url: `http://localhost:${PORT}/healthz`,
    reuseExistingServer: false,
    timeout: 180_000,
    env: {
      PORT: String(PORT),
      ODW_PUBLIC_URL: `http://localhost:${PORT}`,
      ODW_DATA_DIR: join(e2eDir, "data"),
      APP_ENCRYPTION_KEY_FILE: join(e2eDir, "secrets", "odw.key"),
      ODW_WEB_DIST: join(repoRoot, "apps/web/dist"),
      ODW_LOG_LEVEL: "warn",
      ODW_E2E_GATE: "1",
      BETTER_AUTH_TELEMETRY: "0",
    },
  },
});
