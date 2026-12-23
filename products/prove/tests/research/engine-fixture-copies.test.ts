import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The Ad test engine's Python tests run inside its image, which holds only that service, so they read copies of the
 * app's fixtures. The app's own tests (ad-test-estimate, ad-test-media) regenerate the originals; this keeps the
 * copies identical, so the engine is always checked against what the app really sends.
 */
const ROOT = join(import.meta.dirname, "../../../..");
const COPIES = "engines/tinytroupe/service/scenarios/ad_test/tests/fixtures";

describe("engine fixture copies", () => {
  for (const f of ["critique-weights.json", "ad-test-media-inputs.json"])
    it(`${f} matches the app's fixture`, () => {
      expect(readFileSync(join(ROOT, COPIES, f), "utf8")).toBe(readFileSync(join(ROOT, "products/prove/tests/research/fixtures", f), "utf8"));
    });
});
