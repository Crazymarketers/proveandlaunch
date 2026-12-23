/** Creates the first super admin with the one-time setup token. Works once; after that the setup page is closed. */
"use server";
import { createFirstAdmin, type FirstAdminResult } from "@/platform/identity/first-admin";
import { requestMeta } from "@/shared/security/request-context";

/** Creates the first super admin. The token is checked on the server; once a super admin exists this refuses. */
export async function submitSetup(token: string, name: string, email: string, password: string): Promise<FirstAdminResult> {
  const r = await createFirstAdmin({ token, name, email, password }, await requestMeta());
  // Never send the new user's id back to the browser; it only needs to know it worked.
  return r.ok ? { ok: true, userId: "" } : r;
}
