/**
 * Console command that publishes a new price book version, refusing prices below cost unless losses are accepted.
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { z } from "zod";
import { type Actor } from "@/platform/identity";
import { publish } from "@/shared/events/outbox";
import { priceBook } from "../console";
import { describeLoss, losses } from "../pricing-math";
import { type Meta, Reason, log, ok, refuse, run } from "./common";

// ---------- Pricing ----------

const PriceChanges = z.object({
  plans: z.record(z.string(), z.object({ fee: z.number().positive().optional(), seats: z.number().int().positive().optional(), credits: z.number().int().positive().optional() })),
  unit: z.number().positive().max(100).optional(),
  ops: z.record(z.string(), z.number().positive().max(100000)),
  starts: z.string().trim().min(1).max(40),
  reason: Reason,
  typed: z.string(),
  /** The super admin saw which operations would lose money on which plan and publishes anyway. */
  acceptLosses: z.boolean().optional(),
});
/**
 * Publishes a new price book version. The next version number must be typed, because a price change applies to every
 * business at once.
 */
export function publishPrices(actor: Actor, meta: Meta, input: z.input<typeof PriceChanges>) {
  return run(actor, "plans.manage", async (q) => {
    const p = PriceChanges.parse(input);
    const pb = await priceBook(q);
    const v = pb.version + 1;
    if (p.typed.trim() !== `v${v}`) refuse(`Type “v${v}” exactly to confirm.`);
    const changes: string[] = [];
    const unit = p.unit ?? pb.unit;
    if (unit !== pb.unit) changes.push(`Credit price: ${pb.unit} → ${unit}`);
    await q.query("insert into admin.price_book(version, unit_price_cents, note, starts, published_by) values ($1,$2,$3,$4,$5)", [v, unit * 100, "pending", p.starts, actor.userId]);
    for (const o of pb.ops) {
      const credits = p.ops[o.key] ?? o.credits;
      if (credits !== o.credits) changes.push(`${o.name}: ${o.credits} → ${credits}`);
      await q.query("insert into admin.operation_prices(version, key, name, description, credits, partner_cost_cents, sort) select $1, key, name, description, $3, partner_cost_cents, sort from admin.operation_prices where version = $4 and key = $2",
        [v, o.key, credits, pb.version]);
    }
    for (const pl of pb.plans) {
      const c = p.plans[pl.key] ?? {};
      const fee = c.fee ?? pl.fee, seats = c.seats ?? pl.seats, credits = c.credits ?? pl.credits;
      if (fee !== pl.fee) changes.push(`${pl.name} fee: ${pl.fee} → ${fee}`);
      if (seats !== pl.seats) changes.push(`${pl.name} seats: ${pl.seats} → ${seats}`);
      if (credits !== pl.credits) changes.push(`${pl.name} credits: ${pl.credits} → ${credits}`);
      await q.query("insert into admin.plans(key, name, price_cents, seats_included, credits_included, version, published_at, sort) select key, name, $2, $3, $4, $5, now(), sort from admin.plans where key = $1 and version = $6",
        [pl.key, Math.round(fee * 100), seats, credits, v, pl.version]);
    }
    if (!changes.length) refuse("Nothing has changed yet.");
    // Margin floor (pricing review 2026-12-05): no operation may cost us more than a business pays for it on any plan or
    // pack, worked out from what a credit nets after Stripe. Publishing anyway needs the super admin's explicit consent.
    const after = await priceBook(q);
    const lost = losses(after.unit, after.plans, after.ops);
    if (lost.length && !p.acceptLosses)
      refuse(`These would lose money: ${lost.slice(0, 6).map(describeLoss).join(", ")}${lost.length > 6 ? ` and ${lost.length - 6} more` : ""}. Raise the credits or confirm you accept the loss.`);
    await q.query("update admin.price_book set note = $2 where version = $1", [v, changes.map((c) => c.split(":")[0]).join(", ") + ` · starts ${p.starts}`]);
    for (const c of changes) {
      const [field, rest] = c.split(": ");
      const [before, after] = rest.split(" → ");
      await log(q, meta, { action: "price.changed", reason: p.reason, field, before, after });
    }
    await log(q, meta, { action: "pricing.published", reason: p.reason, field: "Price book", before: `v${pb.version}`, after: `v${v}` });
    if (lost.length) await log(q, meta, { action: "pricing.losses_accepted", reason: p.reason, field: "Operations below cost", before: "", after: lost.map(describeLoss).join(", ").slice(0, 900) });
    await publish(q, { type: "plan.published", tenantId: null, payload: { planId: "price_book", version: v } });
    return ok(`v${v} published`);
  });
}
