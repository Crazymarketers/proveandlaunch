/**
 * "Where we got your details" (finding IND-007, docs/industry/sales/RULES.md): under UK and EU GDPR Article 14, a person
 * whose details came from a data provider must be told where they came from at the latest at first contact. The first
 * email to such a person in the UK or EU carries a short notice with the business's privacy notice link; without that
 * link the email is refused. The business's own imported contacts and people outside the UK and EU are unchanged.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as S from "@/products/launch/sales";
import { demoMailboxReset, demoSent } from "@/platform/integrations/adapters/mock-mailbox";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { ukOrEu } from "@/shared/compliance/regions";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

const meta = { ip: "203.0.113.7", userAgent: "vitest" };
const ok = <T>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const FOOTER = "Acme Ltd · 1 High St, London\nNot interested? Reply “stop”.";

let t: string, owner: Actor, rep: Actor;

async function makeLead(email: string, source = "Apollo") {
  return withPlatform(PLATFORM_ACTOR, async (q) => {
    const tag = randomUUID().slice(0, 8);
    const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Acme','Software') returning id", [t, "co-" + tag])).rows[0].id;
    const ct = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, verified, source) values ($1,$2,$3,'Lee Park','Ops lead',$4,true,$5) returning id",
      [t, co, "p-" + tag, email, source])).rows[0].id;
    return (await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1,$2,$3,$4) returning id", [t, ct, co, rep.userId])).rows[0].id;
  });
}
const lastText = () => demoSent().at(-1)!.text;

beforeAll(async () => {
  t = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  ok(await S.saveSetup(owner, meta, { section: "email", data: { footer: FOOTER } }));
});

describe("UK and EU recipients", () => {
  it("tells a UK or EU address or number from others", () => {
    expect(ukOrEu({ email: "lee@acme.co.uk" })).toBe(true);
    expect(ukOrEu({ email: "anna@firma.de" })).toBe(true);
    expect(ukOrEu({ email: "x@thing.eu" })).toBe(true);
    expect(ukOrEu({ email: "lee@acme.com", phone: "+44 20 7946 0000" })).toBe(true);
    expect(ukOrEu({ email: "lee@acme.com", phone: "+33 1 23 45 67 89" })).toBe(true);
    expect(ukOrEu({ email: "lee@acme.com", phone: "+1 512 555 0100" })).toBe(false);
    expect(ukOrEu({ email: "ade@shop.com.ng" })).toBe(false);
    expect(ukOrEu({ email: null, phone: null })).toBe(false);
  });
});

describe("first email to a provider-sourced UK or EU contact", () => {
  it("is refused until the owner adds a privacy notice link", async () => {
    const lead = await makeLead(`lee.${randomUUID().slice(0, 6)}@acme.co.uk`);
    expect(await S.sendLeadEmail(rep, meta, { leadId: lead, subject: "Hi", body: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/privacy notice link/) });
    expect(await S.saveSetup(owner, meta, { section: "email", data: { footer: FOOTER, privacyUrl: "not a link" } })).toMatchObject({ ok: true });
    expect(await S.sendLeadEmail(rep, meta, { leadId: lead, subject: "Hi", body: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/privacy notice link/) });
  });

  it("then carries the notice once, on the first email only", async () => {
    ok(await S.saveSetup(owner, meta, { section: "email", data: { footer: FOOTER, privacyUrl: "https://acme.example/privacy" } }));
    demoMailboxReset();
    const lead = await makeLead(`anna.${randomUUID().slice(0, 6)}@firma.de`);
    ok(await S.sendLeadEmail(rep, meta, { leadId: lead, subject: "Hi", body: "Hello Anna" }));
    expect(lastText()).toContain(S.SOURCE_NOTICE);
    expect(lastText()).toContain("https://acme.example/privacy");
    expect(lastText().indexOf(S.SOURCE_NOTICE)).toBeGreaterThan(lastText().indexOf("Hello Anna"));
    ok(await S.sendLeadEmail(rep, meta, { leadId: lead, subject: "Following up", body: "Hello again" }));
    expect(lastText()).not.toContain(S.SOURCE_NOTICE);
  });

  it("isn't added for the business's own contacts or for people outside the UK and EU", async () => {
    demoMailboxReset();
    ok(await S.sendLeadEmail(rep, meta, { leadId: await makeLead(`own.${randomUUID().slice(0, 6)}@acme.co.uk`, "own"), subject: "Hi", body: "x" }));
    expect(lastText()).not.toContain(S.SOURCE_NOTICE);
    ok(await S.sendLeadEmail(rep, meta, { leadId: await makeLead(`us.${randomUUID().slice(0, 6)}@acme.com`), subject: "Hi", body: "x" }));
    expect(lastText()).not.toContain(S.SOURCE_NOTICE);
  });
});
