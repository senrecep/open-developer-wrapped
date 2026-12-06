import react from "@vitejs/plugin-react";
import { defaultClientConditions, defineConfig } from "vite";

const target = "http://localhost:3000";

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
  build: { outDir: "dist", sourcemap: false },
});
