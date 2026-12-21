/**
 * The network config: everything the SIP edge (Kamailio, in services/voice) needs to route calls, built from step 1's
 * tables in one read and handed to each point of presence by `/api/voice/network-config`.
 *
 * Why a snapshot the edge pulls, not a database login for the edge: the voice servers sit on the public internet with
 * SIP open to the world. Giving them a Postgres login would put every business's data one exploit away from an
 * attacker. A pulled snapshot holds only what routing needs (trunks, prefixes, which business owns which number and its
 * limits), and the edge keeps working on the last good snapshot if the app is down.
 *
 * Routes are computed here with the same planRoute the console's route tester uses, so what the super admin sees in
 * the tester is what the edge does.
 */
import { createHash, createHmac } from "node:crypto";
import type { Queryable } from "@/shared/db/client";
import { encryptSecret, decryptVaultBound } from "@/shared/security/crypto";
import { COUNTRY_PREFIXES, EMERGENCY_NUMBERS, PREMIUM_PREFIXES, SERVED_COUNTRIES, countryOf } from "./countries";
import { toUsdMicros } from "./money";
import { planRoute, type Candidate, type RouteRule } from "./route";
import { MAX_PREFIX_DIGITS } from "./prefix";

/** Bumped when the shape changes, so an older edge refuses a snapshot it doesn't understand instead of misreading it. */
export const CONFIG_VERSION = 1 as const;

/** One SIP address of a trunk, split so the edge never parses free text. */
export interface TrunkHost { host: string; port: number; transport: "udp" | "tcp" | "tls" }

/** A live trunk as the edge sees it. `secret` is the digest password encrypted for the edge (see encryptForEdge). */
export interface EdgeTrunk {
  id: string; name: string; kind: string; countries: string[]; hosts: TrunkHost[];
  auth: "ip" | "digest"; username: string | null; secret: string | null; channels: number; codecs: string[];
}

/** A business's limits at the edge. Countries are already resolved: never empty for a business that has numbers. */
export interface EdgeTenant { channels: number; cps: number; countries: string[]; premiumBlocked: boolean }

/** The whole snapshot. */
export interface NetworkConfig {
  version: typeof CONFIG_VERSION;
  generatedAt: string;
  /** sha256 of the snapshot without this field and generatedAt: the edge reloads only when it changes. */
  hash: string;
  trunks: EdgeTrunk[];
  /** Prefix → trunk ids to try in order (at most MAX_TRIES). Only prefixes whose plan differs from their parent's. */
  routes: Record<string, string[]>;
  countries: Record<string, string>;
  premium: string[];
  /** Per served country: its emergency numbers and the trunks that carry them, best first. */
  emergency: { country: string; numbers: string[]; trunks: string[]; fallback: boolean }[];
  /** Number digits (E.164 without +) → the business using it. */
  numbers: Record<string, string>;
  tenants: Record<string, EdgeTenant>;
}

/** Splits "host", "host:port", "[v6]" or "[v6]:port"; transport is UDP unless the port is the SIP-over-TLS port. */
export function parseHost(raw: string): TrunkHost | null {
  const s = raw.trim().toLowerCase();
  let host: string, port = 5060;
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end < 0) return null;
    host = s.slice(1, end);
    const rest = s.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    if (rest) port = Number(rest.slice(1));
  } else if ((s.match(/:/g)?.length ?? 0) === 1) {
    [host, port] = [s.split(":")[0], Number(s.split(":")[1])];
  } else {
    host = s;
  }
  if (!host || !/^[a-z0-9.\-:]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port, transport: port === 5061 ? "tls" : "udp" };
}

/**
 * Turns per-trunk rate tables into the edge's route table. For every prefix any live deck or rule mentions, each trunk
 * is priced by its own longest matching rate (234803 beats 234), then planRoute orders them. A prefix whose plan is the
 * same as its nearest shorter prefix's is left out: the edge's longest-match lookup finds the parent and gets the same
 * answer, and a full A–Z deck shrinks from ~100,000 rows to the ones that actually change the route.
 */
export function buildRoutes(
  trunks: readonly { id: string; name: string; status: string; currency: string; rates: ReadonlyMap<string, number> }[],
  rules: ReadonlyMap<string, RouteRule>,
  fx: ReadonlyMap<string, number>,
  answerRates: ReadonlyMap<string, number> = new Map(),
): Record<string, string[]> {
  const prefixes = new Set<string>(rules.keys());
  for (const t of trunks) for (const p of t.rates.keys()) prefixes.add(p);
  // Shortest first, so a parent's plan is known before its children are compared with it.
  const sorted = [...prefixes].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const plans = new Map<string, string>();
  const out: Record<string, string[]> = {};
  for (const p of sorted) {
    const candidates: Candidate[] = [];
    for (const t of trunks) {
      let cost: number | undefined;
      for (let n = Math.min(p.length, MAX_PREFIX_DIGITS); n > 0 && cost === undefined; n--) cost = t.rates.get(p.slice(0, n));
      if (cost === undefined) continue;
      candidates.push({ trunkId: t.id, name: t.name, status: t.status, costUsdMicros: toUsdMicros(cost, t.currency, fx), answerRate: answerRates.get(t.id) ?? null });
    }
    let rule: RouteRule | null = null;
    for (let n = p.length; n > 0 && !rule; n--) rule = rules.get(p.slice(0, n)) ?? null;
    const plan = planRoute(candidates, rule).map((c) => c.trunkId);
    const key = plan.join(",");
    let parent: string | undefined;
    for (let n = p.length - 1; n > 0 && parent === undefined; n--) parent = plans.get(p.slice(0, n));
    plans.set(p, key);
    // Keep the row when it changes the answer, including a child that has no route while its parent has one.
    if (parent === undefined ? plan.length > 0 : parent !== key) out[p] = plan;
  }
  return out;
}

/**
 * Emergency routes per served country. They go first to the telcos and licensed partners of that country: a wholesale
 * A–Z carrier may not deliver a caller's location to the emergency service. When a country has none yet, its ordinary
 * route plan is used instead (marked `fallback`), because an emergency call that goes nowhere is worse than one without
 * a location (security review S-376). The edge agent raises an error when a country has no route at all.
 */
export function emergencyPlan(trunks: readonly EdgeTrunk[], routes: Readonly<Record<string, string[]>>): NetworkConfig["emergency"] {
  return SERVED_COUNTRIES.map((c) => {
    const local = trunks.filter((x) => (x.kind === "direct_telco" || x.kind === "local_partner") && x.countries.includes(c) && x.hosts.length > 0).map((x) => x.id);
    const base = Object.keys(COUNTRY_PREFIXES).filter((p) => COUNTRY_PREFIXES[p] === c);
    const plan = base.flatMap((p) => routes[p] ?? Object.entries(routes).find(([k, v]) => k.startsWith(p) && countryOf(k) === c && v.length > 0)?.[1] ?? []);
    const ids = [...new Set(local.length > 0 ? local : plan)].slice(0, 3);
    return { country: c, numbers: [...EMERGENCY_NUMBERS[c]], trunks: ids, fallback: local.length === 0 };
  });
}

/**
 * Encrypts a trunk password for the edge with VOICE_CONFIG_KEY (AES-256-GCM, bound to the trunk id), so the password
 * is never plain text in the response, a proxy log or a crash dump; only the edge's config agent holds the key.
 */
export function encryptForEdge(plain: string, trunkId: string, key: Buffer): string {
  return encryptSecret(plain, key, `voice.edge:${trunkId}`);
}

/** The 32-byte key the edge shares, or null when it isn't set (the endpoint then stays off). */
export function edgeKey(): Buffer | null {
  const raw = process.env.VOICE_CONFIG_KEY ?? "";
  const key = Buffer.from(raw, "base64");
  return key.length === 32 ? key : null;
}

/** Canonical JSON (sorted keys) so the same data always hashes the same. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/**
 * Adds the hash and the time to a snapshot body. `hashOf` is what gets hashed when it differs from what is sent:
 * encrypted passwords get a fresh random IV on every request, so the hash covers a keyed digest of each password
 * instead, which stays the same until the password changes and says nothing about it.
 */
export function seal(body: Omit<NetworkConfig, "hash" | "generatedAt">, now = new Date(), hashOf: unknown = body): NetworkConfig {
  const hash = createHash("sha256").update(canonical(hashOf)).digest("hex");
  return { ...body, hash, generatedAt: now.toISOString() };
}

/**
 * Reads step 1's tables and builds the snapshot. Runs inside withPlatform: these are platform tables plus voice.limits,
 * which the platform context may read for every business. Only live trunks and accepted (live) rate decks are used;
 * a trunk in `testing` takes test calls from the console only, never real traffic.
 */
export async function buildNetworkConfig(q: Queryable, key: Buffer): Promise<NetworkConfig> {
  const t = await q.query(`select id, name, kind, countries, hosts, auth, username, secret_ct, channels, codecs, status, created_at
    from voice.trunks where status = 'live' order by created_at, id`);
  const decks = await q.query(`select d.trunk_id, d.currency, r.prefix, r.cost_micros from voice.rate_decks d
    join voice.rates r on r.deck_id = d.id join voice.trunks t on t.id = d.trunk_id
    where d.status = 'live' and t.status = 'live'`);
  const rr = await q.query("select prefix, strategy, trunk_order, excluded from voice.route_rules");
  const fxr = await q.query(`select distinct on (currency) currency, usd_micros from voice.fx_rates
    where as_of <= current_date order by currency, as_of desc`);
  const nums = await q.query(`select e164, country, tenant_id from voice.numbers where status = 'in_use' and tenant_id is not null`);
  const lim = await q.query("select tenant_id, channels, calls_per_second, countries, premium_blocked from voice.limits");

  const rates = new Map<string, { currency: string; rates: Map<string, number> }>();
  for (const r of decks.rows) {
    const e = rates.get(r.trunk_id) ?? { currency: r.currency, rates: new Map() };
    e.rates.set(r.prefix, Number(r.cost_micros));
    rates.set(r.trunk_id, e);
  }
  const fx = new Map<string, number>(fxr.rows.map((x) => [x.currency, Number(x.usd_micros)]));
  const rules = new Map<string, RouteRule>(rr.rows.map((x) => [x.prefix, { strategy: x.strategy, trunkOrder: x.trunk_order, excluded: x.excluded }]));

  const plain = new Map<string, string>();
  const trunks: EdgeTrunk[] = t.rows.map((x) => {
    if (x.auth === "digest" && x.secret_ct) plain.set(x.id, decryptVaultBound(x.secret_ct, `voice.trunk:${x.id}`));
    return {
      id: x.id, name: x.name, kind: x.kind, countries: x.countries,
      hosts: (x.hosts as string[]).map(parseHost).filter((h): h is TrunkHost => h !== null),
      auth: x.auth, username: x.username, secret: null, channels: x.channels, codecs: x.codecs,
    };
  });
  const routes = buildRoutes(
    t.rows.filter((x) => rates.has(x.id)).map((x) => ({ id: x.id, name: x.name, status: x.status, ...rates.get(x.id)! })),
    rules, fx,
  );

  const emergency = emergencyPlan(trunks, routes);

  const numbers: Record<string, string> = {};
  const homeCountries = new Map<string, Set<string>>();
  for (const n of nums.rows) {
    numbers[(n.e164 as string).replace(/^\+/, "")] = n.tenant_id;
    homeCountries.set(n.tenant_id, (homeCountries.get(n.tenant_id) ?? new Set()).add(n.country));
  }
  const tenants: Record<string, EdgeTenant> = {};
  for (const l of lim.rows) {
    // Empty countries means "home country only" (step 1): the countries of the business's own numbers.
    const countries = (l.countries as string[]).length > 0 ? l.countries : [...(homeCountries.get(l.tenant_id) ?? [])];
    tenants[l.tenant_id] = { channels: l.channels, cps: l.calls_per_second, countries: [...countries].sort(), premiumBlocked: l.premium_blocked };
  }
  // A business with numbers but no limits row gets the step 1 defaults, never "unlimited".
  for (const [tid, cs] of homeCountries) tenants[tid] ??= { channels: 10, cps: 2, countries: [...cs].sort(), premiumBlocked: true };

  const body = { version: CONFIG_VERSION, trunks, routes, countries: { ...COUNTRY_PREFIXES }, premium: [...PREMIUM_PREFIXES], emergency, numbers, tenants };
  const digest = (id: string) => (plain.has(id) ? createHmac("sha256", key).update(`${id}:${plain.get(id)}`).digest("hex") : null);
  const hashOf = { ...body, trunks: trunks.map((x) => ({ ...x, secret: digest(x.id) })) };
  const sent = { ...body, trunks: trunks.map((x) => ({ ...x, secret: plain.has(x.id) ? encryptForEdge(plain.get(x.id)!, x.id, key) : null })) };
  return seal(sent, new Date(), hashOf);
}
