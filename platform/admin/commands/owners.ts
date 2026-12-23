/**
 * Console commands that set who owns a business and create a business by hand. Only platform staff assign owners.
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { canAssignRole, type Actor, type BusinessRole } from "@/platform/identity";
import { publish } from "@/shared/events/outbox";
import { hashToken, newToken } from "@/shared/security/crypto";
import { presetOverrides } from "@/platform/integrations/routing";
import { priceBook } from "../console";
import * as Dir from "@/platform/identity";
import { productList } from "@/platform/identity";
import { checkRunIntake } from "@/platform/identity";
import * as Ledger from "@/platform/billing";
import * as Reg from "@/platform/integrations/registry";
import { Id, type Meta, Reason, log, ok, refuse, run, tenant } from "./common";

/**
 * Makes another person the owner. Only platform staff assign owners (nobody changes their own role), and the
 * business name must be typed to confirm.
 */
export function changeOwner(actor: Actor, meta: Meta, input: { tenantId: string; newOwnerId: string; reason: string; typed: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, newOwnerId: z.string().uuid(), reason: Reason, typed: z.string() }).parse(input);
    const t = await tenant(q, p.tenantId);
    if (p.typed.trim() !== t.name) refuse(`Type “${t.name}” exactly to confirm.`);
    const u = (await Dir.getUser(q, p.newOwnerId)) ?? refuse("That person isn’t in this business any more.");
    const next = { id: u.id, name: u.name, role: u.role as BusinessRole, tenant_id: u.tenantId, status: u.status };
    // Super admins may act across businesses, so check the person is in *this* one.
    if (next.tenant_id !== t.id) refuse("That person isn’t in your business");
    const owners = await Dir.listOwners(q, t.id);
    const check = canAssignRole(actor, { userId: next.id, tenantId: next.tenant_id, currentRole: next.role }, "owner", owners.length);
    if (!check.ok) refuse(check.reason);
    if (next.status !== "active") refuse("Only someone who has accepted their invitation can become the owner.");
    if (next.role === "owner") return ok(`${next.name} is already an owner`);
    // The database clears services, parts and extra jobs with every role change, so nothing chosen for the old role returns.
    await Dir.setRole(q, next.id, "owner");
    for (const o of owners) await Dir.setRole(q, o.id, "sales");
    await log(q, meta, { action: "owner.changed", tenantId: t.id, reason: p.reason, field: "Owner", before: owners.map((o) => o.name).join(", ") || "—", after: next.name, targetType: "user", targetId: next.id,
      label: `${next.name} is now the owner of ${t.name}. Services, parts and extra jobs chosen for ${[next, ...owners].map((o) => o.name).join(" and ")} start over` });
    await publish(q, { type: "user.role_changed", tenantId: t.id, payload: { userId: next.id, from: next.role, to: "owner" } });
    for (const o of owners) await publish(q, { type: "user.role_changed", tenantId: t.id, payload: { userId: o.id, from: "owner", to: "sales" } });
    return ok(`${next.name} is now the owner of ${t.name}`);
  });
}

const NewBusiness = z.object({
  name: z.string().trim().min(1, "Add the business name.").max(200),
  // Empty, or a real web address. "company.com" is accepted and stored as https://company.com (QA review M7).
  website: z.string().trim().max(300).optional().default("").transform((w, ctx) => {
    if (!w) return "";
    const withScheme = /^https?:\/\//i.test(w) ? w : `https://${w}`;
    try {
      const u = new URL(withScheme);
      if (/\s/.test(w) || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname)) throw new Error("bad host");
      return u.origin + (u.pathname === "/" ? "" : u.pathname);
    } catch {
      ctx.addIssue({ code: "custom", message: "Enter the website, like company.com, or leave it empty." });
      return z.NEVER;
    }
  }),
  country: z.string().trim().min(1).max(80),
  industry: z.string().trim().max(120).optional().default(""),
  ownerName: z.string().trim().min(1, "Add the owner’s name.").max(200),
  ownerEmail: z.string().trim().toLowerCase().email("Add a work email, like name@company.com.").max(320),
  planKey: z.string().max(40),
  prove: z.boolean(), launch: z.boolean(), run: z.boolean(),
  // The texting add-on: only with Launch or Run (checked below).
  sms: z.boolean().optional().default(false),
  // Asked only when Run is on: the industry and the result the agents work towards.
  runIndustry: z.string().max(60).optional().default(""), runResult: z.string().max(80).optional().default(""),
  credits: z.number().int().min(0, "Enter the opening credits, or 0.").max(10_000_000),
  route: z.enum(["Standard", "Lowest cost", "Highest coverage"]),
}).refine((x) => x.prove || x.launch || x.run, { message: "Turn on at least one product." })
  .refine((x) => !x.sms || x.launch || x.run, { message: "SMS texts from Launch or Run. Turn one of those on too." })
  .refine((x) => !x.run || !Object.keys(checkRunIntake({ industry: x.runIndustry, result: x.runResult })).length, { message: "Choose the industry and the result for Run." });

/**
 * Creates a business and its owner from the console on a published plan, for businesses the platform signs up by
 * hand. Refuses an owner email that already has an account.
 */
export function createBusiness(actor: Actor, meta: Meta, input: z.input<typeof NewBusiness>) {
  return run(actor, "business.manage_all", async (q) => {
    const p = NewBusiness.parse(input);
    const pb = await priceBook(q);
    const plan = pb.plans.find((x) => x.key === p.planKey) ?? refuse("That plan isn’t available any more.");
    const slug = p.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "business";
    if (await Dir.tenantNameTaken(q, p.name)) refuse("A business with that name already exists.");
    if (await Dir.emailTaken(q, p.ownerEmail)) refuse("That email already has an account. Use a different one.");
    const planRow = await q.query<{ id: string }>("select id from admin.plans where key = $1 order by version desc limit 1", [plan.key]);
    const token = newToken();
    const t = await Dir.createTenantWithOwner(q, { name: p.name, slug: `${slug}-${randomBytes(3).toString("hex")}`, website: p.website || null, country: p.country,
      industry: p.industry || null, planKey: plan.key, planId: planRow.rows[0].id, seats: plan.seats, products: { prove: p.prove, launch: p.launch, run: p.run, sms: p.sms },
      runIntake: p.run ? { industry: p.runIndustry, result: p.runResult } : null,
      owner: { name: p.ownerName, email: p.ownerEmail }, inviteTokenHash: hashToken(token), invitedBy: actor.userId });
    if (p.credits) await Ledger.addEntry(q, { tenantId: t, delta: p.credits, reason: "Opening credits", kind: "opening", actorUserId: actor.userId });
    // Only what the preset changes is saved as the business's own choice; the rest follows the platform default.
    await Reg.saveRoute(q, t, presetOverrides(p.route));
    await log(q, meta, { action: "business.created", tenantId: t, reason: `${plan.name} plan · ${productList({ prove: p.prove, launch: p.launch, run: p.run, sms: p.sms })}`, field: "Status", before: "—", after: "Invited" });
    await publish(q, { type: "business.created", tenantId: t, payload: { businessId: t, name: p.name, planId: plan.key } });
    await publish(q, { type: "user.invited", tenantId: t, payload: { email: p.ownerEmail, role: "owner" } });
    // The invitation link is emailed by the notifications worker (Phase 2). The token never goes back to the browser.
    return ok(`${p.name} created`, { tenantId: t, name: p.name, owner: p.ownerName, credits: p.credits });
  });
}
