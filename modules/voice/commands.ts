import "server-only";
/**
 * Console commands for our own voice network (super admin only, permission `platform.voice.manage`).
 *
 * Every command checks the permission on the server, runs in one platform transaction and writes its audit entry in
 * that transaction, so a change and its record can't be separated. Errors come back as plain sentences.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import * as Dir from "@/modules/identity/directory";
import { withPlatform } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { encryptVaultBound } from "@/shared/security/crypto";
import { formatMoney, parseMoney, toUsdMicros } from "./money";
import { digitsOf } from "./prefix";
import { diffDeck, parseRateDeck, type DeckDiff, type DeckError } from "./ratedeck";
import { marginCheck, planRoute, type Candidate } from "./route";
import * as N from "./network";

/** Who made the request, copied onto every audit entry. */
export type Meta = { ip: string; userAgent: string };
/** What every command returns: a message, or a plain error the screen shows as is. */
export type Result = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string };

const ok = (message: string, data?: Record<string, unknown>): Result => ({ ok: true, message, data });
class UserError extends Error {}
const refuse = (msg: string): never => { throw new UserError(msg); };

const PERM = "platform.voice.manage" as const;

async function run(actor: Actor, fn: (q: Queryable) => Promise<Result>): Promise<Result> {
  assertCan(actor, PERM);
  try {
    return await withPlatform({ userId: actor.userId }, fn);
  } catch (e) {
    if (e instanceof UserError) return { ok: false, error: e.message };
    if (e instanceof z.ZodError) return { ok: false, error: e.issues[0]?.message ?? "Check the details and try again." };
    throw e;
  }
}

function log(q: Queryable, meta: Meta, action: string, targetType: string, targetId: string, metadata: Record<string, unknown>, tenantId: string | null = null, reason: string | null = null) {
  return audit(q, { action, tenantId, reason, ip: meta.ip, userAgent: meta.userAgent, targetType, targetId, metadata });
}

const Reason = z.string().trim().min(1, "Add a short reason. It’s saved in the audit log.").max(500);
const Currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Use a three-letter currency code, such as NGN or USD.");
const Country = z.string().trim().toUpperCase().regex(/^([A-Z]{2})$/, "Use two-letter country codes, such as NG, US or GB.");
const Prefix = z.string().transform((s) => s.replace(/[\s+]/g, "")).pipe(z.string().regex(/^[1-9]\d{0,14}$/, "A prefix is digits only, such as 234 or 234803."));
const Host = z.string().trim().regex(/^[A-Za-z0-9.\-:\[\]]{3,120}$/, "Write each SIP address as an IP or host name, with :port if needed.")
  .refine((h) => !isPrivateHost(h), "Use the carrier's public SIP address. Private, local and cloud-internal addresses aren't allowed.");

/**
 * Step 2's SIP edge sends calls to these addresses, so a trunk must never point inside our own network (loopback,
 * private ranges, link-local and cloud metadata). Host names are checked again when the edge resolves them.
 */
export function isPrivateHost(hostPort: string): boolean {
  const raw = hostPort.toLowerCase();
  // "[v6]:port", "v4:port" or "name:port"; a bare IPv6 address (several colons) has no port to strip.
  const h = raw.startsWith("[") ? raw.slice(1, raw.indexOf("]")) : (raw.match(/:/g)?.length ?? 0) === 1 ? raw.replace(/:\d+$/, "") : raw;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.includes(":")) return h === "::1" || h === "::" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80") || h.startsWith("::ffff:");
  return false;
}
const Money = (what: string) => z.string().transform((s, ctx) => {
  const m = parseMoney(s);
  if (m == null) { ctx.addIssue({ code: "custom", message: `${what} must be a plain number such as 0.0042.` }); return z.NEVER; }
  return m;
});
const id = (what: string) => z.string().uuid(`That ${what} no longer exists.`);

const TrunkSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(2, "Give the trunk a name of at least 2 letters.").max(80),
  kind: z.enum(N.TRUNK_KINDS),
  countries: z.array(z.union([Country, z.literal("ZZ")])).max(250).default([]),
  hosts: z.array(Host).min(1, "Add at least one SIP address for this carrier.").max(20),
  auth: z.enum(["ip", "digest"]),
  // Goes into generated SIP config in step 2, so only characters SIP usernames use.
  username: z.string().trim().regex(/^[A-Za-z0-9._@+-]{1,120}$/, "A username uses letters, numbers and . _ @ + - only.").nullable().or(z.literal("").transform(() => null)).default(null),
  /** Undefined or empty keeps the stored password. */
  secret: z.string().max(500).optional(),
  codecs: z.array(z.enum(["PCMA", "PCMU", "G729", "G722", "OPUS"])).min(1).max(10).default(["PCMA", "PCMU"]),
  channels: z.number().int().min(0).max(100_000),
  note: z.string().max(2000).default(""),
});

/** Adds or edits a trunk to a telco or carrier. The digest password is encrypted, bound to the trunk, and never returned. */
export function saveTrunk(actor: Actor, meta: Meta, input: z.input<typeof TrunkSchema>) {
  return run(actor, async (q) => {
    const t = TrunkSchema.parse(input);
    if (t.auth === "digest" && !t.username) refuse("A trunk that signs in with a password needs a username.");
    const trunkId = t.id ?? randomUUID();
    const before = t.id ? (await N.getTrunk(q, t.id)) ?? refuse("That trunk no longer exists.") : null;
    if (t.auth === "digest" && !t.secret && !before?.hasSecret) refuse("Enter the password the carrier gave you for this trunk.");
    // Bound to the trunk id so a stored secret copied onto another trunk can't be decrypted there.
    const secretCt = t.auth === "ip" ? null : t.secret ? encryptVaultBound(t.secret, `voice.trunk:${trunkId}`) : undefined;
    const fields: N.TrunkInput = { name: t.name, kind: t.kind, countries: t.countries, hosts: t.hosts, auth: t.auth, username: t.auth === "digest" ? t.username : null, secretCt, codecs: t.codecs, channels: t.channels, note: t.note };
    try {
      if (before) await N.updateTrunk(q, trunkId, fields); else await N.insertTrunk(q, trunkId, fields, actor.userId);
    } catch (e) {
      if ((e as { code?: string }).code === "23505") refuse(`A trunk called “${t.name}” already exists.`);
      throw e;
    }
    await log(q, meta, before ? "voice.trunk_updated" : "voice.trunk_added", "voice_trunk", trunkId, {
      // Hosts are logged before and after: changing one redirects calls, so it must be traceable.
      name: t.name, kind: t.kind, hosts: t.hosts, auth: t.auth, channels: t.channels, secretChanged: Boolean(t.secret),
      before: before ? { name: before.name, kind: before.kind, hosts: before.hosts, auth: before.auth, channels: before.channels } : null,
    });
    return ok(before ? `${t.name} saved` : `${t.name} added as a draft`, { id: trunkId });
  });
}

const StatusSchema = z.object({ id: id("trunk"), status: z.enum(N.TRUNK_STATUSES), reason: Reason });

/** Moves a trunk to testing, live, paused or retired. Going live needs a live rate deck, so its calls can be priced. */
export function setTrunkStatus(actor: Actor, meta: Meta, input: z.input<typeof StatusSchema>) {
  return run(actor, async (q) => {
    const s = StatusSchema.parse(input);
    const t = (await N.getTrunk(q, s.id)) ?? refuse("That trunk no longer exists.");
    if (s.status === "live" && !t.liveDeck) refuse("Upload and accept a rate deck before this trunk goes live, so its calls can be priced.");
    if (s.status === "live" && t.hosts.length === 0) refuse("Add the carrier's SIP address before this trunk goes live.");
    await N.setTrunkStatus(q, s.id, s.status);
    await log(q, meta, "voice.trunk_status", "voice_trunk", s.id, { name: t.name, before: t.status, after: s.status }, null, s.reason);
    return ok(`${t.name} is now ${s.status}`);
  });
}

const DeckSchema = z.object({
  trunkId: id("trunk"), currency: Currency, startsAt: z.coerce.date(), fileName: z.string().max(200).default(""),
  // Server actions take at most 2 MB (next.config.ts); about 40,000 deck lines fit in that.
  csv: z.string().min(1, "Choose the carrier's rate file.").max(1_900_000, "That file is over 1.9 MB. Split it and upload each part."),
});

/**
 * Checks a carrier's rate deck and stores it as pending, with how it differs from the live deck. Nothing changes for
 * calls until the deck is accepted (decideRateDeck), so a wrong file can be looked at and rejected first.
 */
export function uploadRateDeck(actor: Actor, meta: Meta, input: z.input<typeof DeckSchema>): Promise<Result & { errors?: DeckError[] }> {
  return run(actor, async (q) => {
    const d = DeckSchema.parse(input);
    const t = (await N.getTrunk(q, d.trunkId)) ?? refuse("That trunk no longer exists.");
    const parsed = parseRateDeck(d.csv);
    if (parsed.errors.length) return { ok: false, error: `This file has ${parsed.errors.length} problem${parsed.errors.length === 1 ? "" : "s"}. Nothing was loaded.`, errors: parsed.errors } as Result;
    if (parsed.rows.length === 0) refuse("This file has no prices in it.");
    const live = t.liveDeck ? await N.deckRows(q, t.liveDeck.id) : [];
    const diff: DeckDiff = diffDeck(parsed.rows, live);
    const deckId = await N.insertDeck(q, { trunkId: t.id, currency: d.currency, startsAt: d.startsAt, fileName: d.fileName, by: actor.userId }, parsed.rows);
    await log(q, meta, "voice.deck_uploaded", "voice_rate_deck", deckId, { trunk: t.name, currency: d.currency, rows: parsed.rows.length, ...diff });
    return ok(`${parsed.rows.length} prices checked for ${t.name}. Review the changes, then accept.`, { id: deckId, diff });
  });
}

const DecideSchema = z.object({ deckId: id("rate deck"), accept: z.boolean(), reason: Reason });

/** Accepts a pending deck (it replaces the trunk's live deck) or rejects it. */
export function decideRateDeck(actor: Actor, meta: Meta, input: z.input<typeof DecideSchema>) {
  return run(actor, async (q) => {
    const s = DecideSchema.parse(input);
    const d = (await N.getDeck(q, s.deckId)) ?? refuse("That rate deck no longer exists.");
    if (d.status !== "pending") refuse("This deck was already decided.");
    const done = s.accept ? await N.acceptDeck(q, d, actor.userId) : await N.rejectDeck(q, d.id, actor.userId);
    if (!done) refuse("Someone else decided this deck a moment ago. Refresh to see it.");
    await log(q, meta, s.accept ? "voice.deck_accepted" : "voice.deck_rejected", "voice_rate_deck", d.id, { trunkId: d.trunkId, rows: d.rows, currency: d.currency }, null, s.reason);
    return ok(s.accept ? "Rate deck is live" : "Rate deck rejected");
  });
}

const RuleSchema = z.object({
  prefix: Prefix, strategy: z.enum(["least_cost", "best_quality", "fixed"]),
  trunkOrder: z.array(z.string().uuid()).max(10).default([]), excluded: z.array(z.string().uuid()).max(50).default([]),
});

/** Sets how calls to one prefix pick trunks: least cost, best answer rate, or a fixed order. */
export function setRouteRule(actor: Actor, meta: Meta, input: z.input<typeof RuleSchema>) {
  return run(actor, async (q) => {
    const r = RuleSchema.parse(input);
    if (r.strategy === "fixed" && r.trunkOrder.length === 0) refuse("Pick the trunks to try, in order, for a fixed route.");
    if (r.trunkOrder.some((t) => r.excluded.includes(t))) refuse("A trunk can't be both in the order and excluded.");
    const named = [...new Set([...r.trunkOrder, ...r.excluded])];
    if ((await N.countTrunks(q, named)) !== named.length) refuse("One of those trunks no longer exists. Refresh and try again.");
    await N.upsertRouteRule(q, r.prefix, r, actor.userId);
    await log(q, meta, "voice.route_rule_set", "voice_route", r.prefix, { strategy: r.strategy, order: r.trunkOrder.length, excluded: r.excluded.length });
    return ok(`Route for ${r.prefix} saved`);
  });
}

/** Removes the rule for one prefix, so it goes back to least cost. */
export function removeRouteRule(actor: Actor, meta: Meta, input: { prefix: string }) {
  return run(actor, async (q) => {
    const prefix = Prefix.parse(input.prefix);
    if (!(await N.deleteRouteRule(q, prefix))) refuse("There is no rule for that prefix.");
    await log(q, meta, "voice.route_rule_removed", "voice_route", prefix, {});
    return ok(`${prefix} is back to least cost`);
  });
}

const ListSchema = z.object({ id: z.string().uuid().optional(), name: z.string().trim().min(2, "Give the list a name.").max(80), currency: Currency, isDefault: z.boolean() });

/** Adds or renames a customer price list; one list per currency is the default. */
export function savePriceList(actor: Actor, meta: Meta, input: z.input<typeof ListSchema>) {
  return run(actor, async (q) => {
    const l = ListSchema.parse(input);
    if (l.id) {
      const before = (await N.getPriceList(q, l.id)) ?? refuse("That price list no longer exists.");
      if (before.currency !== l.currency) refuse("A list's currency can't change. Make a new list instead.");
    }
    let listId: string;
    try { listId = await N.savePriceList(q, l, actor.userId); } catch (e) {
      if ((e as { code?: string }).code === "23505") refuse(`A price list called “${l.name}” already exists.`);
      throw e;
    }
    await log(q, meta, l.id ? "voice.price_list_updated" : "voice.price_list_added", "voice_price_list", listId, { name: l.name, currency: l.currency, isDefault: l.isDefault });
    return ok(`${l.name} saved`, { id: listId });
  });
}

/**
 * Plans the route for a prefix and checks a sell price (in the list's currency) against every trunk a call could
 * fail over to. Shared by setPrice and the console's price tester.
 */
async function priceCheck(q: Queryable, prefix: string, sellMicros: number, currency: string) {
  const fx = await N.fxRates(q);
  const sellUsd = toUsdMicros(sellMicros, currency, fx);
  if (sellUsd == null) refuse(`Add today's exchange rate for ${currency} first, so this price can be compared with the carriers' costs.`);
  const plan: Candidate[] = planRoute(await N.candidatesFor(q, prefix, fx), await N.ruleFor(q, prefix));
  return { plan, sellUsd: sellUsd as number, check: marginCheck(sellUsd as number, plan) };
}

const PriceSchema = z.object({ listId: id("price list"), prefix: Prefix, destination: z.string().trim().max(120).default(""), sell: Money("The price") });

/** Sets one sell price. Refused at or below the dearest trunk the call could use, so no call is sold at a loss. */
export function setPrice(actor: Actor, meta: Meta, input: z.input<typeof PriceSchema>) {
  return run(actor, async (q) => {
    const p = PriceSchema.parse(input);
    if (p.sell <= 0) refuse("The price must be more than zero.");
    const list = (await N.getPriceList(q, p.listId)) ?? refuse("That price list no longer exists.");
    const { plan, check } = await priceCheck(q, p.prefix, p.sell, list.currency);
    if (plan.length === 0) refuse(`No live trunk reaches ${p.prefix} yet. Add a trunk with a rate for it first.`);
    if (!check.ok) refuse(`That's at or below what a call can cost us (up to ${formatMoney(check.worstCostUsdMicros as number, "USD")} a minute). Set a higher price.`);
    const before = await N.getPrice(q, p.listId, p.prefix);
    await N.upsertPrice(q, p.listId, { prefix: p.prefix, destination: p.destination, sellMicros: p.sell }, actor.userId);
    await log(q, meta, "voice.price_set", "voice_price_list", p.listId, { prefix: p.prefix, before: before?.sellMicros ?? null, after: p.sell, currency: list.currency, marginPct: check.marginPct });
    return ok(`${p.prefix} now sells at ${formatMoney(p.sell, list.currency)} a minute (${check.marginPct}% margin at worst)`);
  });
}

/** Takes one prefix off a list. */
export function removePrice(actor: Actor, meta: Meta, input: { listId: string; prefix: string }) {
  return run(actor, async (q) => {
    const listId = id("price list").parse(input.listId);
    const prefix = Prefix.parse(input.prefix);
    if (!(await N.deletePrice(q, listId, prefix))) refuse("That prefix isn't on this list.");
    await log(q, meta, "voice.price_removed", "voice_price_list", listId, { prefix });
    return ok(`${prefix} removed from the list`);
  });
}

const FxSchema = z.object({ currency: Currency, usdPerUnit: Money("The rate"), asOf: z.string().date("Pick the date of the rate.") });

/** Records an exchange rate: how many US dollars one unit of the currency is worth on that date. */
export function setFxRate(actor: Actor, meta: Meta, input: z.input<typeof FxSchema>) {
  return run(actor, async (q) => {
    const f = FxSchema.parse(input);
    if (f.currency === "USD") refuse("US dollars don't need a rate.");
    if (f.usdPerUnit <= 0) refuse("The rate must be more than zero.");
    await N.upsertFx(q, f.currency, f.usdPerUnit, f.asOf, actor.userId);
    await log(q, meta, "voice.fx_set", "voice_fx", f.currency, { usdMicros: f.usdPerUnit, asOf: f.asOf });
    return ok(`${f.currency} rate saved for ${f.asOf}`);
  });
}

/** Most numbers one paste can add: enough for a block from a carrier, small enough to check in one go. */
export const MAX_NUMBERS_PER_ADD = 1000;

const NumbersSchema = z.object({
  trunkId: id("trunk"), country: Country, kind: z.enum(["local", "mobile", "national", "toll_free"]), currency: Currency,
  monthlyCost: Money("The monthly cost"), numbers: z.string().max(40_000),
});

/** Adds numbers bought from a carrier (one per line, in +E.164 form). Numbers we already hold are skipped. */
export function addNumbers(actor: Actor, meta: Meta, input: z.input<typeof NumbersSchema>) {
  return run(actor, async (q) => {
    const n = NumbersSchema.parse(input);
    if (!(await N.getTrunk(q, n.trunkId))) refuse("That trunk no longer exists.");
    const list = [...new Set(n.numbers.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean))];
    if (list.length === 0) refuse("Paste at least one number, such as +2348031234567.");
    if (list.length > MAX_NUMBERS_PER_ADD) refuse(`Add up to ${MAX_NUMBERS_PER_ADD} numbers at a time.`);
    const bad = list.filter((e) => !digitsOf(e) || e.length < 8);
    if (bad.length) refuse(`${bad.slice(0, 3).join(", ")} ${bad.length === 1 ? "isn't" : "aren't"} in +country-code form, such as +2348031234567.`);
    const r = await N.insertNumbers(q, { e164s: list, country: n.country, kind: n.kind, trunkId: n.trunkId, monthlyCostMicros: n.monthlyCost, currency: n.currency, by: actor.userId });
    await log(q, meta, "voice.numbers_added", "voice_trunk", n.trunkId, { added: r.added, skipped: r.skipped.length, country: n.country, kind: n.kind });
    return ok(r.skipped.length ? `${r.added} numbers added; ${r.skipped.length} we already hold were skipped` : `${r.added} numbers added`, { added: r.added, skipped: r.skipped });
  });
}

const AssignSchema = z.object({ id: id("number"), tenantId: z.string().uuid("That business no longer exists.").nullable(), reason: Reason });

/** Gives a free number to a business, or takes one back. */
export function assignNumber(actor: Actor, meta: Meta, input: z.input<typeof AssignSchema>) {
  return run(actor, async (q) => {
    const a = AssignSchema.parse(input);
    const n = (await N.getNumber(q, a.id)) ?? refuse("That number no longer exists.");
    if (a.tenantId) {
      if (n.status !== "free") refuse(`${n.e164} is already in use. Take it back first.`);
      if (!(await Dir.getTenant(q, a.tenantId))) refuse("That business no longer exists.");
    } else if (n.status !== "in_use") refuse(`${n.e164} isn't assigned to a business.`);
    await N.assignNumber(q, a.id, a.tenantId);
    await log(q, meta, a.tenantId ? "voice.number_assigned" : "voice.number_released", "voice_number", a.id, { e164: n.e164 }, a.tenantId ?? n.tenantId, a.reason);
    return ok(a.tenantId ? `${n.e164} assigned` : `${n.e164} is free again`);
  });
}

const LimitsSchema = z.object({
  tenantId: z.string().uuid("That business no longer exists."),
  channels: z.number().int().min(0).max(100_000), callsPerSecond: z.number().int().min(0).max(1000),
  dailyCap: Money("The daily cap"), currency: Currency, countries: z.array(Country).max(250),
  priceListId: z.string().uuid().nullable(), predictive: z.boolean(), premiumBlocked: z.boolean(), reason: Reason,
});

/**
 * Sets a business's voice limits: calls at once, calls a second, daily spend cap, countries and price list.
 * Predictive dialing and unblocking premium numbers are the risky switches, so they stay off unless set here on purpose.
 */
export function setLimits(actor: Actor, meta: Meta, input: z.input<typeof LimitsSchema>) {
  return run(actor, async (q) => {
    const l = LimitsSchema.parse(input);
    if (!(await Dir.getTenant(q, l.tenantId))) refuse("That business no longer exists.");
    if (l.priceListId) {
      const list = (await N.getPriceList(q, l.priceListId)) ?? refuse("That price list no longer exists.");
      if (list.currency !== l.currency) refuse(`That price list is in ${list.currency}; this business is billed in ${l.currency}.`);
    }
    const before = await N.businessLimits(q, l.tenantId);
    const next: N.Limits = { tenantId: l.tenantId, channels: l.channels, callsPerSecond: l.callsPerSecond, dailyCapMicros: l.dailyCap, currency: l.currency, countries: l.countries, priceListId: l.priceListId, predictive: l.predictive, premiumBlocked: l.premiumBlocked };
    await N.upsertLimits(q, next, actor.userId);
    await log(q, meta, "voice.limits_set", "tenant", l.tenantId, { before, after: { ...next, tenantId: undefined } }, l.tenantId, l.reason);
    return ok("Voice limits saved");
  });
}

const TestSchema = z.object({ e164: z.string().max(30, "Enter the number with its country code, such as +2348031234567.") });

/**
 * The route tester: which trunks a call to this number would try, in order, at what cost, and the margin against the
 * default price list for the given currency. Read-only, so nothing is audited.
 */
export function testRoute(actor: Actor, _meta: Meta, input: z.input<typeof TestSchema>) {
  return run(actor, async (q) => {
    const { e164 } = TestSchema.parse(input);
    const digits = digitsOf(e164.replace(/\s/g, "")) ?? refuse("Enter the number with its country code, such as +2348031234567.");
    const fx = await N.fxRates(q);
    const rule = await N.ruleFor(q, digits);
    const plan = planRoute(await N.candidatesFor(q, digits, fx), rule);
    return ok(plan.length ? `${plan.length} trunk${plan.length === 1 ? "" : "s"} would be tried` : "No live trunk reaches this number", {
      rule: rule ? { prefix: rule.prefix, strategy: rule.strategy } : null,
      plan: plan.map((p) => ({ name: p.name, cost: formatMoney(p.costUsdMicros as number, "USD") })),
    });
  });
}
