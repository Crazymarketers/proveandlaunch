/**
 * The live price book: unit price, plans and priced operations. Kept in its own file, apart from the console's read
 * models, because every paid feature in other modules reads it. console.ts imports identity, billing and integrations,
 * so reading prices from there tied those modules into an import loop (review 2026-12-20, finding F-100). This file
 * imports nothing from another module, so any module can read prices without depending on the console.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";

/** A plan in the price book. */
export type Plan = { id: string; key: string; name: string; fee: number; seats: number; credits: number; version: number };
/** The live price book: unit price, plans, priced operations and every version. */
export type PriceBook = { version: number; unit: number; plans: Plan[]; ops: { key: string; name: string; description: string; credits: number; cost: number }[];
  versions: { version: number; note: string; starts: string; live: boolean }[] };

/** Reads the price book, newest version first. */
export async function priceBook(q: Queryable): Promise<PriceBook> {
  const v = await q.query<{ version: number; unit_price_cents: string; note: string; starts: string }>("select * from admin.price_book order by version desc");
  const live = v.rows[0];
  const plans = await q.query<{ id: string; key: string; name: string; price_cents: number; seats_included: number; credits_included: number; version: number }>(
    `select distinct on (key) id, key, name, price_cents, seats_included, credits_included, version, sort from admin.plans order by key, version desc`);
  const ops = await q.query<{ key: string; name: string; description: string; credits: string; partner_cost_cents: string }>(
    "select * from admin.operation_prices where version = (select max(version) from admin.operation_prices) order by sort");
  return {
    version: live?.version ?? 0,
    unit: live ? Number(live.unit_price_cents) / 100 : 0.1,
    plans: plans.rows.sort((a, b) => a.price_cents - b.price_cents).map((p) => ({ id: p.id, key: p.key, name: p.name, fee: p.price_cents / 100, seats: p.seats_included, credits: p.credits_included, version: p.version })),
    ops: ops.rows.map((o) => ({ key: o.key, name: o.name, description: o.description, credits: Number(o.credits), cost: Number(o.partner_cost_cents) / 100 })),
    versions: v.rows.map((r, i) => ({ version: r.version, note: r.note, starts: r.starts, live: i === 0 })),
  };
}
