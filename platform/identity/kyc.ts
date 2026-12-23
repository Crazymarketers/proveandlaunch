/**
 * ID checks (KYC levels), BetaSMS spec phase 3b, migration 0098.
 *
 * The super admin names levels (0 = not checked yet), the papers each needs, the most credits a business at that
 * level may buy in 30 days, and whether it may be a reseller. A business owner asks for a level and adds its papers,
 * one file at a time (server actions take up to 2 MB, next.config.ts). Files are checked by their first bytes (PDF,
 * JPEG or PNG only, whatever the name says) and encrypted with the business's own key before they are stored. Platform
 * staff review and approve or refuse with a note; the level in force changes only then. Papers of a refused or
 * withdrawn request are deleted 30 days after the decision (identity.purge_kyc_documents, from the jobs route).
 *
 * The limits are applied where they bite: the top-up page (products/messaging/messaging/wallet.ts asks kycLimit) and making a
 * reseller (platform/admin/commands.ts asks kycMayResell). A partner ID check can come later behind
 * platform/integrations, feeding the same review.
 */
import "server-only";
import { z } from "zod";
import { SYSTEM_USER_ID, withPlatform, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { decryptKycPaper, encryptKycPaper, recordingsKeyReady } from "@/shared/security/crypto";
import { assertCan, mayCheck, type Actor } from "./permissions";
import { confirmMyCode } from "./code-check";
import type { Meta, Result } from "./controls";

const fail = (error: string, field?: string): Result<never> => ({ ok: false, error, ...(field ? { field } : {}) });
const done = <T>(message: string, data: T): Result<T> => ({ ok: true, message, data });
const m4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });

/** The papers a level can ask for, in the order screens list them. Same list as the checks in migration 0098. */
export const KYC_PAPERS = ["id_card", "company_registration", "utility_bill", "director_id", "tax_certificate"] as const;
/** One kind of paper. */
export type KycPaper = (typeof KYC_PAPERS)[number];
/** Plain names for each paper. */
export const KYC_PAPER_LABELS: Record<KycPaper, string> = {
  id_card: "Owner’s ID (passport, national ID or driver’s licence)",
  company_registration: "Company registration certificate",
  utility_bill: "Proof of address (a recent utility bill)",
  director_id: "A director’s ID",
  tax_certificate: "Tax certificate",
};
/** Largest paper we take: under the 2 MB server-action limit with room for the form. */
export const KYC_MAX_BYTES = 1_800_000;
/** Most papers on one request. */
export const KYC_MAX_PAPERS = 10;

/** One level. */
export type KycLevel = { level: number; name: string; needs: KycPaper[]; topupCredits30d: number | null; mayResell: boolean };
/** One request and its papers (no file contents). */
export type KycRequest = {
  id: string; tenantId: string; level: number; status: "pending" | "approved" | "refused" | "withdrawn"; note: string | null; decisionNote: string | null;
  createdAt: Date; decidedAt: Date | null; papers: { id: string; kind: KycPaper; fileName: string; bytes: number }[];
};

async function levels(q: Queryable): Promise<KycLevel[]> {
  return (await q.query("select level, name, needs, topup_credits_30d, may_resell from identity.kyc_levels order by level")).rows
    .map((r) => ({ level: r.level, name: r.name, needs: r.needs, topupCredits30d: r.topup_credits_30d, mayResell: r.may_resell }));
}

async function requests(q: Queryable, where: string, args: unknown[], limit: number): Promise<KycRequest[]> {
  const rows = (await q.query(`select id::text, tenant_id::text, level, status, note, decision_note, created_at, decided_at from identity.kyc_requests
    where ${where} order by created_at desc limit ${limit}`, args)).rows;
  if (!rows.length) return [];
  const papers = (await q.query("select id::text, request_id::text, kind, file_name, bytes from identity.kyc_documents where request_id = any($1::uuid[]) order by created_at",
    [rows.map((r) => r.id)])).rows;
  return rows.map((r) => ({ id: r.id, tenantId: r.tenant_id, level: r.level, status: r.status, note: r.note, decisionNote: r.decision_note, createdAt: r.created_at,
    decidedAt: r.decided_at, papers: papers.filter((p) => p.request_id === r.id).map((p) => ({ id: p.id, kind: p.kind, fileName: p.file_name, bytes: p.bytes })) }));
}

/** The level a business is at (0 when it was never checked). Takes the caller's transaction. */
export async function kycLevelOf(q: Queryable, tenantId: string): Promise<KycLevel> {
  const r = (await q.query(`select l.level, l.name, l.needs, l.topup_credits_30d, l.may_resell from identity.kyc_levels l
    where l.level = coalesce((select s.level from identity.kyc_status s where s.tenant_id = $1), 0)`, [tenantId])).rows[0];
  // Level 0 always exists (seeded by 0098 and never deletable while it is the fallback); a missing row means no limit.
  return r ? { level: r.level, name: r.name, needs: r.needs, topupCredits30d: r.topup_credits_30d, mayResell: r.may_resell }
    : { level: 0, name: "Not checked yet", needs: [], topupCredits30d: null, mayResell: true };
}
/** The most credits the business may buy in 30 days at its level, or null for no limit. */
export async function kycLimit(q: Queryable, tenantId: string): Promise<number | null> {
  return (await kycLevelOf(q, tenantId)).topupCredits30d;
}
/** Whether the business's level allows it to be a reseller. */
export async function kycMayResell(q: Queryable, tenantId: string): Promise<boolean> {
  return (await kycLevelOf(q, tenantId)).mayResell;
}

// ---------- The business's side (owner) ----------

/** The owner's ID checks page. */
export type MyKyc = { current: KycLevel; levels: KycLevel[]; requests: KycRequest[]; storageReady: boolean };

async function asOwner<T>(actor: Actor, fn: (q: Queryable, tenantId: string) => Promise<T>): Promise<T> {
  assertCan(actor, "business.settings", { tenantId: actor.tenantId });
  return withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, (q) => fn(q, actor.tenantId!));
}

/** Reads the business's level, the levels on offer and its requests (owner). */
export function myKyc(actor: Actor): Promise<MyKyc> {
  return asOwner(actor, async (q, tenantId) => ({ current: await kycLevelOf(q, tenantId), levels: await levels(q),
    requests: await requests(q, "tenant_id = $1", [tenantId], 20), storageReady: recordingsKeyReady() }));
}

/** Asks for a level (owner). Papers are added next; staff see the request at once with what's still missing. */
export function askKycLevel(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  return asOwner(actor, async (q, tenantId) => {
    const p = z.object({ level: z.number().int().min(1).max(5), note: z.string().trim().max(1000, "Keep the note under 1,000 characters.").optional() }).strict().safeParse(input);
    if (!p.success) return fail(p.error.issues[0]?.message ?? "Choose a level.", "level");
    const lv = (await levels(q)).find((l) => l.level === p.data.level);
    if (!lv) return fail("That level isn’t offered. Choose another.", "level");
    if ((await kycLevelOf(q, tenantId)).level >= p.data.level) return fail("Your business is already at that level or above.", "level");
    if ((await q.query("select 1 from identity.kyc_requests where status = 'pending'")).rowCount) return fail("You already have a request waiting. Add papers to it, or withdraw it first.");
    const id = (await q.query<{ id: string }>("insert into identity.kyc_requests(tenant_id, level, note, submitted_by) values ($1,$2,$3,$4) returning id::text",
      [tenantId, p.data.level, p.data.note || null, actor.userId])).rows[0].id;
    await audit(q, { action: "kyc.requested", targetType: "kyc_request", targetId: id, ...m4(meta), metadata: { label: `Asked for ID check level ${p.data.level}`, level: p.data.level } });
    return done(lv.needs.length ? "Request made. Now add each paper it needs." : "Request made. We’ll review it soon.", { id });
  });
}

/** What a file's first bytes say it is, or null when it isn't a PDF, JPEG or PNG. Never trusts the name or the browser. */
export function sniffPaper(bytes: Uint8Array): "application/pdf" | "image/jpeg" | "image/png" | null {
  const b = bytes;
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) return "application/pdf";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  return null;
}

/** Keeps a file name for display only: no path, no control characters, at most 120 characters. */
function cleanName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "paper";
  return base.replace(/[\u0000-\u001f\u007f<>"]/g, "").trim().slice(0, 120) || "paper";
}

/** Adds one paper to the business's waiting request (owner). The file is checked, then encrypted before it is stored. */
export function addKycPaper(actor: Actor, meta: Meta, input: { requestId: unknown; kind: unknown; fileName: unknown; bytes: Uint8Array }): Promise<Result> {
  return asOwner(actor, async (q, tenantId) => {
    const p = z.object({ requestId: z.string().uuid(), kind: z.enum(KYC_PAPERS), fileName: z.string().max(400) }).safeParse(input);
    if (!p.success) return fail("Choose which paper this is.", "kind");
    if (!recordingsKeyReady()) {
      console.error("[kyc] paper refused: RECORDINGS_ENCRYPTION_KEY is not set (or not 32 bytes) on this server");
      return fail("File uploads aren’t switched on for this site yet. We’ve logged it for the team; try again later.", "file");
    }
    const size = input.bytes?.byteLength ?? 0;
    if (!size) return fail("Choose a file.", "file");
    if (size > KYC_MAX_BYTES) return fail("That file is over 1.8 MB. Scan it at a lower quality or as a photo, then try again.", "file");
    const mime = sniffPaper(input.bytes);
    if (!mime) return fail("Send a PDF, JPEG or PNG file.", "file");
    const r = (await q.query<{ status: string }>("select status from identity.kyc_requests where id = $1 for update", [p.data.requestId])).rows[0];
    if (!r || r.status !== "pending") return fail("That request isn’t waiting any more. Make a new one.");
    const n = (await q.query("select count(*)::int n from identity.kyc_documents where request_id = $1", [p.data.requestId])).rows[0].n;
    if (n >= KYC_MAX_PAPERS) return fail(`A request can hold ${KYC_MAX_PAPERS} papers. Remove one, or withdraw and start again.`);
    const id = (await q.query<{ id: string }>("select gen_random_uuid()::text id")).rows[0].id;
    await q.query(`insert into identity.kyc_documents(id, tenant_id, request_id, kind, file_name, mime, bytes, ciphertext) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, tenantId, p.data.requestId, p.data.kind, cleanName(p.data.fileName), mime, size, encryptKycPaper(input.bytes, tenantId, id)]);
    await audit(q, { action: "kyc.paper_added", targetType: "kyc_request", targetId: p.data.requestId, ...m4(meta), metadata: { label: "Added an ID check paper", kind: p.data.kind } });
    return done("Paper added", undefined);
  });
}

/** Withdraws the business's waiting request (owner). Its papers are deleted 30 days later. */
export function withdrawKyc(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  return asOwner(actor, async (q) => {
    const p = z.object({ requestId: z.string().uuid() }).strict().safeParse(input);
    if (!p.success) return fail("That request no longer exists.");
    const r = await q.query("update identity.kyc_requests set status = 'withdrawn', decided_at = now() where id = $1 and status = 'pending'", [p.data.requestId]);
    if (!r.rowCount) return fail("That request isn’t waiting any more.");
    await audit(q, { action: "kyc.withdrawn", targetType: "kyc_request", targetId: p.data.requestId, ...m4(meta), metadata: { label: "Withdrew an ID check request" } });
    return done("Request withdrawn", undefined);
  });
}

// ---------- The platform's side ----------

/** The console's ID checks page: levels, requests waiting (oldest first) and the latest decisions. */
export type KycConsole = { levels: KycLevel[]; waiting: (KycRequest & { business: string; missing: KycPaper[] })[]; decided: (KycRequest & { business: string })[] };

/** Reads the console's ID checks page (business.manage_all). */
export async function kycConsole(actor: Actor): Promise<KycConsole> {
  assertCan(actor, "business.manage_all");
  return withPlatform({ userId: actor.userId }, async (q) => {
    const lv = await levels(q);
    const names = async (ids: string[]) => new Map((await q.query("select id::text, name from identity.tenants where id = any($1::uuid[])", [ids])).rows.map((r) => [r.id, r.name]));
    const waiting = (await requests(q, "status = 'pending'", [], 200)).reverse();
    const decided = await requests(q, "status <> 'pending'", [], 50);
    const nm = await names([...new Set([...waiting, ...decided].map((r) => r.tenantId))]);
    return {
      levels: lv,
      waiting: waiting.map((r) => ({ ...r, business: nm.get(r.tenantId) ?? "A business",
        missing: (lv.find((l) => l.level === r.level)?.needs ?? []).filter((k) => !r.papers.some((p) => p.kind === k)) })),
      decided: decided.map((r) => ({ ...r, business: nm.get(r.tenantId) ?? "A business" })),
    };
  });
}

/** Opens one paper for review (business.manage_all). Every opening is audited: these are people's ID papers. */
export async function openKycPaper(actor: Actor, meta: Meta, paperId: unknown): Promise<{ bytes: Buffer; mime: string; fileName: string } | null> {
  assertCan(actor, "business.manage_all");
  const id = z.string().uuid().safeParse(paperId);
  if (!id.success) return null;
  return withPlatform({ userId: actor.userId }, async (q) => {
    const r = (await q.query("select tenant_id::text, request_id::text, mime, file_name, ciphertext from identity.kyc_documents where id = $1", [id.data])).rows[0];
    if (!r) return null;
    await audit(q, { action: "kyc.paper_opened", tenantId: r.tenant_id, targetType: "kyc_request", targetId: r.request_id, ...m4(meta), metadata: { label: "Opened an ID check paper", paper: id.data } });
    return { bytes: decryptKycPaper(r.ciphertext, r.tenant_id, id.data), mime: r.mime, fileName: r.file_name };
  });
}

/**
 * Approves (the business moves to the level asked for) or refuses a request, with a note the business sees. Approval
 * raises what the business may buy, so like a console credit it needs the person's code and a level 2 role or a full
 * admin (finding S-279), and every paper the level asks for. The request row is locked, so two staff (or a withdrawal)
 * can't decide it at once (S-278). The decision is written in the business's audit log too.
 */
export async function decideKyc(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const p = z.object({ requestId: z.string().uuid(), approve: z.boolean(), note: z.string().trim().max(1000, "Keep the note under 1,000 characters."), code: z.string().optional() }).strict().safeParse(input);
  if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.", "note");
  if (!p.data.approve && !p.data.note) return fail("Say why, so the business knows what to send instead.", "note");
  if (p.data.approve) {
    if (!mayCheck(actor)) return fail("Your staff role can’t approve ID checks. Ask a level 2 staff member or a full admin.");
    const c = await confirmMyCode(actor, meta, p.data.code);
    if (!c.ok) return fail(c.error, "code");
  }
  return withPlatform({ userId: actor.userId }, async (q) => {
    if (!(await q.query("select 1 from identity.kyc_requests where id = $1 and status = 'pending' for update", [p.data.requestId])).rowCount) return fail("That request isn’t waiting any more.");
    const r = (await requests(q, "id = $1 and status = 'pending'", [p.data.requestId], 1))[0];
    if (!r) return fail("That request isn’t waiting any more.");
    if (p.data.approve) {
      const need = (await levels(q)).find((l) => l.level === r.level)?.needs ?? [];
      const missing = need.filter((k) => !r.papers.some((x) => x.kind === k));
      if (missing.length) return fail(`It’s missing: ${missing.map((k) => KYC_PAPER_LABELS[k]).join("; ")}. Refuse it with a note, or wait for them.`);
    }
    await q.query("update identity.kyc_requests set status = $2, decision_note = $3, decided_by = $4, decided_at = now() where id = $1",
      [r.id, p.data.approve ? "approved" : "refused", p.data.note || null, actor.userId]);
    if (p.data.approve) {
      await q.query(`insert into identity.kyc_status(tenant_id, level, decided_by) values ($1,$2,$3)
        on conflict (tenant_id) do update set level = excluded.level, decided_by = excluded.decided_by, decided_at = now()`, [r.tenantId, r.level, actor.userId]);
    }
    const label = p.data.approve ? `ID check approved: level ${r.level}` : "ID check refused";
    await audit(q, { action: p.data.approve ? "kyc.approved" : "kyc.refused", targetType: "kyc_request", targetId: r.id, ...m4(meta), metadata: { label, level: r.level } });
    await audit(q, { action: p.data.approve ? "kyc.approved" : "kyc.refused", tenantId: r.tenantId, targetType: "kyc_request", targetId: r.id, ...m4(meta), metadata: { label, level: r.level } });
    // The business hears about it in its SMS notices (0099) through the outbox, in this same transaction.
    await publish(q, { type: "kyc.decided", tenantId: r.tenantId, payload: { businessId: r.tenantId, level: r.level, approved: p.data.approve } });
    return done(p.data.approve ? `Approved: now at level ${r.level}` : "Refused. The business sees your note.", undefined);
  });
}

const LevelInput = z.object({
  level: z.number().int().min(0).max(5),
  name: z.string().trim().min(2, "Give the level a name, like Verified business.").max(60, "Keep the name under 60 characters."),
  needs: z.array(z.enum(KYC_PAPERS)).max(KYC_PAPERS.length),
  topupCredits30d: z.number().int().min(1, "Enter a limit of at least 1 credit, or leave it empty for no limit.").max(1_000_000_000).nullable(),
  mayResell: z.boolean(),
}).strict();

/**
 * Makes or changes a level (business.manage_all, a level 2 role or a full admin, with the person's code: a level
 * decides how much businesses may buy, finding S-279). Level 0 asks for no papers (every business starts there). A
 * lower limit applies from the business's next top-up; credits already bought stay.
 */
export async function saveKycLevel(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const { code, ...rest } = (input ?? {}) as Record<string, unknown>;
  const p = LevelInput.safeParse(rest);
  if (!p.success) return fail(p.error.issues[0]?.message ?? "Check the details and try again.", p.error.issues[0]?.path.join("."));
  if (!mayCheck(actor)) return fail("Your staff role can’t change ID check levels. Ask a level 2 staff member or a full admin.");
  const c = await confirmMyCode(actor, meta, code);
  if (!c.ok) return fail(c.error, "code");
  return withPlatform({ userId: actor.userId }, async (q) => {
    const needs = p.data.level === 0 ? [] : [...new Set(p.data.needs)];
    const was = (await q.query("select name, needs, topup_credits_30d, may_resell from identity.kyc_levels where level = $1", [p.data.level])).rows[0] ?? null;
    await q.query(`insert into identity.kyc_levels(level, name, needs, topup_credits_30d, may_resell, updated_by) values ($1,$2,$3,$4,$5,$6)
      on conflict (level) do update set name = excluded.name, needs = excluded.needs, topup_credits_30d = excluded.topup_credits_30d,
        may_resell = excluded.may_resell, updated_by = excluded.updated_by, updated_at = now()`,
      [p.data.level, p.data.name, needs, p.data.topupCredits30d, p.data.mayResell, actor.userId]);
    await audit(q, { action: "kyc.level_saved", targetType: "kyc_level", targetId: String(p.data.level), ...m4(meta),
      metadata: { label: `ID check level ${p.data.level} saved`, before: was, after: { ...p.data, needs } } });
    return done("Level saved", undefined);
  });
}

/** Deletes papers of refused or withdrawn requests 30 days after the decision (jobs route). Returns how many. */
export function purgeKycPapers(): Promise<number> {
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    const n = (await q.query<{ n: number }>("select identity.purge_kyc_documents() n")).rows[0].n;
    // The deletion leaves a trace in the same transaction: how many papers went for good.
    if (n > 0) await audit(q, { action: "kyc.papers_purged", targetType: "kyc_documents", metadata: { by: "scheduled_job", papers: n } });
    return n;
  });
}
