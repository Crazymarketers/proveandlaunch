/** The owner's sales setup screens, as drawn: one saved section each. */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { publish } from "@/shared/events/outbox";
import { recordOptOut } from "@/modules/privacy/optouts";
import { Id, log, ok, read, refuse, run, type Meta, type Result, writable } from "./common";
import * as R from "./repo";
import { toE164 } from "./phone";

/** The owner's sales setup sections, as drawn. */
export const SECTIONS = ["outcomes", "campaigns", "listening", "signal", "enrichment", "email", "compliance", "review", "reports", "continuity"] as const;
/** A sales setup section. */
export type Section = (typeof SECTIONS)[number];
/** How each setup section is shown. */
export const SECTION_LABEL: Record<Section, string> = {
  outcomes: "Outcomes", campaigns: "Campaigns & knowledge", listening: "Listening", signal: "Signal rules", enrichment: "Enrichment", email: "Email & deliverability",
  compliance: "Compliance & opt-outs", review: "Human review", reports: "Reports", continuity: "Rep continuity",
};

const Scalar = z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()]);
const Value = z.union([Scalar, z.array(Scalar).max(100), z.array(z.record(z.string().max(40), Scalar)).max(50)]);
const Data = z.record(z.string().regex(/^[a-z][a-zA-Z0-9]{0,39}$/, "Unknown setting."), Value)
  .refine((d) => Object.keys(d).length <= 60, "Too many settings at once.");
const Save = z.object({ section: z.enum(SECTIONS, { message: "Unknown section." }), data: Data });

/** The saved setup, by section. */
export type Setup = Partial<Record<Section, Record<string, unknown>>>;

/** The owner's saved sales setup. */
export const getSetup = (actor: Actor) => read(actor, async (c) => (await R.getSetup(c.q, c.tenantId)) as Setup);

/** Owner only. Saves one section, audited with the names of the settings that changed. */
export function saveSetup(actor: Actor, meta: Meta, input: { section: Section; data: Record<string, unknown> }): Promise<Result<undefined>> {
  return run(actor, "business.settings", async (c) => {
    await writable(c);
    const s = Save.parse(input);
    const before = ((await R.getSetup(c.q, c.tenantId))[s.section] ?? {}) as Record<string, unknown>;
    const changed = Object.keys(s.data).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(s.data[k]));
    await R.saveSetupSection(c.q, c.tenantId, s.section, { ...before, ...s.data }, c.userId);
    await log(c, meta, { action: "sales_setup.saved", targetType: "sales_setup", targetId: s.section, label: `Changed ${SECTION_LABEL[s.section]}`, field: changed.join(", ") || "—" });
    await publish(c.q, { type: "settings.changed", payload: { fields: changed.map((k) => `${s.section}.${k}`) } });
    return ok(undefined, `${SECTION_LABEL[s.section]} saved`);
  });
}

const EMAIL_OR_DOMAIN = /^([^\s@]+@)?[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
/** A phone number goes on the list in international format, so calls and texts can be checked against it. */
const asPhone = (v: string) => (/^\+?[\d\s().-]{7,22}$/.test(v) ? toE164(v) : null);

/** The suppression list. */
export const suppressions = (actor: Actor) => read(actor, (c) => R.suppressions(c.q, c.tenantId));

/**
 * Adds an email or domain to this business's do-not-contact list. When the person asked not to be contacted (`optedOut`),
 * their email also goes on the shared opt-out list, so no business on ProveAndLaunch contacts them (Rulebook 2).
 */
export function addSuppression(actor: Actor, meta: Meta, input: { value: string; reason: string; optedOut?: boolean }): Promise<Result<undefined>> {
  return run(actor, "business.settings", async (c) => {
    const raw = String(input.value ?? "").trim().toLowerCase();
    const phone = asPhone(raw);
    const value = phone ?? raw;
    if (!phone && (!EMAIL_OR_DOMAIN.test(value) || value.length > 320)) refuse("Enter an email like name@company.com, a domain like company.com, or a phone number.", "value");
    const reason = String(input.reason ?? "").trim().slice(0, 200) || "Opted out";
    if (!(await R.addSuppression(c.q, c.tenantId, value, reason, c.userId))) refuse("That’s already on the list.", "value");
    const shared = input.optedOut && value.includes("@") ? await recordOptOut(c.q, { email: value, note: "Added to a do-not-contact list" })
      // As typed, not toE164's +1 guess, so a number without its country code blocks every country (migration 0084).
      : input.optedOut && phone ? await recordOptOut(c.q, { phone: raw, note: "Added to a do-not-contact list" }) : 0;
    if (shared) await publish(c.q, { type: "privacy.opted_out", payload: { source: "business", added: shared } });
    await log(c, meta, { action: "suppression.added", targetType: "suppression", targetId: value, label: `Added ${value} to the do-not-contact list`, after: input.optedOut && (value.includes("@") || phone) ? `${reason} · shared opt-out` : reason });
    return ok(undefined, `${value} will never be contacted`);
  });
}

/** Removes an entry from the suppression list (business.settings). */
export function removeSuppression(actor: Actor, meta: Meta, input: { id: string }): Promise<Result<undefined>> {
  return run(actor, "business.settings", async (c) => {
    const value = await R.removeSuppression(c.q, c.tenantId, Id("That entry no longer exists.").parse(input.id));
    if (!value) refuse("That entry no longer exists.");
    await log(c, meta, { action: "suppression.removed", targetType: "suppression", targetId: value!, label: `Removed ${value} from the do-not-contact list` });
    return ok(undefined, `${value} removed`);
  });
}

/** Owner only. The real numbers behind the setup screens: data quality, the review queue, signals and per-person activity. */
export function setupInsights(actor: Actor) {
  return run(actor, "business.settings", async (c) => {
    const since = new Date(Date.now() - 30 * 86400000);
    return ok({
      verification: await R.verificationCounts(c.q, c.tenantId),
      review: await R.unverifiedContacts(c.q, c.tenantId),
      signals: await R.companiesWithSignals(c.q, c.tenantId),
      activity: await R.activityByUser(c.q, c.tenantId, since),
    });
  });
}
