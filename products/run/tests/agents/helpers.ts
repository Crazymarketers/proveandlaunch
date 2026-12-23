import { randomUUID } from "node:crypto";
import { withPlatform } from "@/shared/db/tenant";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../../../../tests/helpers/fixtures";
import type { Actor } from "@/platform/identity/permissions";
import type { Products } from "@/platform/identity/entitlements";

/** Shared set-up for the agents tests: a business with Run switched on, its owner and the request meta commands take. */

export const meta = { ip: "203.0.113.40", userAgent: "vitest" };
export const RUN_ONLY: Products = { prove: false, launch: false, run: true };

/** Runs SQL as the system user that does scheduled work (past nothing: RLS still applies to its business rows). */
export const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
  withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

/** A business with the given products, a Dental Run intake and an owner actor carrying the switches. */
export async function runBusiness(products: Products = RUN_ONLY, industry = "Dental", result = "Fill empty chairs (fewer no-shows and late cancellations)") {
  const tenantId = await makeTenant("Smile " + randomUUID().slice(0, 6));
  await db("update identity.tenants set products = $2::jsonb, run_intake = $3::jsonb where id = $1", [tenantId, JSON.stringify(products), JSON.stringify({ industry, result })]);
  const owner: Actor = { userId: await makeUser(tenantId, "owner"), tenantId, role: "owner", products };
  return { tenantId, owner };
}

/** Another person in the same business with a given role. */
export async function member(tenantId: string, role: "sales" | "marketing_lead" | "marketing_member", products: Products): Promise<Actor> {
  return { userId: await makeUser(tenantId, role), tenantId, role, products };
}
