/**
 * The voice network's data access (schema `voice`). Every function takes the caller's Queryable, so it runs inside the
 * caller's withPlatform() transaction and its audit entry commits or rolls back with the change.
 *
 * Only the console reads most of this: trunks, decks, costs and routes name our carriers and what they charge us, which
 * businesses must never see. `businessLimits` is the one read a business makes, and RLS limits it to its own row.
 */
import type { Queryable } from "@/shared/db/client";
import { toUsdMicros } from "./money";
import { prefixesOf } from "./prefix";
import type { DeckRow } from "./ratedeck";
import type { Candidate, RouteRule } from "./route";

/** A database row before it is mapped to a typed record; columns are read by name in the mappers below. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pg rows are untyped; each mapper names its columns
type Row = Record<string, any>;

/** Kinds of trunk, from most direct to least. A direct telco connection is cheapest and clearest when we can get one. */
export const TRUNK_KINDS = ["direct_telco", "local_partner", "carrier_wholesale", "wholesale_az", "backup"] as const;
/** Trunk lifecycle: only `live` trunks carry calls; `testing` takes test calls from the console only. */
export const TRUNK_STATUSES = ["draft", "testing", "live", "paused", "retired"] as const;

/** A trunk as the console shows it. The digest password is never read back: only whether one is set. */
export interface Trunk {
  id: string; name: string; kind: (typeof TRUNK_KINDS)[number]; countries: string[]; hosts: string[];
  auth: "ip" | "digest"; username: string | null; hasSecret: boolean; codecs: string[]; channels: number;
  status: (typeof TRUNK_STATUSES)[number]; note: string; liveDeck: { id: string; currency: string; rows: number } | null;
}

const TRUNK_COLS = `t.id, t.name, t.kind, t.countries, t.hosts, t.auth, t.username, (t.secret_ct is not null) as has_secret,
  t.codecs, t.channels, t.status, t.note, d.id as deck_id, d.currency as deck_currency, d.row_count as deck_rows`;

function toTrunk(r: Row): Trunk {
  return {
    id: r.id, name: r.name, kind: r.kind, countries: r.countries, hosts: r.hosts, auth: r.auth, username: r.username,
    hasSecret: r.has_secret, codecs: r.codecs, channels: r.channels, status: r.status, note: r.note,
    liveDeck: r.deck_id ? { id: r.deck_id, currency: r.deck_currency, rows: r.deck_rows } : null,
  };
}

/** Every trunk except retired ones, with its live deck. */
export async function listTrunks(q: Queryable): Promise<Trunk[]> {
  const r = await q.query(`select ${TRUNK_COLS} from voice.trunks t
    left join voice.rate_decks d on d.trunk_id = t.id and d.status = 'live'
    where t.status <> 'retired' order by t.status = 'live' desc, t.name limit 500`);
  return r.rows.map(toTrunk);
}

/** One trunk, or null. */
export async function getTrunk(q: Queryable, id: string): Promise<Trunk | null> {
  const r = await q.query(`select ${TRUNK_COLS} from voice.trunks t
    left join voice.rate_decks d on d.trunk_id = t.id and d.status = 'live' where t.id = $1`, [id]);
  return r.rows[0] ? toTrunk(r.rows[0]) : null;
}

/** Fields a trunk is saved with. `secretCt` is already encrypted; undefined keeps the stored one. */
export interface TrunkInput {
  name: string; kind: Trunk["kind"]; countries: string[]; hosts: string[]; auth: Trunk["auth"]; username: string | null;
  secretCt?: string | null; codecs: string[]; channels: number; note: string;
}

/** Adds a trunk with a known id (the id is bound into the secret's encryption, so it is chosen before saving). */
export async function insertTrunk(q: Queryable, id: string, t: TrunkInput, by: string): Promise<void> {
  await q.query(`insert into voice.trunks(id, name, kind, countries, hosts, auth, username, secret_ct, codecs, channels, note, created_by)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
  [id, t.name, t.kind, t.countries, t.hosts, t.auth, t.username, t.secretCt ?? null, t.codecs, t.channels, t.note, by]);
}

/** Updates a trunk's settings; keeps the stored secret unless a new one (or null to clear) is given. */
export async function updateTrunk(q: Queryable, id: string, t: TrunkInput): Promise<boolean> {
  const keep = t.secretCt === undefined;
  const r = await q.query(`update voice.trunks set name=$2, kind=$3, countries=$4, hosts=$5, auth=$6, username=$7,
    secret_ct = case when $8 then secret_ct else $9 end, codecs=$10, channels=$11, note=$12, updated_at=now() where id=$1`,
  [id, t.name, t.kind, t.countries, t.hosts, t.auth, t.username, keep, keep ? null : t.secretCt, t.codecs, t.channels, t.note]);
  return r.rowCount === 1;
}

/** Moves a trunk through its lifecycle. */
export async function setTrunkStatus(q: Queryable, id: string, status: Trunk["status"]): Promise<void> {
  await q.query("update voice.trunks set status = $2, updated_at = now() where id = $1", [id, status]);
}

/** A rate deck as the console lists it. */
export interface Deck { id: string; trunkId: string; currency: string; startsAt: Date; status: string; rows: number; fileName: string; createdAt: Date }

/** The most recent decks (pending first), so a new upload is easy to find and decide. */
export async function listDecks(q: Queryable, limit = 50): Promise<Deck[]> {
  const r = await q.query(`select id, trunk_id, currency, starts_at, status, row_count, file_name, created_at from voice.rate_decks
    order by status = 'pending' desc, created_at desc limit $1`, [limit]);
  return r.rows.map((x) => ({ id: x.id, trunkId: x.trunk_id, currency: x.currency, startsAt: x.starts_at, status: x.status, rows: x.row_count, fileName: x.file_name, createdAt: x.created_at }));
}

/** One deck, or null. */
export async function getDeck(q: Queryable, id: string): Promise<Deck | null> {
  const r = await q.query("select id, trunk_id, currency, starts_at, status, row_count, file_name, created_at from voice.rate_decks where id = $1", [id]);
  const x = r.rows[0];
  return x ? { id: x.id, trunkId: x.trunk_id, currency: x.currency, startsAt: x.starts_at, status: x.status, rows: x.row_count, fileName: x.file_name, createdAt: x.created_at } : null;
}

/** All rows of a deck (for comparing a new deck with the live one). */
export async function deckRows(q: Queryable, deckId: string): Promise<DeckRow[]> {
  const r = await q.query("select prefix, destination, cost_micros from voice.rates where deck_id = $1", [deckId]);
  return r.rows.map((x) => ({ prefix: x.prefix, destination: x.destination, costMicros: Number(x.cost_micros) }));
}

/** Rows written per insert: keeps each statement well under Postgres's parameter and memory limits. */
const BATCH = 5_000;

/** Stores an uploaded deck as pending, in batches of arrays (one statement per batch, never one per row). */
export async function insertDeck(q: Queryable, d: { trunkId: string; currency: string; startsAt: Date; fileName: string; by: string }, rows: DeckRow[]): Promise<string> {
  const id = (await q.query<{ id: string }>(`insert into voice.rate_decks(trunk_id, currency, starts_at, row_count, file_name, uploaded_by)
    values ($1,$2,$3,$4,$5,$6) returning id`, [d.trunkId, d.currency, d.startsAt, rows.length, d.fileName, d.by])).rows[0].id;
  for (let i = 0; i < rows.length; i += BATCH) {
    const part = rows.slice(i, i + BATCH);
    await q.query(`insert into voice.rates(deck_id, prefix, destination, cost_micros)
      select $1, * from unnest($2::text[], $3::text[], $4::bigint[])`,
    [id, part.map((r) => r.prefix), part.map((r) => r.destination), part.map((r) => r.costMicros)]);
  }
  return id;
}

/**
 * Makes a pending deck live, replacing the trunk's previous live deck in the same transaction. Returns false when the
 * deck was no longer pending (someone else decided it first), so two people deciding at once can't both win.
 */
export async function acceptDeck(q: Queryable, deck: Deck, by: string): Promise<boolean> {
  // Claim the deck first: the row lock makes a second decider wait, then find it no longer pending.
  const claimed = await q.query("update voice.rate_decks set decided_by = $2 where id = $1 and status = 'pending'", [deck.id, by]);
  if (claimed.rowCount !== 1) return false;
  await q.query("update voice.rate_decks set status = 'replaced' where trunk_id = $1 and status = 'live'", [deck.trunkId]);
  await q.query("update voice.rate_decks set status = 'live', decided_at = now() where id = $1", [deck.id]);
  return true;
}

/** Rejects a pending deck and removes its rows (the carrier still has the file). False if it was already decided. */
export async function rejectDeck(q: Queryable, deckId: string, by: string): Promise<boolean> {
  const r = await q.query("update voice.rate_decks set status = 'rejected', decided_by = $2, decided_at = now() where id = $1 and status = 'pending'", [deckId, by]);
  if (r.rowCount !== 1) return false;
  await q.query("delete from voice.rates where deck_id = $1", [deckId]);
  return true;
}

/** How many of these trunk ids exist (route rules may only name real trunks). */
export async function countTrunks(q: Queryable, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  return (await q.query<{ n: number }>("select count(*)::int n from voice.trunks where id = any($1::uuid[])", [ids])).rows[0].n;
}

/** The latest exchange rate for every currency, as micro-dollars per unit. */
export async function fxRates(q: Queryable): Promise<Map<string, number>> {
  const r = await q.query(`select distinct on (currency) currency, usd_micros from voice.fx_rates
    where as_of <= current_date order by currency, as_of desc`);
  return new Map(r.rows.map((x) => [x.currency as string, Number(x.usd_micros)]));
}

/** The latest exchange rates with their dates, for the console. */
export async function listFx(q: Queryable): Promise<{ currency: string; usdMicros: number; asOf: string }[]> {
  const r = await q.query(`select distinct on (currency) currency, usd_micros, as_of::text from voice.fx_rates order by currency, as_of desc`);
  return r.rows.map((x) => ({ currency: x.currency, usdMicros: Number(x.usd_micros), asOf: x.as_of }));
}

/** Records the exchange rate for a day (a second rate the same day replaces the first). */
export async function upsertFx(q: Queryable, currency: string, usdMicros: number, asOf: string, by: string): Promise<void> {
  await q.query(`insert into voice.fx_rates(currency, usd_micros, as_of, set_by) values ($1,$2,$3,$4)
    on conflict (currency, as_of) do update set usd_micros = excluded.usd_micros, set_by = excluded.set_by`, [currency, usdMicros, asOf, by]);
}

/**
 * The trunks that can reach a destination, each priced by the longest prefix in its live deck, in US micro-dollars.
 * One query for all trunks (every prefix of the destination, longest first), never one query per trunk.
 */
export async function candidatesFor(q: Queryable, digits: string, fx?: Map<string, number>): Promise<Candidate[]> {
  const rates = fx ?? (await fxRates(q));
  const r = await q.query(`select distinct on (t.id) t.id, t.name, t.status, d.currency, x.cost_micros
    from voice.rates x join voice.rate_decks d on d.id = x.deck_id and d.status = 'live'
    join voice.trunks t on t.id = d.trunk_id
    where x.prefix = any($1::text[]) order by t.id, length(x.prefix) desc`, [prefixesOf(digits)]);
  return r.rows.map((x) => ({
    trunkId: x.id, name: x.name, status: x.status, answerRate: null,
    costUsdMicros: toUsdMicros(Number(x.cost_micros), x.currency, rates),
  }));
}

/** The route rule for the longest matching prefix, or null for plain least cost. */
export async function ruleFor(q: Queryable, digits: string): Promise<(RouteRule & { prefix: string }) | null> {
  const r = await q.query(`select prefix, strategy, trunk_order, excluded from voice.route_rules
    where prefix = any($1::text[]) order by length(prefix) desc limit 1`, [prefixesOf(digits)]);
  const x = r.rows[0];
  return x ? { prefix: x.prefix, strategy: x.strategy, trunkOrder: x.trunk_order, excluded: x.excluded } : null;
}

/** Every route rule, for the console. */
export async function listRouteRules(q: Queryable): Promise<(RouteRule & { prefix: string })[]> {
  const r = await q.query("select prefix, strategy, trunk_order, excluded from voice.route_rules order by prefix limit 1000");
  return r.rows.map((x) => ({ prefix: x.prefix, strategy: x.strategy, trunkOrder: x.trunk_order, excluded: x.excluded }));
}

/** Saves the rule for one prefix. */
export async function upsertRouteRule(q: Queryable, prefix: string, rule: RouteRule, by: string): Promise<void> {
  await q.query(`insert into voice.route_rules(prefix, strategy, trunk_order, excluded, updated_by) values ($1,$2,$3,$4,$5)
    on conflict (prefix) do update set strategy = excluded.strategy, trunk_order = excluded.trunk_order, excluded = excluded.excluded,
      updated_by = excluded.updated_by, updated_at = now()`, [prefix, rule.strategy, rule.trunkOrder, rule.excluded, by]);
}

/** Removes the rule for one prefix (the prefix goes back to least cost). */
export async function deleteRouteRule(q: Queryable, prefix: string): Promise<boolean> {
  return (await q.query("delete from voice.route_rules where prefix = $1", [prefix])).rowCount === 1;
}

/** A customer price list. */
export interface PriceList { id: string; name: string; currency: string; isDefault: boolean; prices: number }

/** Every price list with how many prefixes it prices. */
export async function listPriceLists(q: Queryable): Promise<PriceList[]> {
  const r = await q.query(`select l.id, l.name, l.currency, l.is_default, (select count(*)::int from voice.prices p where p.list_id = l.id) as n
    from voice.price_lists l order by l.is_default desc, l.name limit 200`);
  return r.rows.map((x) => ({ id: x.id, name: x.name, currency: x.currency, isDefault: x.is_default, prices: x.n }));
}

/** One price list, or null. */
export async function getPriceList(q: Queryable, id: string): Promise<PriceList | null> {
  return (await listPriceLists(q)).find((l) => l.id === id) ?? null;
}

/** Adds or renames a price list; making one the default clears the old default for that currency first. */
export async function savePriceList(q: Queryable, p: { id?: string; name: string; currency: string; isDefault: boolean }, by: string): Promise<string> {
  if (p.isDefault) await q.query("update voice.price_lists set is_default = false where currency = $1 and is_default and id is distinct from $2", [p.currency, p.id ?? null]);
  if (p.id) {
    await q.query("update voice.price_lists set name = $2, is_default = $3 where id = $1", [p.id, p.name, p.isDefault]);
    return p.id;
  }
  return (await q.query<{ id: string }>("insert into voice.price_lists(name, currency, is_default, created_by) values ($1,$2,$3,$4) returning id",
    [p.name, p.currency, p.isDefault, by])).rows[0].id;
}

/** One sell price as the console shows it. */
export interface Price { prefix: string; destination: string; sellMicros: number }

/** A page of a list's prices, ordered by prefix. */
export async function listPrices(q: Queryable, listId: string, limit = 200, offset = 0): Promise<Price[]> {
  const r = await q.query("select prefix, destination, sell_micros from voice.prices where list_id = $1 order by prefix limit $2 offset $3", [listId, limit, offset]);
  return r.rows.map((x) => ({ prefix: x.prefix, destination: x.destination, sellMicros: Number(x.sell_micros) }));
}

/** The current sell price for one prefix on a list, or null. */
export async function getPrice(q: Queryable, listId: string, prefix: string): Promise<Price | null> {
  const x = (await q.query("select prefix, destination, sell_micros from voice.prices where list_id = $1 and prefix = $2", [listId, prefix])).rows[0];
  return x ? { prefix: x.prefix, destination: x.destination, sellMicros: Number(x.sell_micros) } : null;
}

/** Saves one sell price. */
export async function upsertPrice(q: Queryable, listId: string, p: Price, by: string): Promise<void> {
  await q.query(`insert into voice.prices(list_id, prefix, destination, sell_micros, updated_by) values ($1,$2,$3,$4,$5)
    on conflict (list_id, prefix) do update set destination = excluded.destination, sell_micros = excluded.sell_micros,
      updated_by = excluded.updated_by, updated_at = now()`, [listId, p.prefix, p.destination, p.sellMicros, by]);
}

/** Takes one prefix off a list. */
export async function deletePrice(q: Queryable, listId: string, prefix: string): Promise<boolean> {
  return (await q.query("delete from voice.prices where list_id = $1 and prefix = $2", [listId, prefix])).rowCount === 1;
}

/** A phone number we hold. */
export interface NumberRow { id: string; e164: string; country: string; kind: string; trunkId: string; monthlyCostMicros: number; currency: string; tenantId: string | null; status: string; emergencyAddress: boolean }

const toNumber = (x: Row): NumberRow => ({ id: x.id, e164: x.e164, country: x.country, kind: x.kind, trunkId: x.trunk_id,
  monthlyCostMicros: Number(x.monthly_cost_micros), currency: x.currency, tenantId: x.tenant_id, status: x.status, emergencyAddress: x.emergency_address });

/** A page of numbers, optionally only free ones, newest first. */
export async function listNumbers(q: Queryable, opts: { freeOnly?: boolean; limit?: number; offset?: number } = {}): Promise<NumberRow[]> {
  const r = await q.query(`select * from voice.numbers where status <> 'retired' and ($1::boolean is not true or status = 'free')
    order by created_at desc limit $2 offset $3`, [opts.freeOnly ?? false, opts.limit ?? 100, opts.offset ?? 0]);
  return r.rows.map(toNumber);
}

/** Counts of numbers by status, for the overview. */
export async function numberCounts(q: Queryable): Promise<Record<string, number>> {
  const r = await q.query("select status, count(*)::int n from voice.numbers group by status");
  return Object.fromEntries(r.rows.map((x) => [x.status, x.n]));
}

/** One number, or null. */
export async function getNumber(q: Queryable, id: string): Promise<NumberRow | null> {
  const x = (await q.query("select * from voice.numbers where id = $1", [id])).rows[0];
  return x ? toNumber(x) : null;
}

/** Adds numbers from one supplier in one statement. Numbers we already hold are skipped and returned. */
export async function insertNumbers(q: Queryable, n: { e164s: string[]; country: string; kind: string; trunkId: string; monthlyCostMicros: number; currency: string; by: string }): Promise<{ added: number; skipped: string[] }> {
  const held = (await q.query<{ e164: string }>("select e164 from voice.numbers where e164 = any($1::text[]) and status <> 'retired'", [n.e164s])).rows.map((r) => r.e164);
  const fresh = n.e164s.filter((e) => !held.includes(e));
  if (fresh.length) {
    await q.query(`insert into voice.numbers(e164, country, kind, trunk_id, monthly_cost_micros, currency, created_by)
      select e, $2, $3, $4, $5, $6, $7 from unnest($1::text[]) e`, [fresh, n.country, n.kind, n.trunkId, n.monthlyCostMicros, n.currency, n.by]);
  }
  return { added: fresh.length, skipped: held };
}

/** Gives a number to a business (in use) or takes it back (free). */
export async function assignNumber(q: Queryable, id: string, tenantId: string | null): Promise<void> {
  await q.query("update voice.numbers set tenant_id = $2, status = case when $2::uuid is null then 'free' else 'in_use' end where id = $1", [id, tenantId]);
}

/** A business's voice limits. */
export interface Limits { tenantId: string; channels: number; callsPerSecond: number; dailyCapMicros: number; currency: string; countries: string[]; priceListId: string | null; predictive: boolean; premiumBlocked: boolean }

const toLimits = (x: Row): Limits => ({ tenantId: x.tenant_id, channels: x.channels, callsPerSecond: x.calls_per_second,
  dailyCapMicros: Number(x.daily_cap_micros), currency: x.currency, countries: x.countries, priceListId: x.price_list_id, predictive: x.predictive, premiumBlocked: x.premium_blocked });

/** Every business that has voice limits (the console's Customers tab). */
export async function listLimits(q: Queryable, limit = 200, offset = 0): Promise<Limits[]> {
  const r = await q.query("select * from voice.limits order by updated_at desc limit $1 offset $2", [limit, offset]);
  return r.rows.map(toLimits);
}

/**
 * One business's limits. Called by the console (platform context) and by the business itself (tenant context), where
 * RLS returns only its own row.
 */
export async function businessLimits(q: Queryable, tenantId: string): Promise<Limits | null> {
  const x = (await q.query("select * from voice.limits where tenant_id = $1", [tenantId])).rows[0];
  return x ? toLimits(x) : null;
}

/** Saves a business's limits. */
export async function upsertLimits(q: Queryable, l: Limits, by: string): Promise<void> {
  await q.query(`insert into voice.limits(tenant_id, channels, calls_per_second, daily_cap_micros, currency, countries, price_list_id, predictive, premium_blocked, updated_by)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    on conflict (tenant_id) do update set channels = excluded.channels, calls_per_second = excluded.calls_per_second,
      daily_cap_micros = excluded.daily_cap_micros, currency = excluded.currency, countries = excluded.countries,
      price_list_id = excluded.price_list_id, predictive = excluded.predictive, premium_blocked = excluded.premium_blocked,
      updated_by = excluded.updated_by, updated_at = now()`,
  [l.tenantId, l.channels, l.callsPerSecond, l.dailyCapMicros, l.currency, l.countries, l.priceListId, l.predictive, l.premiumBlocked, by]);
}
