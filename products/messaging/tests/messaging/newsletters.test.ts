import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { mockBulkEmails } from "@/platform/integrations/adapters/mock-bulk-email";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, STAFF_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * BetaSMS spec phase 5b (migration 0102): email newsletters with open rates. Who may (senders, isolation, who sees a
 * newsletter) first, then that nobody sends without paying, the job (opt-outs, provider refusal), and the public links
 * (open, click to the stored link only, unsubscribe onto the business's opt-out list).
 */

const meta = { ip: "203.0.113.98", userAgent: "vitest newsletters" };
const SMS = { prove: false, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const addr = (tag = "") => `p${Math.floor(Math.random() * 1e9)}${tag}@example.org`;
const tokenOf = (to: string) => { const m = [...mockBulkEmails.values()].find((e) => e.to === to); return m ? m.listUnsubscribe.split("/").pop()! : null; };

let t: string, other: string, owner: Actor, lead: Actor, member: Actor, member2: Actor, otherOwner: Actor, admin: Actor, sender: string;
const person = async (tenant: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS });

beforeAll(async () => {
  t = await makeTenant("Mail Ltd"); other = await makeTenant("Other Mail Ltd");
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = await person(t, "owner"); lead = await person(t, "marketing_lead"); member = await person(t, "marketing_member"); member2 = await person(t, "marketing_member");
  otherOwner = await person(other, "owner");
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await asOwner("insert into messaging.sms_allowances(tenant_id, user_id, kind, set_by) values ($1, $2, 'unlimited', $3)", [t, member.userId, owner.userId]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 1000, 'test top-up', 'purchase', null)", [t]);
  ok(await M.setEmailPrice(admin, meta, { credits: 0.5 }));
  sender = ok(await M.askEmailSender(owner, meta, { fromName: "Mail Ltd", fromEmail: "News@Mail.example", postalAddress: "1 Broad Street, Lagos" })).id;
});

describe("email senders: who may", () => {
  it("lets the business only ask; the super admin decides", async () => {
    expect((await M.myEmailSenders(member))[0]).toMatchObject({ fromEmail: "news@mail.example", status: "pending" });
    await expect(M.askEmailSender(member, meta, { fromName: "x", fromEmail: "a@b.example", postalAddress: "1 Broad Street, Lagos" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("update messaging.email_senders set status = 'approved' where id = $1", [sender]))).rejects.toThrow();
    await expect(M.decideEmailSender(owner, meta, { id: sender, approve: true })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await M.myEmailSenders(otherOwner)).map((s) => s.id)).not.toContain(sender);
  });

  it("won't make a newsletter from an address that isn't approved", async () => {
    const r = await M.createNewsletter(member, meta, { name: "x", senderId: sender, subject: "Hi", body: "Hello", emails: [addr()], consent: true });
    expect(r.ok).toBe(false);
    ok(await M.decideEmailSender(admin, meta, { id: sender, approve: true }, async (d) => ({ domain: d, spf: "v=spf1 -all", dmarc: "v=DMARC1; p=none", mx: [], error: null })));
  });
});

describe("the email itself", () => {
  it("escapes everything a business wrote and tracks only the links it wrote", () => {
    const links = M.newsletterLinks("See https://shop.example/sale. And <script>alert(1)</script> **now** http://u:p@evil.example/");
    expect(links).toEqual(["https://shop.example/sale"]);
    const { html, text } = M.renderNewsletter({ subject: "S", preheader: null, body: "# Sale\n\nSee https://shop.example/sale. <img src=x onerror=1> **now**", fromName: "A&B",
      postalAddress: "1 Road", links, clickUrl: (n) => `https://app.example/c/${n}`, openUrl: "https://app.example/o", unsubscribeUrl: "https://app.example/u" });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x");
    expect(html).toContain('href="https://app.example/c/0"');
    expect(html).toContain("<strong>now</strong>");
    expect(html).toContain("A&amp;B");
    expect(text).toContain("Unsubscribe: https://app.example/u");
  });
});

describe("newsletters", () => {
  let nl: string;
  const people = [addr(), addr(), addr("+fail")];

  it("makes a draft only the maker and the SMS managers see, with consent and clean addresses", async () => {
    nl = ok(await M.createNewsletter(member, meta, { name: "December", senderId: sender, subject: "Our December sale", preheader: "Up to 30% off",
      body: "# December sale\n\nEverything is cheaper this week: https://shop.example/sale", emails: [...people, people[0].toUpperCase(), "not an email"], consent: true })).id;
    expect((await M.myNewsletters(owner)).map((n) => n.id)).toContain(nl);
    expect((await M.myNewsletters(lead)).map((n) => n.id)).toContain(nl);
    expect((await M.myNewsletters(member2)).map((n) => n.id)).not.toContain(nl);
    expect(await M.getNewsletter(otherOwner, nl)).toBeNull();
    expect((await M.getNewsletter(member, nl))!.recipients).toBe(3);
    expect((await M.createNewsletter(member, meta, { name: "x", senderId: sender, subject: "s", body: "b", emails: [addr()], consent: false })).ok).toBe(false);
    // Staff can't read a business's newsletters outside a support session.
    expect((await withPlatform(STAFF_ACTOR, async (q) => (await q.query("select 1 from messaging.newsletters where id = $1", [nl])).rows)).length).toBe(0);
  });

  it("never lets a business send without paying, change the count or read tokens", async () => {
    const asMember = (sql: string, a: unknown[] = []) => withTenant({ tenantId: t, userId: member.userId, role: "marketing_member" }, (q) => q.query(sql, a));
    await expect(asMember("update messaging.newsletters set status = 'sending' where id = $1", [nl])).rejects.toThrow();
    await expect(asMember("update messaging.newsletters set recipients = 1 where id = $1", [nl])).rejects.toThrow();
    await expect(asMember("select token_hash from messaging.newsletter_recipients limit 1")).rejects.toThrow();
    await expect(asMember("delete from messaging.newsletter_recipients where newsletter_id = $1", [nl])).rejects.toThrow();
    await expect(withTenant({ tenantId: t, userId: member2.userId, role: "marketing_member" }, (q) => q.query("select messaging.start_newsletter($1)", [nl]))).rejects.toThrow(/not found/);
  });

  it("shows the cost, then charges it once", async () => {
    expect(await M.newsletterCost(member, nl)).toMatchObject({ addresses: 3, priceUcr: 500_000, totalCredits: 2 });
    expect(ok(await M.startNewsletter(member, meta, { id: nl })).credits).toBe(2);
    expect((await M.startNewsletter(member, meta, { id: nl })).ok).toBe(false);
    expect((await db("select 1 from billing.credit_ledger where tenant_id = $1 and op = 'sms_email'", [t])).length).toBe(1);
    await expect(withTenant({ tenantId: t, userId: member.userId, role: "marketing_member" }, (q) => q.query("insert into messaging.newsletter_recipients(newsletter_id, tenant_id, email) values ($1, $2, 'late@example.org')", [nl, t]))).rejects.toThrow();
  });

  it("sends through the bulk email port, with an unsubscribe header and postal address, and finishes", async () => {
    const r = await M.runNewsletters();
    expect(r.sent).toBeGreaterThanOrEqual(2);
    expect(r.failed).toBeGreaterThanOrEqual(1);
    const e = [...mockBulkEmails.values()].find((x) => x.to === people[0])!;
    expect(e.from).toBe("news@mail.example");
    expect(e.listUnsubscribe).toMatch(/\/api\/nl\/u\/[A-Za-z0-9_-]{43}$/);
    expect(e.html).toContain("1 Broad Street, Lagos");
    const n = (await M.getNewsletter(member, nl))!;
    expect(n.status).toBe("done");
    expect(n.counts).toMatchObject({ sent: 2, failed: 1 });
  });

  it("counts opens and clicks, sends clicks only to stored links, and unsubscribes onto the opt-out list", async () => {
    const tok = tokenOf(people[0])!;
    expect((await M.newsletterEvent(tok, "open")).found).toBe(true);
    expect((await M.newsletterEvent(tok, "click", 0)).link).toBe("https://shop.example/sale");
    expect((await M.newsletterEvent(tok, "click", 7)).link).toBeNull();
    expect((await M.newsletterEvent("x".repeat(43), "open")).found).toBe(false);
    const tok2 = tokenOf(people[1])!;
    await M.newsletterEvent(tok2, "unsubscribe");
    const n = (await M.getNewsletter(member, nl))!;
    expect(n.counts).toMatchObject({ opened: 1, clicked: 1, unsubscribed: 1 });
    // "Use again" leaves out the person who unsubscribed (and the one that failed stays).
    const copy = ok(await M.copyNewsletter(member, meta, { id: nl }));
    const c = (await M.getNewsletter(member, copy.id))!;
    expect(c.rows.map((r) => r.email)).not.toContain(people[1]);
    expect(c.rows.map((r) => r.email)).toContain(people[0]);
  });

  it("stops sending for a business with email switched off", async () => {
    const id = ok(await M.createNewsletter(owner, meta, { name: "Off", senderId: sender, subject: "s", body: "b", emails: [addr()], consent: true })).id;
    ok(await M.startNewsletter(owner, meta, { id }));
    await asOwner("insert into messaging.business_features(tenant_id, off, updated_by) values ($1, '{email}', $1) on conflict (tenant_id) do update set off = '{email}'", [t]);
    try {
      await M.runNewsletters();
      expect((await M.getNewsletter(owner, id))!.counts.waiting).toBe(1);
      expect((await M.createNewsletter(owner, meta, { name: "Off 2", senderId: sender, subject: "s", body: "b", emails: [addr()], consent: true })).ok).toBe(false);
    } finally {
      await asOwner("update messaging.business_features set off = '{}' where tenant_id = $1", [t]);
    }
  });

  it("stops another spelling of an unsubscribed mailbox, and keeps one per mailbox (S-307)", async () => {
    const base = `jane.doe${Math.floor(Math.random() * 1e9)}`;
    const id = ok(await M.createNewsletter(owner, meta, { name: "Gmail", senderId: sender, subject: "s", body: "b", emails: [`${base}@gmail.com`, `${base.replace(".", "")}+x@googlemail.com`], consent: true }));
    expect(id.added).toBe(1);
    ok(await M.startNewsletter(owner, meta, { id: id.id }));
    await M.runNewsletters();
    await M.newsletterEvent(tokenOf(`${base}@gmail.com`)!, "unsubscribe");
    const again = await M.createNewsletter(owner, meta, { name: "Gmail 2", senderId: sender, subject: "s", body: "b", emails: [`${base.replace(".", "")}+promo@googlemail.com`], consent: true });
    expect(again.ok).toBe(false);
  });

  it("gives each address the same link token every time, stored before the provider is asked (S-306)", async () => {
    const { newsletterToken, hashToken } = await import("@/shared/security/crypto");
    expect(newsletterToken("42")).toBe(newsletterToken("42"));
    expect(newsletterToken("42")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [row] = await asOwner<{ id: string; h: string }>("select id::text, token_hash h from messaging.newsletter_recipients where email = $1", [people[0]]);
    expect(row.h).toBe(hashToken(newsletterToken(row.id)));
  });

  it("keeps the subject and From name to one plain line (S-309)", async () => {
    expect((await M.createNewsletter(owner, meta, { name: "x", senderId: sender, subject: "Hi\r\nBcc: x@y.example", body: "b", emails: [addr()], consent: true })).ok).toBe(false);
    expect((await M.askEmailSender(owner, meta, { fromName: "Bank <help@bank.example>", fromEmail: "a@mail.example", postalAddress: "1 Broad Street, Lagos" })).ok).toBe(false);
  });

  it("keeps the job's functions to the scheduled job", async () => {
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.claim_newsletter_emails(1)"))).rejects.toThrow(/scheduled job/);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select * from messaging.newsletter_event(repeat('a', 64), 'open', 0)"))).rejects.toThrow();
  });
});
