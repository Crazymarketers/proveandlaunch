/**
 * Vitest settings for the main suite (`npm test`): tenant isolation, permissions, modules and architecture
 * guards against a real local Postgres, so row-level security is exercised for real.
 */
import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "."),
      // Next.js enforces server-only at build time; tests run on the server anyway.
      "server-only": path.resolve(import.meta.dirname, "tests/helpers/server-only-stub.ts"),
    },
  },
  test: {
    environment: "node",
    exclude: ["**/node_modules/**", "**/.git/**", "engines/**", "e2e/**"],
    globalSetup: ["./tests/helpers/global-setup.ts"],
    setupFiles: ["./tests/helpers/env.ts", "./tests/helpers/model-breakers.ts"],
    fileParallelism: false,
    testTimeout: 20000,
    hookTimeout: 60000,
    // `npm run test:coverage` (CI) fails if coverage drops below these floors (QA review 2026-12-05, M9).
    // Measured then: lines 93.5%, statements 88.3%, functions 91.0%, branches 75.6%; super admin module 82%.
    // Raise the floors as tests are added; never lower them to get a merge through.
    coverage: {
      provider: "v8",
      include: ["products/**/*.ts", "platform/**/*.ts", "shared/**/*.ts"],
      // Command-line database scripts (run by hand, not by the app) and static data.
      exclude: ["shared/db/seed.ts", "shared/db/up.ts", "shared/db/migrate.ts", "shared/db/bootstrap.ts", "shared/countries.ts"],
      reporter: ["text-summary", "json-summary"],
      thresholds: {
        lines: 92, statements: 87, functions: 90, branches: 74,
        "platform/admin/**": { lines: 80 },
        "platform/identity/**": { lines: 95 },
        "shared/security/**": { lines: 95 },
      },
    },
  },
});
