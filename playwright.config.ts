/**
 * Playwright settings for the end-to-end role journeys in e2e/ (`npm run test:e2e`), at desktop and phone width (375 px).
 */
import { defineConfig, devices } from "@playwright/test";

// E2E runs against the local dev server by default, or against staging with E2E_BASE_URL.
const baseURL = process.env.E2E_BASE_URL ?? "http://localhost:3100";

/** End-to-end test settings: the role journeys in e2e/ against a running app. */
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"]],
  use: { baseURL, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
    { name: "phone", use: { ...devices["Desktop Chrome"], viewport: { width: 375, height: 812 } } },
  ],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : { command: "npx next dev -p 3100", url: baseURL, reuseExistingServer: true, timeout: 180_000 },
});
