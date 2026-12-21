/**
 * USSD menus (BetaSMS spec phase 5d, migration 0104): "USSD" in the spec's list of channels.
 *
 * The owner or marketing lead (sms.manage) writes a menu in the editor (the format is in ussd-menu.ts) and asks for a
 * code. The super admin gives it one of the codes we hold with the networks; the business then switches the menu on.
 * Every step of a dial comes in from the network's USSD partner (/api/ussd/<partner>), and ussdRequest answers with
 * the next screen and keeps what the caller typed for the business. Each session costs the super admin's price,
 * charged by the database as it starts (parts of a credit carried to the next one); the scheduled job removes dials
 * after 90 days (purgeUssdSessions).
 *
 * Kept apart from index.ts because it has its own tables, public route, job and console tab; voice.ts, newsletters.ts
 * and bills.ts are its twins.
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { SYSTEM_USER_ID, withPlatform } from "@/shared/db/tenant";
import { audit, countMine } from "@/shared/security/audit";
import { assertWritable, ReadOnlyAccount } from "@/modules/billing/standing";
import type { UssdRequest } from "@/modules/integrations";
import { asBusiness, asPlatform } from "./access";
import { featureRefusal } from "./features";
import { normaliseMsisdn } from "./numbers";
import { parseUssdMenu, walkUssd, USSD_SOURCE_MAX } from "./ussd-menu";
import type { Meta, Result } from "./index";

const fail = (error: string, field?: string): { ok: false; error: string; field?: string } => ({ ok: false, error, ...(field ? { field } : {}) });
const meta4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });
const UCR = 1_000_000;

/** Most menus a business keeps (drafts included): enough for every campaign, small enough to page by eye. */
export const USSD_MENUS_MAX = 20;
/** Menu saves a person may make in an hour: the editor saves on purpose, never on every key. */
const SAVES_PER_HOUR = 120;
/** What a caller hears when the code can't be served: never why (the business's balance is its own affair). */
export const USSD_UNAVAILABLE = "This service isn’t available right now. Please try again later.";
/** A code as dialled: * then digits and *, ending in #. Same rule as the table's check. */
const CODE = /^\*[0-9][0-9*]{1,20}#$/;

// ---------- The business's menus ----------

/** A menu in the business's list. */
export type UssdMenuRow = { id: string; name: string; source: string; status: "draft" | "live" | "off"; codeRequested: boolean; code: string | null;
  updatedAt: Date; publishedAt: Date | null; sessions30d: number };

/** The business's menus, the codes it holds and the price per session (sms.manage). */
export function myUssd(actor: Actor): Promise<{ menus: UssdMenuRow[]; priceUcr: number | null }> {
  return asBusiness(actor, "sms.manage", async (q) => {
    const codes = new Map((await q.query<{ code: string; menu_id: string | null }>("select code, menu_id::text from messaging.my_ussd_codes()")).rows
      .filter((r) => r.menu_id).map((r) => [r.menu_id!, r.code]));
    const menus = (await q.query(`select m.id::text, m.name, m.source, m.status, m.code_requested, m.updated_at, m.published_at,
        (select count(*)::int from messaging.ussd_sessions s where s.menu_id = m.id and s.started_at > now() - interval '30 days') sessions
        from messaging.ussd_menus m order by m.created_at desc limit $1`, [USSD_MENUS_MAX])).rows
      .map((r): UssdMenuRow => ({ id: r.id, name: r.name, source: r.source, status: r.status, codeRequested: r.code_requested, code: codes.get(r.id) ?? null,
        updatedAt: r.updated_at, publishedAt: r.published_at, sessions30d: r.sessions }));
    const p = (await q.query<{ p: string | null }>("select messaging.my_ussd_price()::text p")).rows[0]?.p;
    return { menus, priceUcr: p == null ? null : Number(p) };
  });
}

const SaveIn = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1, "Give the menu a name.").max(80, "Keep the name under 80 characters."),
  source: z.string().min(1, "Write the menu.").max(USSD_SOURCE_MAX, `Keep the menu under ${USSD_SOURCE_MAX.toLocaleString("en-GB")} characters.`),
}).strict();

/**
 * Saves a menu (sms.manage). It must read cleanly (parseUssdMenu), so a live menu never breaks mid-dial. Saving a live
 * menu changes it for the next step of every dial at once. Audited with the name only.
 */
export function saveUssdMenu(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  const p = SaveIn.safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? "")));
  const parsed = parseUssdMenu(p.data.source);
  if (!parsed.ok) return Promise.resolve(fail(parsed.line ? `Line ${parsed.line}: ${parsed.error}` : parsed.error, "source"));
  return asBusiness(actor, "sms.manage", async (q, tenantId) => {
    const off = await featureRefusal(q, tenantId, "ussd");
    if (off) return fail(off);
    if (await countMine(q, "sms.ussd_menu_saved", 60) >= SAVES_PER_HOUR) return fail("That’s a lot of saves in an hour. Wait a little, then try again.");
    let id = p.data.id;
    if (id) {
      const r = await q.query("update messaging.ussd_menus set name = $2, source = $3, updated_by = $4, updated_at = now() where id = $1", [id, p.data.name, p.data.source, actor.userId]);
      if (!r.rowCount) return fail("That menu isn’t there any more. Refresh the page.");
    } else {
      const n = (await q.query<{ n: number }>("select count(*)::int n from messaging.ussd_menus")).rows[0].n;
      if (n >= USSD_MENUS_MAX) return fail(`You can keep ${USSD_MENUS_MAX} menus. Change one you no longer use.`);
      id = (await q.query<{ id: string }>("insert into messaging.ussd_menus(tenant_id, name, source, created_by, updated_by) values ($1, $2, $3, $4, $4) returning id::text",
        [tenantId, p.data.name, p.data.source, actor.userId])).rows[0].id;
    }
    await audit(q, { action: "sms.ussd_menu_saved", targetType: "ussd_menu", targetId: id, ...meta4(meta), metadata: { name: p.data.name, screens: Object.keys(parsed.menu.screens).length } });
    return { ok: true, message: "Menu saved.", data: { id } };
  });
}

const StateIn = z.object({ id: z.string().uuid(), to: z.enum(["request", "live", "off"]) }).strict();

/**
 * Asks for a code, switches a menu on (it needs a code, and the business must be able to start paid work) or off
 * (sms.manage). Audited.
 */
export function setUssdMenuState(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = StateIn.safeParse(input);
  if (!p.success) return Promise.resolve(fail("Choose a menu."));
  return asBusiness(actor, "sms.manage", async (q, tenantId) => {
    if (p.data.to !== "off") {
      const off = await featureRefusal(q, tenantId, "ussd");
      if (off) return fail(off);
    }
    const m = (await q.query<{ source: string; status: string }>("select source, status from messaging.ussd_menus where id = $1 for update", [p.data.id])).rows[0];
    if (!m) return fail("That menu isn’t there any more. Refresh the page.");
    if (p.data.to === "request") {
      await q.query("update messaging.ussd_menus set code_requested = true, updated_by = $2, updated_at = now() where id = $1", [p.data.id, actor.userId]);
    } else if (p.data.to === "live") {
      try { await assertWritable(q, tenantId, actor.role === "owner" ? "owner" : "team"); }
      catch (e) { if (e instanceof ReadOnlyAccount) return fail(e.message); throw e; }
      if (!parseUssdMenu(m.source).ok) return fail("Fix the menu first: it doesn’t read cleanly.");
      const hasCode = (await q.query("select 1 from messaging.my_ussd_codes() where menu_id = $1", [p.data.id])).rowCount;
      if (!hasCode) return fail("This menu has no code yet. Ask for one, and switch it on once it arrives.");
      await q.query("update messaging.ussd_menus set status = 'live', published_at = now(), updated_by = $2, updated_at = now() where id = $1", [p.data.id, actor.userId]);
    } else {
      await q.query("update messaging.ussd_menus set status = 'off', updated_by = $2, updated_at = now() where id = $1", [p.data.id, actor.userId]);
    }
    await audit(q, { action: `sms.ussd_menu_${p.data.to === "request" ? "code_requested" : p.data.to === "live" ? "switched_on" : "switched_off"}`, targetType: "ussd_menu", targetId: p.data.id, ...meta4(meta) });
    return { ok: true, message: p.data.to === "request" ? "Asked. We’ll add the code and let you know." : p.data.to === "live" ? "Switched on. People can dial it now." : "Switched off.", data: undefined };
  });
}

/** One dial and what was typed. */
export type UssdSessionRow = { id: string; phone: string; startedAt: Date; steps: number; lastScreen: string | null; answers: { screen: string; answer: string }[] };

/** The latest 200 dials of a menu with their answers (sms.manage). The business's own callers: shown in full so it can reply. */
export function ussdSessions(actor: Actor, menuId: string): Promise<UssdSessionRow[]> {
  if (!z.string().uuid().safeParse(menuId).success) return Promise.resolve([]);
  return asBusiness(actor, "sms.manage", async (q) => (await q.query(`select s.id::text, s.msisdn::text, s.started_at, s.steps, s.last_screen,
      coalesce((select jsonb_agg(jsonb_build_object('screen', a.screen, 'answer', a.answer) order by a.at) from messaging.ussd_answers a where a.session_id = s.id), '[]') answers
      from messaging.ussd_sessions s where s.menu_id = $1 order by s.started_at desc limit 200`, [menuId])).rows
    .map((r) => ({ id: r.id, phone: "+" + r.msisdn, startedAt: r.started_at, steps: r.steps, lastScreen: r.last_screen, answers: r.answers })));
}

// ---------- A dial ----------

/**
 * Answers one step of a dial (the public route, nobody signed in, after the partner's adapter checked the request).
 * Opens or finds the session, walks the menu along what was pressed, and records where the caller is and what they
 * typed. Anything wrong ends the dial with one plain message: the caller never learns why (a code's business,
 * balance or switches are nobody else's affair, and different answers would let anyone map codes to businesses).
 */
export async function ussdRequest(partner: string, req: UssdRequest): Promise<{ kind: "CON" | "END"; text: string }> {
  const end = { kind: "END" as const, text: USSD_UNAVAILABLE };
  const msisdn = normaliseMsisdn(req.phone);
  const code = req.code.trim();
  if (!msisdn || !CODE.test(code) || req.sessionId.length > 120 || req.text.length > 200) return end;
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    const o = (await q.query<{ session_id: string | null; source: string | null; refused: string | null }>(
      "select session_id::text, source, refused from messaging.ussd_open($1, $2, $3, $4)", [partner.slice(0, 60), req.sessionId, code, msisdn])).rows[0];
    if (!o || o.refused || !o.session_id || !o.source) return end;
    const menu = parseUssdMenu(o.source);
    if (!menu.ok) return end;
    const step = walkUssd(menu.menu, req.text);
    await q.query("select messaging.ussd_record($1, $2, $3::jsonb)", [o.session_id, step.screen, JSON.stringify(step.answers)]);
    return { kind: step.kind, text: step.text };
  });
}

/** Removes every dial and what was typed after 90 days (the scheduled job; S-329). Sessions are paid for as they start. */
export async function purgeUssdSessions(): Promise<{ removed: number }> {
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => ({ removed: (await q.query<{ n: number }>("select messaging.purge_ussd_sessions() n")).rows[0].n }));
}

// ---------- Console ----------

/** A code we hold and who it is given to. */
export type UssdCode = { code: string; tenantId: string | null; menuId: string | null; note: string | null; assignedAt: Date | null };

/** Everything the console's USSD tab shows (platform.sms.manage): price, codes, requests and the last 30 days per business. Never callers or answers. */
export function ussdConsole(actor: Actor): Promise<{ priceUcr: number | null; codes: UssdCode[]; requests: { menuId: string; tenantId: string; name: string; requestedAt: Date }[];
  traffic: { tenantId: string; sessions: number; callers: number; credits: number }[] }> {
  return asPlatform(actor, async (q) => {
    const p = (await q.query<{ p: string | null }>("select price_ucr_per_session::text p from messaging.ussd_settings where id = 1")).rows[0]?.p;
    const codes = (await q.query("select code, tenant_id::text, menu_id::text, note, assigned_at from messaging.ussd_codes order by code limit 500")).rows
      .map((r): UssdCode => ({ code: r.code, tenantId: r.tenant_id, menuId: r.menu_id, note: r.note, assignedAt: r.assigned_at }));
    const requests = (await q.query("select menu_id::text, tenant_id::text, name, requested_at from messaging.ussd_code_requests()")).rows
      .map((r) => ({ menuId: r.menu_id, tenantId: r.tenant_id, name: r.name, requestedAt: r.requested_at }));
    const traffic = (await q.query("select tenant_id::text, sessions, callers, credits from messaging.ussd_traffic()")).rows
      .map((r) => ({ tenantId: r.tenant_id, sessions: Number(r.sessions), callers: Number(r.callers), credits: Number(r.credits) }));
    return { priceUcr: p == null ? null : Number(p), codes, requests, traffic };
  });
}

/** Sets the price per session (platform.sms.manage). New sessions use it; a session keeps the price it started with. Audited with old and new. */
export function setUssdPrice(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ credits: z.coerce.number().positive("Use a price above 0.").max(100, "That’s over 100 credits a session. Check it.") }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, "credits"));
  const ucr = Math.round(p.data.credits * UCR);
  return asPlatform(actor, async (q) => {
    const old = (await q.query<{ p: string | null }>("select price_ucr_per_session::text p from messaging.ussd_settings where id = 1 for update")).rows[0]?.p ?? null;
    await q.query("update messaging.ussd_settings set price_ucr_per_session = $1, updated_by = app.current_user_id(), updated_at = now() where id = 1", [ucr]);
    await audit(q, { action: "platform.sms.ussd_price_set", targetType: "ussd_settings", targetId: "1", ...meta4(meta), metadata: { from: old === null ? null : Number(old), to: ucr } });
    return { ok: true, message: "Price saved. New sessions use it.", data: undefined };
  });
}

const CodeIn = z.object({ code: z.string().trim().regex(CODE, "Write the code as dialled, like *347*12#."), note: z.string().trim().max(300).optional() }).strict();

/** Adds a code we hold with the networks (platform.sms.manage). Audited. */
export function addUssdCode(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = CodeIn.safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message, String(p.error.issues[0].path[0] ?? "code")));
  return asPlatform(actor, async (q) => {
    const r = await q.query("insert into messaging.ussd_codes(code, note) values ($1, $2) on conflict (code) do nothing", [p.data.code, p.data.note || null]);
    if (!r.rowCount) return fail("That code is already on the list.", "code");
    await audit(q, { action: "platform.sms.ussd_code_added", targetType: "ussd_code", targetId: p.data.code, ...meta4(meta), metadata: { note: p.data.note ?? null } });
    return { ok: true, message: "Code added.", data: undefined };
  });
}

const AssignIn = z.object({ code: z.string().trim().regex(CODE), menuId: z.string().uuid().nullable(), tenantId: z.string().uuid().nullable() }).strict()
  .refine((v) => (v.menuId === null) === (v.tenantId === null), { message: "Choose a menu." });

/**
 * Gives a code to a business's menu, or takes it back (platform.sms.manage). The table's own key makes sure the menu
 * belongs to that business. Taking a code back stops every dial at once, even on a live menu. Audited.
 */
export function assignUssdCode(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = AssignIn.safeParse(input);
  if (!p.success) return Promise.resolve(fail(p.error.issues[0].message));
  return asPlatform(actor, async (q) => {
    const before = (await q.query<{ tenant_id: string | null; menu_id: string | null }>("select tenant_id::text, menu_id::text from messaging.ussd_codes where code = $1 for update", [p.data.code])).rows[0];
    if (!before) return fail("That code isn’t on the list.");
    if (p.data.menuId && before.menu_id && before.menu_id !== p.data.menuId) return fail("That code is given to another menu. Take it back first.");
    try {
      await q.query("savepoint assign");
      await q.query("update messaging.ussd_codes set tenant_id = $2, menu_id = $3, assigned_by = $4, assigned_at = case when $3::uuid is null then null else now() end where code = $1",
        [p.data.code, p.data.tenantId, p.data.menuId, actor.userId]);
      await q.query("release savepoint assign");
    } catch (e) {
      await q.query("rollback to savepoint assign");
      const c = (e as { code?: string }).code;
      if (c === "23503") return fail("That menu isn’t there any more.");
      if (c === "23505") return fail("That menu already has a code.");
      throw e;
    }
    await audit(q, { action: p.data.menuId ? "platform.sms.ussd_code_given" : "platform.sms.ussd_code_taken_back", targetType: "ussd_code", targetId: p.data.code, ...meta4(meta),
      metadata: { from: before, to: { tenantId: p.data.tenantId, menuId: p.data.menuId } } });
    return { ok: true, message: p.data.menuId ? "Code given. The business can switch the menu on." : "Code taken back. Dials stop at once.", data: undefined };
  });
}

/** Removes a code nobody holds (platform.sms.manage). Audited. */
export function removeUssdCode(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  const p = z.object({ code: z.string().trim().regex(CODE) }).strict().safeParse(input);
  if (!p.success) return Promise.resolve(fail("Choose a code."));
  return asPlatform(actor, async (q) => {
    const r = await q.query("delete from messaging.ussd_codes where code = $1 and menu_id is null", [p.data.code]);
    if (!r.rowCount) return fail("Take the code back from its menu first.");
    await audit(q, { action: "platform.sms.ussd_code_removed", targetType: "ussd_code", targetId: p.data.code, ...meta4(meta) });
    return { ok: true, message: "Code removed.", data: undefined };
  });
}

/** The ledger's credits for a price in micro-credits, rounded up as the job charges them. */
export const ussdCredits = (ucr: number, sessions = 1) => Math.ceil((ucr * sessions) / UCR);
