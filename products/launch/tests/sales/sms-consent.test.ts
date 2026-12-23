/**
 * Text consent records (finding IND-004, docs/industry/sales/RULES.md): a business must be able to show how and when a
 * person agreed to texts, and what they agreed to. Until now only the time and who recorded it were kept.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };

let t: string, rep: Actor, leadId: string;

beforeAll(async () => {
  await seedPriceBook();
  t = await makeTenant(`Consent ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100, 'seed', 'opening')", [t]);
  await db("insert into billing.accounts(tenant_id) values ($1)", [t]);
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  const co = ok(await S.searchCompanies(rep, { industry: "Dental clinics" }))[0];
  leadId = ok(await S.createLead(rep, meta, { contactId: ok(await S.companyDetail(rep, co.id))!.people[0].id })).leadId;
});

describe("text consent record", () => {
  it("lists the ways a person can agree, in plain words", () => {
    expect(S.CONSENT_HOW).toEqual(["call", "text_reply", "email", "web_form", "in_writing"]);
    expect(S.CONSENT_HOW_LABEL.text_reply).toBe("Replied to a text");
  });

  it("needs to know how they agreed", async () => {
    expect(await S.recordSmsConsent(rep, meta, { leadId, consent: true } as never)).toEqual({ ok: false, error: "Say how they agreed to texts.", field: "how" });
  });

  it("keeps how, when, who and what they agreed to, and audits how", async () => {
    ok(await S.recordSmsConsent(rep, meta, { leadId, consent: true, how: "call", words: "Yes, text me the times" }));
    const [r] = await db<{ how: string; words: string; at: Date; by: string }>("select sms_consent_how how, sms_consent_words words, sms_consent_at at, sms_consent_by by from sales.leads where id = $1", [leadId]);
    expect(r).toMatchObject({ how: "call", words: "Yes, text me the times", by: rep.userId });
    expect(r.at).toBeInstanceOf(Date);
    const [a] = await db<{ metadata: Record<string, unknown> }>("select metadata from platform.audit_log where tenant_id = $1 and action = 'lead.sms_consent_recorded'", [t]);
    expect(JSON.stringify(a.metadata)).toContain("On a call");
    const d = ok(await S.leadDetail(rep, leadId))!;
    expect(d.activity[0].notes).toBe("Agreed to receive texts (On a call): “Yes, text me the times”");
  });

  it("clears all of it when consent is withdrawn", async () => {
    ok(await S.recordSmsConsent(rep, meta, { leadId, consent: false }));
    const [r] = await db("select sms_consent_how how, sms_consent_words words, sms_consent_at at from sales.leads where id = $1", [leadId]);
    expect(r).toEqual({ how: null, words: null, at: null });
  });

  it("keeps the wording short", async () => {
    expect(await S.recordSmsConsent(rep, meta, { leadId, consent: true, how: "web_form", words: "x".repeat(501) })).toMatchObject({ ok: false, field: "words" });
  });
});
