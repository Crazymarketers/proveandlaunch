/**
 * Server actions for the signed-in person's own account, shared by every role's settings screen (console, business
 * Settings, Marketing → My account, Sales → My profile). The actor always comes from the session cookie, never from the
 * request body, and the permission is checked here on the server with assertCan before the module runs.
 */
"use server";
import { revalidatePath } from "next/cache";
import { getSession } from "@/platform/identity/sessions";
import { assertCan, type Actor } from "@/platform/identity/permissions";
import * as TwoStep from "@/platform/identity/two-step";
import { requestMeta, sessionToken } from "@/shared/security/request-context";

type Out = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string; field?: string };

/**
 * Turns off two-step sign-in for the caller's own account. Needs the current password and a current authenticator or
 * recovery code; signs out the caller's other devices.
 */
export async function turnOffMyTwoStep(i: { password: string; code: string }): Promise<Out> {
  const token = await sessionToken();
  const s = await getSession(token);
  if (!s) return { ok: false, error: "Your session ended. Sign in again, then try once more." };
  const actor: Actor = { userId: s.userId, tenantId: s.tenantId, role: s.role };
  // Every signed-in role may manage their own sign-in; the module only ever touches the actor's own row.
  assertCan(actor, actor.role === "super_admin" ? "platform.console" : "business.read_own", { tenantId: actor.tenantId });
  const r = await TwoStep.turnOffMyTwoStep(actor, await requestMeta(), { password: i?.password, code: i?.code }, token);
  if (!r.ok) return r;
  revalidatePath("/", "layout");
  return {
    ok: true,
    message: r.required ? "Two-step sign-in is off. You’ll set it up again next time you sign in." : "Two-step sign-in is off. Your other devices were signed out.",
    data: { required: r.required },
  };
}
