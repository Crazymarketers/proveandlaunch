/**
 * Rep continuity: moving one rep's open leads to another (when someone leaves, goes on leave or changes territory),
 * with a 30-day undo. Owner only; every move is audited.
 */

import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { listPeople, userNames } from "@/modules/identity/directory";
import { publish } from "@/shared/events/outbox";
import { Id, log, ok, refuse, run, type Meta, type Result } from "./common";
import * as R from "./repo";

/** Reasons as drawn on the continuity screen. */
export const TRANSFER_REASONS = ["resigned", "immediate", "leave", "territory"] as const;
/** How each transfer reason is shown. */
export const REASON_LABEL: Record<(typeof TRANSFER_REASONS)[number], string> = {
  resigned: "Resigned · working notice", immediate: "Leaving today (immediate)", leave: "Extended leave · temporary cover", territory: "Territory or role change",
};
/** How long a transfer can be undone. */
export const UNDO_DAYS = 30;

const Transfer = z.object({
  from: Id("Pick who is leaving or moving."),
  to: Id("Pick who gets everything."),
  reason: z.enum(TRANSFER_REASONS, { message: "Pick a reason." }),
  lastDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date.").optional().or(z.literal("").transform(() => undefined)),
});

/** Owner only. Hands every open lead one person holds to someone else, audited and undoable for 30 days. */
export function transferBook(actor: Actor, meta: Meta, input: { from: string; to: string; reason: string; lastDay?: string }): Promise<Result<{ transferId: string; count: number }>> {
  return run(actor, "team.manage", async (c) => {
    const t = Transfer.parse(input);
    if (t.from === t.to) refuse("Pick someone else to take over.", "to");
    const sellers = (await listPeople(c.q, c.tenantId)).filter((u) => u.status === "active" && (u.role === "owner" || u.role === "sales"));
    const to = sellers.find((u) => u.id === t.to);
    if (!to) refuse("Pick someone on your team.", "to");
    const names = await userNames(c.q, [t.from]);
    if (!names.has(t.from)) refuse("Pick someone on your team.", "from");
    const r = await R.transferOpenLeads(c.q, c.tenantId, { from: t.from, to: t.to, reason: t.reason, lastDay: t.lastDay ?? null, by: c.userId });
    if (!r.count) refuse(`${names.get(t.from)} has no open leads to hand over.`, "from");
    await log(c, meta, { action: "leads.transferred", targetType: "user", targetId: t.from, label: `Gave ${names.get(t.from)}’s ${r.count} open leads to ${to!.name}`,
      field: "Owner", before: names.get(t.from)!, after: to!.name });
    await publish(c.q, { type: "leads.transferred", payload: { transferId: r.id, from: t.from, to: t.to, count: r.count } });
    return ok({ transferId: r.id, count: r.count }, `${r.count} open ${r.count === 1 ? "lead" : "leads"} now belong to ${to!.name}`);
  });
}

/** Owner only. Within 30 days, moves back the leads the new owner still holds. */
export function undoTransfer(actor: Actor, meta: Meta, input: { id: string }): Promise<Result<{ count: number }>> {
  return run(actor, "team.manage", async (c) => {
    const t = await R.getTransfer(c.q, c.tenantId, Id("That handover no longer exists.").parse(input.id));
    if (!t) refuse("That handover no longer exists.");
    if (t!.undoneAt) refuse("That handover was already undone.");
    if (Date.now() - +t!.createdAt > UNDO_DAYS * 86400000) refuse(`Handovers can only be undone for ${UNDO_DAYS} days.`);
    const back = (await listPeople(c.q, c.tenantId)).find((u) => u.id === t!.fromUser && u.status === "active" && (u.role === "owner" || u.role === "sales"));
    if (!back) refuse("That person is no longer on the team, so their leads stay where they are.");
    const n = await R.undoTransfer(c.q, c.tenantId, t!);
    await log(c, meta, { action: "leads.transfer_undone", targetType: "user", targetId: t!.fromUser, label: `Gave ${n} leads back to ${back!.name}`, field: "Owner", after: back!.name });
    await publish(c.q, { type: "leads.transfer_undone", payload: { transferId: t!.id, count: n } });
    return ok({ count: n }, `${n} ${n === 1 ? "lead is" : "leads are"} back with ${back!.name}`);
  });
}

/** Owner only. Who holds how many open leads, and recent handovers. */
export function continuity(actor: Actor) {
  return run(actor, "team.manage", async (c) => {
    const people = (await listPeople(c.q, c.tenantId)).filter((u) => u.status === "active" && (u.role === "owner" || u.role === "sales"));
    const leads = await R.leads(c.q, c.tenantId, null, 5000);
    const open = leads.filter((l) => l.stage !== "won" && l.stage !== "lost");
    const history = await R.transfers(c.q, c.tenantId);
    const holders = [...new Set([...people.map((p) => p.id), ...open.map((l) => l.ownerId), ...history.flatMap((h) => [h.fromUser, h.toUser])])];
    const names = await userNames(c.q, holders);
    return ok({
      people: holders.map((id) => {
        const mine = open.filter((l) => l.ownerId === id);
        return { id, name: names.get(id) ?? "Former member", active: people.some((p) => p.id === id), open: mine.length, accounts: new Set(mine.map((l) => l.companyId)).size,
          valueCents: mine.reduce((a, l) => a + l.valueCents, 0) };
      }).filter((p) => p.active || p.open > 0),
      history: history.map((h) => ({ ...h, from: names.get(h.fromUser) ?? "Former member", to: names.get(h.toUser) ?? "Former member",
        canUndo: !h.undoneAt && Date.now() - +h.createdAt <= UNDO_DAYS * 86400000 })),
    });
  });
}
