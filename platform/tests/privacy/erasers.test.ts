/**
 * Privacy deletes a person through erasers each module registers (platform/privacy/erasers.ts), so privacy imports none
 * of the modules it deletes from (finding F-100). These tests make sure no module can be left out: the console loads
 * every required eraser, and a deletion with one missing throws before anything is deleted.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { missingErasers, registerEraser, REQUIRED_ERASERS } from "@/platform/privacy";
import { dropEraser, eraseEverywhere } from "@/platform/privacy/erasers";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";

describe("privacy erasers", () => {
  it("the console loads every required module's eraser", () => {
    const wiring = readFileSync(join(__dirname, "../../../app/console/privacy/erasers.ts"), "utf8");
    for (const name of REQUIRED_ERASERS) expect(wiring).toMatch(new RegExp(`import "@/(products/[a-z]+|platform)/${name}/erase";`));
    for (const f of ["actions.ts", "page.tsx"]) expect(readFileSync(join(__dirname, "../../../app/console/privacy", f), "utf8")).toContain('import "./erasers";');
  });

  it("every required eraser registers when its module's erase file loads", async () => {
    await import("../../../app/console/privacy/erasers");
    expect(missingErasers()).toEqual([]);
  });

  it("refuses to delete anything while one module's eraser is missing", async () => {
    await import("../../../app/console/privacy/erasers");
    let ran = false;
    const restoreSales = registerEraser("sales", { erase: async () => { ran = true; return []; } });
    const restoreAgents = dropEraser("agents");
    try {
      expect(missingErasers()).toEqual(["agents"]);
      await expect(withPlatform(PLATFORM_ACTOR, (q) => eraseEverywhere(q, ["x"]))).rejects.toThrow(/no eraser for agents/);
      expect(ran).toBe(false);
    } finally { restoreAgents(); restoreSales(); }
    expect(missingErasers()).toEqual([]);
  });
});
