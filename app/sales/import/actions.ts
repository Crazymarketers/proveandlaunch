/**
 * Import page server action: paste people and they become leads owned by the importer (sales.workspace, checked here and
 * again in the sales module). Leads from an ad (owner only) are tied to that ad's experiment, looked up from the
 * business's own launches so a made-up experiment can't be attached.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as Sales from "@/products/launch/sales";
import * as Ads from "@/products/launch/ads";
import { can } from "@/platform/identity/permissions";
import { partRefusal } from "@/platform/identity/parts";
import { requireActor, requestMeta } from "@/shared/security/request-context";

/** What the import form gets back. */
export type ImportOut = { ok: true; message: string; created: number; skipped: Sales.ImportSummary["skipped"] } | { ok: false; error: string; field?: string };

/** Imports pasted rows. `launchId` set means the rows are leads from that ad (owner only). */
export async function importLeads(input: { text: string; launchId?: string | null }): Promise<ImportOut> {
  const actor = await requireActor("business.read_own", { signIn: "/sales-sign-in" });
  if (!can(actor, "sales.workspace", { tenantId: actor.tenantId })) return { ok: false, error: "Only salespeople and the owner can import leads." };
  const no = partRefusal(actor, "launch.sales.lists");
  if (no) return { ok: false, error: no };
  const launchId = typeof input?.launchId === "string" && input.launchId ? input.launchId : null;
  let experimentId: string | null = null;
  if (launchId) {
    if (actor.role !== "owner") return { ok: false, error: "Only the owner can tie imported leads to an ad.", field: "launchId" };
    const ls = await Ads.launches(actor);
    const l = ls.ok ? ls.data.find((x) => x.id === launchId) : undefined;
    if (!l) return { ok: false, error: "That ad isn’t one of your launched ads.", field: "launchId" };
    experimentId = l.experimentId;
  }
  const r = await Sales.importLeads(actor, await requestMeta(), { text: String(input?.text ?? ""), source: experimentId ? "ads" : "import", experimentId });
  if (!r.ok) return r;
  revalidatePath("/sales/pipeline");
  revalidatePath("/sales/floor");
  return { ok: true, message: r.message, created: r.data.created, skipped: r.data.skipped };
}
