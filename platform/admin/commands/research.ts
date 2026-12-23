/**
 * Console command that changes the platform's research settings (prepare fee, plan caps).
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { z } from "zod";
import { type Actor } from "@/platform/identity";
import { ResearchSettingsSchema, writeResearchSettings } from "../research-settings";
import { type Meta, ok, run } from "./common";

// ---------- Research settings (prepare fee, plan caps) ----------

/** Changes the platform's research settings. Every change is audited with the before and after values. */
export function setResearchSettings(actor: Actor, meta: Meta, input: Partial<z.input<typeof ResearchSettingsSchema>>) {
  return run(actor, "plans.manage", async (q) => {
    await writeResearchSettings(q, actor, meta, input);
    return ok("Research settings saved");
  });
}
