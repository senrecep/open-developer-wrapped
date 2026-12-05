import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const target = "http://localhost:3000";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": { target, changeOrigin: false },
      "/healthz": { target, changeOrigin: false },
    },
  },
  build: { outDir: "dist", sourcemap: false },
});
