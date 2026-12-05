import { defineConfig } from 'drizzle-kit';

// Migrations are generated from src/schema.ts into ./migrations and shipped with the package
// ("files": ["dist", "migrations"]). Run: pnpm --filter @odw/db db:generate
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/schema.ts',
  out: './migrations',
  strict: true,
  verbose: true,
});
