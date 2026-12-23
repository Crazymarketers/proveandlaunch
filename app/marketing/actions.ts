/**
 * Server actions for the marketing workspace (campaign drafts, approvals, budget). Each checks the workspace
 * permission here and the marketing module checks the action's own permission and audits in the same transaction.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as M from "@/products/launch/marketing";
import "@/products/prove/research"; // sends an approved buyer profile to sales
import "@/products/launch/ads"; // reads ad drafts for review
import { can, ForbiddenError } from "@/platform/identity/permissions";
import { partRefusal, type PartKey } from "@/platform/identity/parts";
import { requireActor, requestMeta } from "@/shared/security/request-context";

/**
 * Server actions for the marketing workspace. Each checks the workspace permission for the actor's own business; the
 * marketing module checks the action's own permission again (submit, approve, budget) and audits in the same transaction.
 */
type Out = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string; field?: string };
const flat = (r: M.Result<unknown>): Out => (r.ok ? { ok: true, message: r.message, data: (r.data && typeof r.data === "object" ? r.data : {}) as Record<string, unknown> } : r);

async function act(fn: (a: Awaited<ReturnType<typeof requireActor>>, m: M.Meta) => Promise<M.Result<unknown>>, part?: PartKey): Promise<Out> {
  const a = await requireActor("business.read_own", { signIn: "/sign-in" });
  if (!can(a, "marketing.workspace", { tenantId: a.tenantId })) return { ok: false, error: "Only the Marketing department and the owner can do this." };
  const no = part && partRefusal(a, part);
  if (no) return { ok: false, error: no };
  try {
    const r = flat(await fn(a, await requestMeta()));
    revalidatePath("/marketing", "layout");
    return r;
  } catch (e) {
    if (e instanceof ForbiddenError) return { ok: false, error: "Your role can’t do this." };
    throw e;
  }
}

/** Sends a campaign draft for approval (marketing.submit). */
export async function submitCampaignDraft(i: { title: string; audience: string; message: string }) {
  return act((a, m) => M.submit(a, m, { kind: "campaign_draft", title: i.title, payload: { audience: String(i.audience ?? "").slice(0, 2000), message: String(i.message ?? "").slice(0, 8000) } }), "launch.marketing.campaigns");
}
/** A lead's decision on an approval (marketing.approve). Nobody decides their own work; the module refuses it. */
export async function decide(i: M.DecideInput) { return act((a, m) => M.decide(a, m, i)); }
/** Withdraws your own pending approval. */
export async function withdraw(i: { approvalId: string }) { return act((a, m) => M.withdraw(a, m, i)); }
/** Sets this month's research budget (owner only, checked in the module). */
export async function setBudget(i: { monthlyCredits: number | null }) { return act((a, m) => M.setBudget(a, m, i)); }
/** Marks your marketing notifications as read. */
export async function markNotificationsRead() { return act((a) => M.markNotificationsRead(a)); }
