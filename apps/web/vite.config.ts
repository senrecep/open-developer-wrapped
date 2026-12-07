import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defaultClientConditions, defineConfig } from "vite";

const target = "http://localhost:3000";

// The e2e CSP gate page (e2e/csp-gate) is a second entry built only for the Playwright run (ODW_E2E_GATE=1), so the
// shipped bundle never contains it.
const e2eGate = process.env["ODW_E2E_GATE"] === "1";

export default defineConfig({
  plugins: [react()],
  // Workspace packages resolve to their TypeScript source (the "@odw/source" export condition), so the bundle never
  // depends on a stale dist build. The browser only loads @odw/reports/share at run time (R5).
  resolve: { conditions: ["@odw/source", ...defaultClientConditions] },
  server: {
    proxy: {
      "/api": { target, changeOrigin: false },
      "/healthz": { target, changeOrigin: false },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    // Fonts and images always ship as files: a data: URI font would be refused by font-src 'self'.
    assetsInlineLimit: 0,
    ...(e2eGate
      ? {
          rolldownOptions: {
            input: {
              main: resolve(import.meta.dirname, "index.html"),
              cspGate: resolve(import.meta.dirname, "e2e/csp-gate/index.html"),
            },
          },
        }
      : {}),
  },
});
