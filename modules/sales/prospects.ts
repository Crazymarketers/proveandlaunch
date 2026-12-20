/**
 * Prospect search, company detail, contact reveals and prospect lists. Data comes only through the integrations
 * contract (never a provider directly), is cached per business, and leaves out anyone on the opt-out list.
 * Reveals are charged in credits (an email only when a verified one came back).
 */

import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import * as Data from "@/modules/integrations/prospects";
import { data as Integrations } from "@/modules/integrations";
import type { CompanyFilters, CompanyHit } from "@/modules/integrations/prospects";
import * as Ledger from "@/modules/billing/ledger";
import { ReadOnlyAccount } from "@/modules/billing/standing";
import { priceBook } from "@/modules/admin/price-book";
import { publish } from "@/shared/events/outbox";
import { isOptedOut } from "@/modules/privacy/optouts";
import { Id, log, ok, read, refuse, run, type Ctx, type Meta, type Result, writable } from "./common";
import * as R from "./repo";
import { chargeSignalHits, markSignalsCharged } from "./signal-billing";

/** Prospect contact details are re-checked after this long (cache-first). */
export const REFRESH_DAYS = 90;

/** A company result, with whether it's already in a list or a lead. */
export type CompanyRow = R.CompanyRow & { inList: boolean; isLead: boolean };

/**
 * Search through the integrations contract, cache the companies for this business, and leave out opt-outs. A search by
 * buying signal is charged per new company; when the business can pay for none of them, it is told it is out of credits.
 */
export function searchCompanies(actor: Actor, filters: CompanyFilters): Promise<Result<CompanyRow[]>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    const hits = await Data.findCompanies(c.q, filters);
    const blocked = await R.suppressedValues(c.q, c.tenantId);
    const visible = hits.filter((h) => !h.website || !blocked.has(h.website.toLowerCase()));
    // Signal searches cost 1 credit per new company (pricing review 2026-12-05); see signal-billing.ts.
    const bill = await chargeSignalHits(c.q, c.tenantId, c.userId, filters, visible);
    if (bill.dropped && !bill.keep.length) refuse("Your business is out of credits. Ask your owner to top up.");
    const rows = await R.upsertCompanies(c.q, c.tenantId, bill.keep);
    await markSignalsCharged(c.q, c.tenantId, bill.charged);
    const flags = await R.companyFlags(c.q, c.tenantId, rows.map((r) => r.id));
    return ok(rows.map((r) => ({ ...r, inList: flags.listed.has(r.id), isLead: flags.leads.has(r.id) })));
  });
}

/** A company and its people. */
export type CompanyDetail = { company: R.CompanyRow; people: R.ContactRow[] };

/** One company and its people. People are fetched once and reused until they're older than REFRESH_DAYS. */
export function companyDetail(actor: Actor, companyId: string, opts: { refresh?: boolean } = {}): Promise<Result<CompanyDetail | null>> {
  return run(actor, "sales.workspace", async (c) => {
    const id = Id("That company no longer exists.").safeParse(companyId);
    if (!id.success) return ok(null);
    const found = await R.getCompany(c.q, c.tenantId, id.data);
    if (!found) return ok(null);
    let company = found;
    // Live search results carry no head count or city: the first time a company is opened, its details are looked up
    // (one lookup, our cost, kept per the source's terms). If the data source is down, the page shows what we have.
    // A company the business imported itself (source "own", sales/import.ts) is never sent to a data provider.
    const own = company.source === "own";
    if (!own && company.source !== "demo" && !company.staff && !company.city) {
      try {
        const e = await Integrations.enrichCompany(c.q, company.ref);
        const row = e && (await R.upsertCompanies(c.q, c.tenantId, [{ ...e, industry: found.industry as CompanyHit["industry"], peopleFound: found.peopleFound,
          source: found.source, retrievedAt: e.retrievedAt }]))[0];
        if (row) company = { ...row, source: found.source };
      } catch (err) { if (!(err instanceof Data.ProviderUnavailable)) throw err; }
    }
    let people = await R.contactsFor(c.q, c.tenantId, company.id);
    const days = own ? REFRESH_DAYS : Math.min(REFRESH_DAYS, Data.contactReuseDays(company.source));
    const stale = !own && (opts.refresh || !company.peopleCheckedAt || company.peopleCheckedAt < new Date(Date.now() - days * 86400000));
    if (stale) {
      const hits = await Data.findContacts(c.q, company.ref);
      for (const h of hits) await R.upsertContact(c.q, c.tenantId, company.id, h);
      await R.markPeopleChecked(c.q, c.tenantId, company.id);
      people = await R.contactsFor(c.q, c.tenantId, company.id);
    }
    return ok({ company: R.publicCompany(company), people });
  });
}

/** Why spending is paused, or null: the account is read-only after an unpaid bill, or the business is out of credits. */
async function spendBlocked(c: Ctx, credits: number): Promise<string | null> {
  try { await writable(c); } catch (e) { if (e instanceof ReadOnlyAccount) return e.message; throw e; }
  if ((await Ledger.spendableBalance(c.q, c.tenantId)) < credits) return "Your business is out of credits. Ask your owner to top up.";
  return null;
}
async function assertCanSpend(c: Ctx, credits: number) {
  const why = await spendBlocked(c, credits);
  if (why) refuse(why);
}
const opPrice = async (c: Ctx, key: string, fallback: number) => (await priceBook(c.q)).ops.find((o) => o.key === key)?.credits ?? fallback;
const lookupPrice = (c: Ctx) => opPrice(c, "lookup", 1);
/** A phone reveal has its own price in the price book (decision 2026-12-03): numbers cost the data source far more than emails. */
export const PHONE_OP = "phone_lookup";
const phonePrice = (c: Ctx) => opPrice(c, PHONE_OP, 10);

/**
 * What an email reveal and a phone reveal cost in credits, shown before the salesperson confirms, and why reveals are paused
 * if they are. The balance itself stays with the owner: salespeople don't see the wallet.
 */
export const revealCost = (actor: Actor) => read(actor, async (c) => {
  const credits = await lookupPrice(c);
  const phoneCredits = await phonePrice(c);
  return { credits, phoneCredits, blocked: await spendBlocked(c, credits), phoneBlocked: await spendBlocked(c, phoneCredits) };
});

/** A revealed email (and what it cost). */
export type Revealed = { id: string; email: string | null; phone: string | null; verified: boolean; charged: number };

/** Reveals one person's email. Charged one lookup, and only when a verified email came back. The phone is a separate reveal. */
export function revealContact(actor: Actor, meta: Meta, input: { contactId: string }): Promise<Result<Revealed>> {
  return run(actor, "sales.workspace", async (c) => {
    const id = Id("That person isn’t in your prospects.").parse(input.contactId);
    const p = await R.getContact(c.q, c.tenantId, id);
    if (!p) return refuse("That person isn’t in your prospects.");
    // Someone the business imported itself: their details are its own, never looked up or charged for.
    if (p.source === "own") return ok({ id: p.id, email: p.email, phone: p.phone, verified: p.verified === true, charged: 0 }, "Your own contact");
    // Cache-first: details this business already has are reused until the source's terms say to check them again.
    const fresh = p.verified !== null && (!p.verifiedAt || p.verifiedAt > new Date(Date.now() - Data.contactReuseDays(p.source) * 86400000));
    if (fresh) return ok({ id: p.id, email: p.email, phone: p.phone, verified: p.verified!, charged: 0 }, "Already revealed");
    // Only the email: a phone found earlier stays as it is, and a phone is never returned by an email reveal.
    const price = await lookupPrice(c);
    await assertCanSpend(c, price);
    // What the business may see of a result: suppressed addresses are hidden, and someone on the shared opt-out list
    // (Rulebook 2) stays hidden from every business and costs nothing. The lookup ledger is told the same final charge.
    const blocked = await R.suppressedValues(c.q, c.tenantId);
    const screen = async (x: Data.Enriched) => {
      let email = x.email ?? null, verified = !!x.verified;
      if (email && (blocked.has(email.toLowerCase()) || blocked.has(email.split("@")[1]?.toLowerCase() ?? ""))) { email = null; verified = false; }
      const optedOut = await isOptedOut(c.q, { email: x.email, phone: x.phone });
      if (optedOut) { email = null; verified = false; }
      return { email, verified, optedOut };
    };
    const memo: { seen?: Awaited<ReturnType<typeof screen>> } = {};
    // Who the person is, from this business's own rows, so a backup source that can't read the first one's id can find them.
    const co = await R.getCompany(c.q, c.tenantId, p.companyId);
    const who = { name: p.name, companyName: co?.name ?? null, companyDomain: co?.website ?? null, email: p.email };
    const r = await Data.enrichContact(c.q, p.ref, { credits: price, who, charge: async (x) => { memo.seen = await screen(x); return memo.seen.verified ? price : 0; } });
    const s = r ? (memo.seen ?? await screen(r)) : { email: null, verified: false, optedOut: false };
    const verified = s.verified;
    const email = s.email;
    const optedOut = s.optedOut;
    const charged = verified ? price : 0;
    await R.saveReveal(c.q, c.tenantId, p.id, { email, phone: optedOut ? null : p.phone, verified, by: c.userId,
      name: r?.name ?? null, source: r?.source, retrievedAt: r?.retrievedAt, verifiedAt: verified ? r?.verifiedAt ?? new Date().toISOString() : null });
    if (charged) await Ledger.addEntry(c.q, { tenantId: c.tenantId, delta: -charged, reason: `Contact lookup: ${p.name}`, kind: "usage", actorUserId: c.userId, op: "lookup", units: 1 });
    await log(c, meta, { action: "prospect.revealed", targetType: "contact", targetId: p.id, label: `Revealed the email for ${p.name}`, field: "Credits", after: String(charged) });
    if (optedOut) return ok({ id: p.id, email: null, phone: null, verified: false, charged: 0 }, `${p.name} has asked not to be contacted, so their details stay hidden. Nothing was charged.`);
    return ok({ id: p.id, email, phone: p.phone, verified, charged }, verified ? `Email revealed for ${p.name}` : `No verified email for ${p.name}. Nothing was charged.`);
  });
}

/** A phone reveal's state, whether the number is on a do-not-call list, and what it cost. */
export type PhoneRevealed = { id: string; state: "pending" | "ok" | "none"; phone: string | null; dnc: boolean; charged: number };

/**
 * Finishes a phone reveal from the data source's answer: hides anyone on the shared opt-out list (no charge), saves the
 * number, charges the phone price once, and writes the audit entry in the same transaction.
 */
async function settlePhone(c: Ctx, meta: Meta, p: R.ContactRow, price: number, res: Data.RevealedPhone | null, optedOut: boolean): Promise<Result<PhoneRevealed>> {
  const r = !res ? { state: "none" as const } : "pending" in res ? { state: "pending" as const } : { state: "ready" as const, phone: res.phone, dnc: res.dnc };
  if (r.state === "pending") {
    await R.savePhone(c.q, c.tenantId, p.id, { state: "pending" });
    return ok({ id: p.id, state: "pending", phone: null, dnc: false, charged: 0 }, `Looking for ${p.name}’s number. This can take a minute; nothing is charged until it’s found.`);
  }
  if (r.state === "none" || optedOut) {
    await R.savePhone(c.q, c.tenantId, p.id, { state: "none" });
    await log(c, meta, { action: "prospect.phone_revealed", targetType: "contact", targetId: p.id, label: `No phone number shown for ${p.name}`, field: "Credits", after: "0" });
    return ok({ id: p.id, state: "none", phone: null, dnc: false, charged: 0 },
      optedOut ? `${p.name} has asked not to be contacted, so their number stays hidden. Nothing was charged.` : `No phone number found for ${p.name}. Nothing was charged.`);
  }
  // Numbers on a Do Not Call list are charged like any other (the data source bills us for them, pricing review
  // 2026-12-05) and shown with a warning, so nobody cold-calls them or buys them again.
  const charged = price;
  await R.savePhone(c.q, c.tenantId, p.id, { state: "ok", phone: r.phone, dnc: r.dnc });
  if (charged) await Ledger.addEntry(c.q, { tenantId: c.tenantId, delta: -charged, reason: `Phone lookup: ${p.name}`, kind: "usage", actorUserId: c.userId, op: PHONE_OP, units: 1 });
  await log(c, meta, { action: "prospect.phone_revealed", targetType: "contact", targetId: p.id, label: `Revealed the phone number for ${p.name}`, field: "Credits", after: String(charged) });
  return ok({ id: p.id, state: "ok", phone: r.phone, dnc: r.dnc, charged },
    r.dnc ? `Number revealed for ${p.name}. It’s on a Do Not Call list, so don’t cold-call it.` : `Number revealed for ${p.name}`);
}

/** Opted-out people cost nothing and stay hidden; Do Not Call numbers are charged. The lookup ledger is told the same final charge as billing. */
const phoneCharge = (c: Ctx, price: number, seen: { optedOut?: boolean }) => async (x: { phone: string; dnc: boolean }) => {
  seen.optedOut = await isOptedOut(c.q, { phone: x.phone });
  return seen.optedOut ? 0 : price;
};
/** Who the person is, from this business's own rows, so a source that can't read another's id can still find them. */
async function whoFor(c: Ctx, p: R.ContactRow) {
  const co = await R.getCompany(c.q, c.tenantId, p.companyId);
  return { name: p.name, companyName: co?.name ?? null, companyDomain: co?.website ?? null, email: p.email };
}

/** Reveals one person's phone number, after the salesperson confirmed its price. Charged only when a number comes back. */
export function revealPhone(actor: Actor, meta: Meta, input: { contactId: string }): Promise<Result<PhoneRevealed>> {
  return run(actor, "sales.workspace", async (c) => {
    const id = Id("That person isn’t in your prospects.").parse(input.contactId);
    const p = await R.getContact(c.q, c.tenantId, id, { lock: true }); // one reveal or check at a time per person: never billed twice
    if (!p) return refuse("That person isn’t in your prospects.");
    if (p.phoneState === "ok" && p.phone) return ok({ id: p.id, state: "ok", phone: p.phone, dnc: p.phoneDnc, charged: 0 }, "Already revealed");
    if (p.source === "own") return refuse("This is your own contact and no phone number was imported. Add it from the lead page.");
    if (p.phoneState === "pending") return checkPhoneIn(c, meta, p);
    const price = await phonePrice(c);
    await assertCanSpend(c, price);
    const seen: { optedOut?: boolean } = {};
    const r = await Data.revealPhone(c.q, p.ref, { credits: price, who: await whoFor(c, p), charge: phoneCharge(c, price, seen) });
    if (r && "pending" in r) await log(c, meta, { action: "prospect.phone_requested", targetType: "contact", targetId: p.id, label: `Asked for the phone number for ${p.name}`, field: "Credits", after: "0" });
    return settlePhone(c, meta, p, price, r, !!seen.optedOut);
  });
}

async function checkPhoneIn(c: Ctx, meta: Meta, p: R.ContactRow): Promise<Result<PhoneRevealed>> {
  const price = await phonePrice(c);
  const seen: { optedOut?: boolean } = {};
  const r = await Data.phoneStatus(c.q, p.ref, { credits: price, who: await whoFor(c, p), charge: phoneCharge(c, price, seen) });
  if (r && "pending" in r) return ok({ id: p.id, state: "pending", phone: null, dnc: false, charged: 0 }, `Still looking for ${p.name}’s number.`);
  return settlePhone(c, meta, p, price, r, !!seen.optedOut);
}

/** Checks a phone reveal that is still being found. Safe to call repeatedly: the number is charged once, when it arrives. */
export function checkPhone(actor: Actor, meta: Meta, input: { contactId: string }): Promise<Result<PhoneRevealed>> {
  return run(actor, "sales.workspace", async (c) => {
    const id = Id("That person isn’t in your prospects.").parse(input.contactId);
    const p = await R.getContact(c.q, c.tenantId, id, { lock: true }); // one reveal or check at a time per person: never billed twice
    if (!p) return refuse("That person isn’t in your prospects.");
    if (p.phoneState !== "pending") return ok({ id: p.id, state: p.phoneState === "ok" ? "ok" : "none", phone: p.phone, dnc: p.phoneDnc, charged: 0 });
    return checkPhoneIn(c, meta, p);
  });
}

// ---------- Lists ----------

const AddInput = z.object({
  listId: z.string().uuid("Pick a list.").optional(),
  newList: z.string().trim().min(1, "Name the list.").max(120, "Keep the name under 120 characters.").optional(),
  why: z.string().trim().max(300).optional(),
  contactIds: z.array(z.string().uuid()).max(200).default([]),
  companyIds: z.array(z.string().uuid()).max(200).default([]),
});

/** Adds people (or whole companies) to an existing list or a new one. Adding someone twice does nothing. */
export function addToList(actor: Actor, meta: Meta, input: z.input<typeof AddInput>): Promise<Result<{ listId: string; added: number }>> {
  return run(actor, "sales.workspace", async (c) => {
    await writable(c);
    const i = AddInput.parse(input);
    if (!i.listId && !i.newList) refuse("Pick a list or name a new one.", "newList");
    if (!i.contactIds.length && !i.companyIds.length) refuse("Pick at least one person or company.");
    let listId = i.listId ?? null;
    let created = false;
    if (listId) {
      if (!(await R.getList(c.q, c.tenantId, listId))) refuse("That list no longer exists.");
    } else {
      if (await R.listNameTaken(c.q, c.tenantId, i.newList!)) refuse("You already have a list with that name.", "newList");
      listId = await R.createList(c.q, c.tenantId, { name: i.newList!, why: i.why ?? "", source: "search", by: c.userId });
      created = true;
    }
    let added = 0;
    for (const cid of i.contactIds) {
      const p = await R.getContact(c.q, c.tenantId, cid);
      if (p && await R.addMember(c.q, c.tenantId, listId!, p.companyId, p.id, c.userId)) added++;
    }
    for (const coId of i.companyIds) {
      const co = await R.getCompany(c.q, c.tenantId, coId);
      if (co && await R.addMember(c.q, c.tenantId, listId!, co.id, null, c.userId)) added++;
    }
    const name = created ? i.newList! : (await R.getList(c.q, c.tenantId, listId!))!.name;
    if (created) {
      await publish(c.q, { type: "prospect_list.created", payload: { listId: listId!, size: added } });
      await log(c, meta, { action: "prospect_list.created", targetType: "list", targetId: listId!, label: `Created the list “${name}”`, after: `${added} added` });
    } else if (added) {
      await log(c, meta, { action: "prospect_list.added", targetType: "list", targetId: listId!, label: `Added ${added} to “${name}”` });
    }
    return ok({ listId: listId!, added }, added ? `${added} added to “${name}”` : `Already in “${name}”`);
  });
}

/** The business's prospect lists with counts. */
export const lists = (actor: Actor) => read(actor, (c) => R.listsWithCounts(c.q, c.tenantId));

/** The people and companies on one list. */
export function listMembers(actor: Actor, listId: string) {
  return read(actor, async (c) => {
    const id = Id("x").safeParse(listId);
    if (!id.success) return null;
    const list = await R.getList(c.q, c.tenantId, id.data);
    return list ? { list, members: await R.members(c.q, c.tenantId, list.id) } : null;
  });
}

/** A company search hit, re-exported for screens. */
export type { CompanyHit };
