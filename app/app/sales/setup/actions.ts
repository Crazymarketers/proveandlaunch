/**
 * Server actions for the owner's sales setup. Each checks the permission for the actor's own business;
 * the sales module checks again and audits in the same transaction.
 */
"use server";
import { revalidatePath } from "next/cache";
import * as S from "@/products/launch/sales";
import * as P from "@/platform/privacy";
import { can, type Permission } from "@/platform/identity/permissions";
import { requireActor, requireProduct, requestMeta } from "@/shared/security/request-context";
import { sectionOf, type FieldDef } from "./sections";

type R = { ok: true; message: string } | { ok: false; error: string; field?: string };
async function owner(perm: Permission, fn: (a: Awaited<ReturnType<typeof requireActor>>, m: S.Meta) => Promise<S.Result<unknown>>): Promise<R> {
  const actor = await requireActor("business.read_own", { signIn: "/sign-in" });
  // Sales setup belongs to Launch: a business without it gets 403 before anything changes.
  requireProduct(actor, "launch");
  if (!can(actor, perm, { tenantId: actor.tenantId })) return { ok: false, error: "Only the owner can do this." };
  const r = await fn(actor, await requestMeta());
  revalidatePath("/app/sales", "layout");
  return r.ok ? { ok: true, message: r.message } : r;
}

/** Checks each value against the field as drawn: known keys only, right type, allowed options, sane lengths. */
function clean(f: FieldDef, v: unknown): { ok: true; v: unknown } | { ok: false; error: string } {
  switch (f.type) {
    case "number": { const n = Number(v); return Number.isInteger(n) && n >= f.min && n <= f.max ? { ok: true, v: n } : { ok: false, error: `Enter a whole number from ${f.min} to ${f.max.toLocaleString("en-US")}.` }; }
    case "text": case "textarea": { const s = String(v ?? "").trim(); return s.length <= f.max ? { ok: true, v: s } : { ok: false, error: `Keep it under ${f.max} characters.` }; }
    case "select": return f.options.some(([k]) => k === v) ? { ok: true, v } : { ok: false, error: "Pick one of the options." };
    case "toggle": return typeof v === "boolean" ? { ok: true, v } : { ok: false, error: "Turn it on or off." };
    case "lines": {
      const a = (Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean);
      if (a.length > f.max) return { ok: false, error: `Up to ${f.max} lines.` };
      if (a.some((x) => x.length > 300)) return { ok: false, error: "Keep each line under 300 characters." };
      if (f.k === "holidays" && a.some((x) => !/^\d{4}-\d{2}-\d{2}$/.test(x) || Number.isNaN(Date.parse(x)))) return { ok: false, error: "Write each date like 2026-12-25." };
      return { ok: true, v: [...new Set(a)] };
    }
    case "checks": { const a = Array.isArray(v) ? v : []; return a.every((x) => f.options.some(([k]) => k === x)) ? { ok: true, v: [...new Set(a)] } : { ok: false, error: "Pick from the options." }; }
  }
}

/**
 * Saves one sales setup section (business.settings; continuity needs team.manage). Values are checked on the server.
 */
export async function saveSection(input: { section: string; data: Record<string, unknown> }) {
  const def = sectionOf(String(input?.section));
  if (!def || !def.fields.length) return { ok: false as const, error: "Unknown section." };
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input.data ?? {})) {
    const f = def.fields.find((x) => x.k === k);
    if (!f) return { ok: false as const, error: "Unknown setting." };
    const c = clean(f, v);
    if (!c.ok) return { ok: false as const, error: c.error, field: k };
    data[k] = c.v;
  }
  if (def.key === "listening" && typeof data.opens === "string" && typeof data.closes === "string" && data.opens >= data.closes)
    return { ok: false as const, error: "Closing time must be after opening time.", field: "closes" };
  return owner("business.settings", (a, m) => S.saveSetup(a, m, { section: def.key as S.Section, data }));
}

/** Adds an email or domain to the do-not-contact list (business.settings). */
export async function addSuppression(i: { value: string; reason: string; optedOut: boolean }) { return owner("business.settings", (a, m) => S.addSuppression(a, m, i)); }
/** Removes an entry from the do-not-contact list (business.settings). */
export async function removeSuppression(i: { id: string }) { return owner("business.settings", (a, m) => S.removeSuppression(a, m, i)); }
/** Moves one rep's open leads to another (team.manage). */
export async function transferBook(i: { from: string; to: string; reason: string; lastDay?: string }) { return owner("team.manage", (a, m) => S.transferBook(a, m, i)); }
/** Undoes a lead transfer within 30 days (team.manage). */
export async function undoTransfer(i: { id: string }) { return owner("team.manage", (a, m) => S.undoTransfer(a, m, i)); }

// Deletion requests a business passes on. The privacy module checks business.settings again and audits.
/** Asks the platform to delete a person's data everywhere (business.settings). */
export async function requestDeletion(i: { email: string; phone: string; note: string }) { return owner("business.settings", (a, m) => P.requestDeletion(a, m, i)); }
/** Sets a company's buying signal aside as not relevant, or brings it back (business.settings). Audited by the sales module. */
export async function setSignalRelevant(i: { companyId: string; relevant: boolean }) {
  return owner("business.settings", (a, m) => S.setSignalRelevant(a, m, { companyId: String(i?.companyId ?? "").slice(0, 64), relevant: i?.relevant === true }));
}

/** Owner: checks the company email account (Google Workspace delegation or Microsoft 365 approval) still works. */
export async function checkCompanyMail() { return owner("integrations.connect", (a) => S.checkCompanyMail(a)); }
/** Owner: disconnects the company email account. People who connected their own mailbox keep it. */
export async function disconnectCompanyMail() { return owner("integrations.connect", (a) => S.disconnectCompanyMail(a)); }
