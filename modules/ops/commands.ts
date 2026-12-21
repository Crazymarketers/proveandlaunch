/**
 * Console commands on the problem list (Console → Problems): the super admin stops the automatic fixer on one
 * problem ("ignored", with a reason) or hands it back ("open"). Kept apart from the read side so the only write path
 * is checked on the server and audited in the same transaction.
 */
import "server-only";
import { z } from "zod";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import type { RequestMeta } from "@/shared/security/guard";

/** A command's answer, as every console command returns it. */
export type Result = { ok: true; message: string } | { ok: false; error: string };

const Input = z.object({ id: z.string().uuid("That problem no longer exists."), to: z.enum(["ignored", "open"]), reason: z.string().trim().max(500).optional() });

/**
 * The super admin stops automatic fixing for one problem ("ignored", with a reason) or hands it back to the fixer
 * ("open"). Server-side permission check, audited in the same transaction.
 */
export async function setProblemStatus(actor: Actor, meta: RequestMeta, input: z.input<typeof Input>): Promise<Result> {
  assertCan(actor, "platform.security");
  const p = Input.safeParse(input);
  if (!p.success) return { ok: false, error: p.error.issues[0]?.message ?? "Check the details and try again." };
  if (p.data.to === "ignored" && !p.data.reason) return { ok: false, error: "Add a short reason. It’s saved in the audit log." };
  return withPlatform({ userId: actor.userId }, async (q) => {
    const old = (await q.query<{ status: string }>("select status from ops.problems where id = $1 for update", [p.data.id])).rows[0];
    if (!old) return { ok: false, error: "That problem no longer exists." };
    if (old.status === p.data.to) return { ok: true, message: "Nothing to change" };
    await q.query("update ops.problems set status = $2, status_changed_at = now() where id = $1", [p.data.id, p.data.to]);
    await audit(q, { action: p.data.to === "ignored" ? "ops.problem_ignored" : "ops.problem_reopened", targetType: "problem", targetId: p.data.id,
      reason: p.data.reason ?? null, ip: meta.ip, userAgent: meta.userAgent, metadata: { before: old.status, after: p.data.to } });
    return { ok: true, message: p.data.to === "ignored" ? "Claude won’t try to fix this one" : "Handed back to the automatic fixer" };
  });
}
