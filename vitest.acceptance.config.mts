import { defineConfig } from "vitest/config";
import path from "node:path";

/**
 * Real-engine acceptance runs (tests/acceptance): the app's own adapters against engine services running with a real
 * model. No database. Spends model tokens (free with a local Ollama model). Run with:
 *   ENGINE_ACCEPTANCE=1 ENGINE_SERVICE_TOKEN=... npx vitest run -c vitest.acceptance.config.mts
 */
export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "."),
      "server-only": path.resolve(import.meta.dirname, "tests/helpers/server-only-stub.ts"),
    },
  },
  test: { environment: "node", include: ["tests/acceptance/**/*.test.ts"], fileParallelism: false, testTimeout: 3 * 3600_000, hookTimeout: 60_000 },
});
