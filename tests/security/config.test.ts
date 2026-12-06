import { describe, it, expect, afterEach, vi } from "vitest";
import { appUrl } from "@/shared/config";

/** QA review M3: links in emails must never point at localhost in production. */
describe("appUrl", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("uses APP_URL without a trailing slash", () => {
    vi.stubEnv("APP_URL", "https://app.example.com/");
    expect(appUrl()).toBe("https://app.example.com");
  });

  it("refuses to fall back to localhost in production", () => {
    vi.stubEnv("APP_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    expect(() => appUrl()).toThrow(/APP_URL is not set/);
  });

  it("falls back to localhost in development and tests", () => {
    vi.stubEnv("APP_URL", "");
    vi.stubEnv("NODE_ENV", "development");
    expect(appUrl()).toBe("http://localhost:3000");
  });
});
