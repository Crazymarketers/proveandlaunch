/**
 * Server action behind the public opt-out page (`/opt-out`). No session exists, so no permission is checked; the
 * privacy module rate limits per network address inside the database and records the opt-out for every business.
 */
"use server";
import { publicOptOut } from "@/platform/privacy";
import { requestMeta } from "@/shared/security/request-context";

/** The public opt-out page. No sign-in; rate limited per network address inside the database. */
export async function submitOptOut(email: string, deleteToo: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    return await publicOptOut({ email: String(email ?? "").slice(0, 400), deleteToo: deleteToo === true }, await requestMeta());
  } catch {
    return { ok: false, error: "That didn’t go through. Try again in a minute." };
  }
}
