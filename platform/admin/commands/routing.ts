/**
 * Console commands for routing: a business's own route, the platform default and the failover and weekly rules.
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { z } from "zod";
import { type Actor } from "@/platform/identity";
import { publish } from "@/shared/events/outbox";
import { CAPABILITIES, FOLLOW_DEFAULT, LABELS, PLATFORM_CAPABILITIES, effectiveRoute, isValidChoice, platformDefault, type Capability, type RouteChoices } from "@/platform/integrations/routing";
import * as Dir from "@/platform/identity";
import * as Reg from "@/platform/integrations/registry";
import { Id, type Meta, Reason, log, ok, refuse, run, tenant } from "./common";

// ---------- Routing ----------

/**
 * Changes one business's routing. A value of {@link FOLLOW_DEFAULT} removes the business's own choice for that kind of
 * data, so it follows the platform default again. Each changed capability is one audit entry; the result carries the
 * previous values so the 8-second undo can put them back (FOLLOW_DEFAULT where the business had no choice of its own).
 */
export function changeRouting(actor: Actor, meta: Meta, input: { tenantId: string; patch: Partial<Record<Capability, string>>; reason: string; label?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ tenantId: Id, patch: z.record(z.string(), z.string().max(80)), reason: Reason }).parse(input);
    const t = await tenant(q, p.tenantId);
    for (const [cap, val] of Object.entries(p.patch)) if (!isValidChoice(cap, val) && !((CAPABILITIES as readonly string[]).includes(cap) && val === FOLLOW_DEFAULT)) refuse("Choose one of the listed sources.");
    const platform = platformDefault(await Reg.defaultRoute(q));
    const own: Partial<RouteChoices> = { ...((await Reg.getRoute(q, t.id)) ?? {}) };
    const cur = effectiveRoute(platform, own);
    const nextOwn: Partial<RouteChoices> = { ...own };
    for (const [k, v] of Object.entries(p.patch) as [Capability, string][]) { if (v === FOLLOW_DEFAULT) delete nextOwn[k]; else nextOwn[k] = v; }
    const next = effectiveRoute(platform, nextOwn);
    const changed = (Object.keys(p.patch) as Capability[]).filter((k) => own[k] !== nextOwn[k]);
    if (!changed.length) refuse("Choose a different source first.");
    await Reg.saveRoute(q, t.id, nextOwn as Record<string, string>);
    const shown = (k: Capability, o: Partial<RouteChoices>, r: RouteChoices) => (o[k] ? r[k] : `${FOLLOW_DEFAULT} (${r[k]})`);
    for (const k of changed) await log(q, meta, { action: "routing.changed", tenantId: t.id, reason: p.reason, field: LABELS[k][0], before: shown(k, own, cur), after: shown(k, nextOwn, next) });
    await publish(q, { type: "routing.changed", tenantId: t.id, payload: { capability: changed.join(","), providers: changed.map((k) => next[k]) } });
    return ok(input.label ?? `Routing changed for ${t.name}`, { previous: Object.fromEntries(changed.map((k) => [k, own[k] ?? FOLLOW_DEFAULT])) });
  });
}

/**
 * Changes the platform default route: what every business uses for a kind of data unless it has its own choice. Calls
 * and texts stay per business. Audited per capability (no business on the entry, since it applies to all of them).
 */
export function setDefaultRouting(actor: Actor, meta: Meta, input: { patch: Partial<Record<Capability, string>>; reason: string; label?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ patch: z.record(z.string(), z.string().max(80)), reason: Reason }).parse(input);
    for (const [cap, val] of Object.entries(p.patch)) {
      if (!(PLATFORM_CAPABILITIES as string[]).includes(cap) || !isValidChoice(cap, val)) refuse("Choose one of the listed sources.");
    }
    const saved = await Reg.defaultRoute(q);
    const cur = platformDefault(saved);
    const next: RouteChoices = { ...cur, ...(p.patch as Partial<RouteChoices>) };
    const changed = (Object.keys(p.patch) as Capability[]).filter((k) => next[k] !== cur[k]);
    if (!changed.length) refuse("Choose a different source first.");
    await Reg.saveDefaultRoute(q, { ...saved, ...Object.fromEntries(changed.map((k) => [k, next[k]])) }, actor.userId);
    for (const k of changed) await log(q, meta, { action: "routing.default_changed", reason: p.reason, field: LABELS[k][0], before: cur[k], after: next[k] });
    await publish(q, { type: "routing.changed", tenantId: null, payload: { capability: changed.join(","), providers: changed.map((k) => next[k]) } });
    return ok(input.label ?? "Platform default changed", { previous: Object.fromEntries(changed.map((k) => [k, cur[k]])) });
  });
}

/** Removes every business's own data choices so all of them follow the platform default. Each keeps its own calling. */
export function applyDefaultRouting(actor: Actor, meta: Meta, input: { reason: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const reason = Reason.parse(input.reason);
    const all = await Reg.routes(q);
    const rows = (await Dir.listTenants(q)).filter((t) => all.has(t.id));
    let moved = 0;
    for (const t of rows) {
      const own = all.get(t.id) ?? {};
      const keep: Record<string, string> = own.voice && isValidChoice("voice", own.voice) ? { voice: own.voice } : {};
      if (Object.keys(own).some((k) => k !== "voice")) moved++;
      await Reg.saveRoute(q, t.id, keep);
    }
    await log(q, meta, { action: "routing.default_applied", reason, field: "Routing", before: "Per business", after: FOLLOW_DEFAULT });
    await publish(q, { type: "routing.changed", tenantId: null, payload: { capability: PLATFORM_CAPABILITIES.join(","), providers: ["default"] } });
    return ok(moved ? `${moved} ${moved === 1 ? "business follows" : "businesses follow"} the platform default now` : "Every business already follows the platform default");
  });
}

/** Turns a platform routing switch on or off: automatic failover to the next provider, and the weekly rebalance. */
export function setRoutingRule(actor: Actor, meta: Meta, input: { rule: "failover" | "weekly"; on: boolean }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ rule: z.enum(["failover", "weekly"]), on: z.boolean() }).parse(input);
    const cur = (await q.query("select value from admin.platform_settings where key = 'routing_rules'")).rows[0]?.value ?? { failover: true, weekly: true };
    const next = { ...cur, [p.rule]: p.on };
    await q.query(`insert into admin.platform_settings(key, value, updated_by) values ('routing_rules', $1, $2)
      on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [next, actor.userId]);
    const name = p.rule === "failover" ? "Switch automatically" : "Check for savings every Monday";
    await log(q, meta, { action: "routing.rule_changed", reason: name, field: name, before: p.on ? "Off" : "On", after: p.on ? "On" : "Off" });
    return ok(`${name} ${p.on ? "on" : "off"}`);
  });
}
