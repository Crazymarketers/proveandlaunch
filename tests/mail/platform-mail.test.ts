import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { randomUUID } from "node:crypto";
import { setCatalogHttp } from "@/platform/integrations/catalog";
import { setRuntimeClock } from "@/platform/integrations/runtime";
import * as W from "@/platform/integrations/webhooks";
import { mailDelivery, MailUnavailable, purgeMailLog } from "@/platform/integrations/mail";
import { eraseSubjects } from "@/platform/integrations/store";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { hashSubject } from "@/platform/privacy";
import { sendMail, setMailTransport, type Mail } from "@/shared/mail/mailer";
import { sendReceipt } from "@/platform/billing/receipts";
import { setMailWebhookSecret } from "@/platform/admin/commands";
import { syncProvider } from "@/platform/integrations/live";
import { encryptVault } from "@/shared/security/crypto";
import { withPlatform, withSystem, withTenant } from "@/shared/db/tenant";
import type { Actor } from "@/platform/identity/permissions";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../helpers/fixtures";
import { RESEND_SECRET, svix } from "../helpers/webhook";

/**
 * Platform email end to end: a send runs as a provider job and lands in the delivery log by fingerprint and domain only;
 * signed delivery events update it; bounces and complaints alert the super admin; businesses can't see any of it.
 */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
let calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
let answer: () => { status: number; body: unknown } = () => ({ status: 200, body: { id: "em_" + randomUUID() } });
const http: Http = async (url, init) => {
  calls.push({ url, body: JSON.parse(init.body ?? "{}"), headers: init.headers });
  const a = answer();
  return { status: a.status, headers: { get: () => null }, text: async () => JSON.stringify(a.body) };
};
let tenant: string, admin: Actor, owner: Actor;
const post = (body: unknown, id?: string, connectionToken?: string) => { const s = svix(body, { id }); return W.receiveWebhook({ providerKey: "Resend", connectionToken, raw: s.raw, headers: s.headers }); };
const event = (type: string, emailId: string, extra: Record<string, unknown> = {}, tags: Record<string, string> = { app: "proveandlaunch", category: "invite" }) =>
  ({ type, created_at: new Date().toISOString(), data: { email_id: emailId, to: ["someone@example.com"], tags, ...extra } });
const alerts = () => db<{ severity: string; summary: string; detail: { ref: string } }>("select severity, summary, detail from admin.security_alerts where kind = 'email_delivery' order by created_at");

async function sendInvite(to = `p${randomUUID().slice(0, 6)}@example.com`): Promise<string> {
  await sendMail({ to, template: "invite", tenantId: tenant, data: { inviter: "Ada", business: "Acme", url: "https://app.example.com/invite/t", days: 7 } });
  const [m] = await db<{ provider_message_id: string }>("select provider_message_id from integrations.mail_messages where recipient_hash = $1 order by created_at desc limit 1", [hashSubject("email", to)]);
  return m.provider_message_id;
}

beforeAll(async () => {
  process.env.RESEND_ADAPTER = "live";
  process.env.MAIL_FROM = "Prove and Launch <no-reply@mail.example.com>";
  setRuntimeClock({ sleep: async () => {} });
  setCatalogHttp(http);
  tenant = await makeTenant();
  owner = { userId: await makeUser(tenant, "owner"), tenantId: tenant, role: "owner" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await db(`insert into integrations.provider_keys(provider_id, prefix, last4, vault_ref) select id, 're_', 'kkkk', 'vault://providers/Resend/production' from integrations.providers where key = 'Resend'`);
  await db("insert into integrations.vault_secrets(ref, ciphertext) values ('vault://providers/Resend/production', $1)", [encryptVault("re_test_platform_key")]);
  await withPlatform({ userId: admin.userId }, (q) => W.setWebhookSecret(q, admin, "Resend", RESEND_SECRET));
});
afterAll(() => { delete process.env.RESEND_ADAPTER; delete process.env.MAIL_FROM; setCatalogHttp(); setRuntimeClock(); });
beforeEach(() => { calls = []; answer = () => ({ status: 200, body: { id: "em_" + randomUUID() } }); });

describe("sending platform email", () => {
  it("sends through the provider as a job and logs only a fingerprint and the domain", async () => {
    const to = "ada.lovelace@example.com";
    const id = await sendInvite(to);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.authorization).toBe("Bearer re_test_platform_key");
    expect(calls[0].body).toMatchObject({ from: "Prove and Launch <no-reply@mail.example.com>", to: [to] });
    const [row] = await db<Record<string, unknown>>("select * from integrations.mail_messages where provider_message_id = $1", [id]);
    expect(row).toMatchObject({ template: "invite", tenant_id: tenant, recipient_domain: "example.com", status: "sent", recipient_hash: hashSubject("email", to) });
    expect(JSON.stringify(row)).not.toContain("ada.lovelace");
    const [job] = await db<{ payload: unknown; operation: string }>("select payload, operation from integrations.jobs where provider_key = 'Resend' order by id desc limit 1");
    expect(job).toEqual({ operation: "sendEmail", payload: { template: "invite" } });
  });

  it("sends a retry of the same email with the same idempotency key", async () => {
    await sendMail({ to: "x@example.com", template: "signup_code", key: "signup:abc", data: { code: "111111", minutes: 10 } });
    await sendMail({ to: "x@example.com", template: "signup_code", key: "signup:abc", data: { code: "111111", minutes: 10 } });
    expect(calls.map((c) => c.headers["idempotency-key"])).toEqual(["signup:abc", "signup:abc"]);
  });

  it("refuses to send without a sender address, and logs a failure when the provider refuses", async () => {
    const from = process.env.MAIL_FROM;
    delete process.env.MAIL_FROM;
    await expect(sendMail({ to: "y@example.com", template: "signup_code", data: { code: "1", minutes: 1 } })).rejects.toBeInstanceOf(MailUnavailable);
    process.env.MAIL_FROM = from;
    expect(calls).toHaveLength(0);
    answer = () => ({ status: 422, body: { name: "validation_error", message: "bad" } });
    await expect(sendMail({ to: "z@example.com", template: "signup_code", data: { code: "1", minutes: 1 } })).rejects.toThrow(/Resend answered 422/);
    const [row] = await db<{ status: string; error: string }>("select status, error from integrations.mail_messages where recipient_hash = $1", [hashSubject("email", "z@example.com")]);
    expect(row).toEqual({ status: "failed", error: "bad_request" });
  });

  it("refuses free text, unknown templates and more than one recipient", async () => {
    await expect(sendMail({ to: "a@example.com", template: "sales_email", data: {} } as never)).rejects.toThrow(/Unknown email template/);
    await expect(sendMail({ to: "a@example.com, b@example.com", template: "signup_code", data: { code: "1", minutes: 1 } })).rejects.toThrow(/doesn't look right/);
    await expect(sendMail({ to: "a@example.com\r\nBcc: b@example.com", template: "signup_code", data: { code: "1", minutes: 1 } })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("delivery events", () => {
  it("records a hard bounce, alerts the super admin once a day per kind of email, and ignores a redelivery", async () => {
    const id = await sendInvite();
    const before = (await alerts()).length;
    const eid = "msg_" + randomUUID();
    expect(await post(event("email.bounced", id, { bounce: { type: "Permanent", subType: "General" } }), eid)).toEqual({ status: 200, outcome: "published" });
    expect(await post(event("email.bounced", id, { bounce: { type: "Permanent", subType: "General" } }), eid)).toEqual({ status: 200, outcome: "duplicate" });
    const [m] = await db<{ status: string }>("select status from integrations.mail_messages where provider_message_id = $1", [id]);
    expect(m.status).toBe("bounced");
    const after = await alerts();
    expect(after.length).toBe(before + 1);
    expect(after.at(-1)).toMatchObject({ severity: "medium", summary: "An invitation email bounced (example.com)" });
    // Another invitation bouncing the same day doesn't add a second alert.
    const id2 = await sendInvite();
    await post(event("email.bounced", id2, { bounce: { type: "Permanent", subType: "General" } }));
    expect((await alerts()).length).toBe(before + 1);
  });

  it("raises a high alert for a spam complaint, and a late delivered event doesn't undo it", async () => {
    const id = await sendInvite();
    await db("delete from admin.security_alerts where kind = 'email_delivery' and detail->>'ref' like 'complained:%'");
    await post(event("email.complained", id));
    await post(event("email.delivered", id));
    const [m] = await db<{ status: string }>("select status from integrations.mail_messages where provider_message_id = $1", [id]);
    expect(m.status).toBe("complained");
    expect((await alerts()).filter((a) => a.detail.ref.startsWith("complained:")).map((a) => a.severity)).toEqual(["high"]);
  });

  it("only logs a temporary bounce, and never alerts by email about an alert email that bounced", async () => {
    const id = await sendInvite();
    const before = (await alerts()).length;
    await post(event("email.bounced", id, { bounce: { type: "Temporary", subType: "MailboxFull" } }));
    expect((await db<{ status: string }>("select status from integrations.mail_messages where provider_message_id = $1", [id]))[0].status).toBe("delayed");
    await sendMail({ to: "admin@example.com", template: "security_alert", data: { severity: "high", kind: "alert", title: "x", business: null, url: "https://app.example.com/console/security/1" } });
    const [a] = await db<{ provider_message_id: string }>("select provider_message_id from integrations.mail_messages where template = 'security_alert' order by created_at desc limit 1");
    await post(event("email.bounced", a.provider_message_id, { bounce: { type: "Permanent" } }, { app: "proveandlaunch", category: "security_alert" }));
    expect((await alerts()).length).toBe(before);
    expect(await db("select 1 from integrations.mail_events where event_type = 'bounced' and template = 'security_alert'")).toHaveLength(1);
  });

  it("ignores events for email another product sent from the same account", async () => {
    const n = (await db("select 1 from integrations.mail_events")).length;
    expect(await post(event("email.bounced", "em_not_ours", { bounce: { type: "Permanent" } }, { category: "welcome" }))).toEqual({ status: 200, outcome: "ignored" });
    expect((await db("select 1 from integrations.mail_events")).length).toBe(n);
  });

  it("refuses a bad signature, and has no per-business address", async () => {
    const s = svix(event("email.bounced", "em_x"));
    s.headers.set("svix-signature", "v1," + Buffer.alloc(32).toString("base64"));
    expect((await W.receiveWebhook({ providerKey: "Resend", raw: s.raw, headers: s.headers })).status).toBe(401);
    expect((await post(event("email.bounced", "em_x"), undefined, "some-token")).status).toBe(404);
  });
});

describe("who can see it", () => {
  it("a business can't read or write the delivery log", async () => {
    await sendInvite();
    const seen = await withTenant({ tenantId: tenant, userId: owner.userId, role: "owner" }, async (q) => ({
      m: (await q.query("select 1 from integrations.mail_messages")).rowCount, e: (await q.query("select 1 from integrations.mail_events")).rowCount,
    }));
    expect(seen).toEqual({ m: 0, e: 0 });
    await expect(withTenant({ tenantId: tenant, userId: owner.userId, role: "owner" }, (q) =>
      q.query("insert into integrations.mail_messages(provider_key, template, tenant_id, recipient_hash, recipient_domain, status) values ('Resend','invite',$1,'h','example.com','sent')", [tenant]))).rejects.toThrow();
  });

  it("the console summary has counts and problems with domains, never addresses", async () => {
    const d = await withPlatform({ userId: admin.userId }, (q) => mailDelivery(q, 7));
    expect(d.switchedOn).toBe(true);
    expect(d.senderSet).toBe(true);
    expect(d.counts.sent).toBeGreaterThan(0);
    expect(d.counts.bounced).toBeGreaterThan(0);
    expect(d.problems.some((p) => p.event === "complained")).toBe(true);
    expect(JSON.stringify(d)).not.toMatch(/@/);
  });

  it("a deletion request removes the person's rows, and old rows are purged", async () => {
    const to = "erase.me@example.com";
    await sendInvite(to);
    await withPlatform(PLATFORM_ACTOR, (q) => eraseSubjects(q, [hashSubject("email", to)]));
    expect(await db("select 1 from integrations.mail_messages where recipient_hash = $1", [hashSubject("email", to)])).toHaveLength(0);
    await db("update integrations.mail_messages set created_at = now() - interval '200 days' where recipient_domain = 'example.com' and template = 'signup_code'");
    expect(await withPlatform(PLATFORM_ACTOR, (q) => purgeMailLog(q))).toBeGreaterThan(0);
  });
});

describe("console set-up", () => {
  const meta = { ip: "127.0.0.1", userAgent: "test" };
  it("only the super admin saves the delivery-event secret; it's checked, encrypted and audited by its last four", async () => {
    await expect(setMailWebhookSecret(owner, meta, { secret: RESEND_SECRET })).rejects.toThrow();
    expect(await setMailWebhookSecret(admin, meta, { secret: "not-a-secret" })).toMatchObject({ ok: false });
    expect(await setMailWebhookSecret(admin, meta, { secret: RESEND_SECRET })).toMatchObject({ ok: true });
    const [v] = await db<{ ciphertext: string }>("select ciphertext from integrations.vault_secrets where ref = 'vault://webhook/Resend'");
    expect(v.ciphertext).not.toContain(RESEND_SECRET.slice(6, 20));
    const [a] = await db<{ metadata: Record<string, unknown> }>("select metadata from platform.audit_log where action = 'integration.webhook_secret_set' and target_id = 'Resend' order by id desc limit 1");
    expect(a.metadata).toEqual({ last4: RESEND_SECRET.slice(-4) });
  });

  it("a sync doesn't call the provider: there are no credits to read", async () => {
    expect(await syncProvider("Resend")).toEqual({ ok: true, balanceLabel: "No credits · key checked on each send" });
    expect(calls).toHaveLength(0);
  });
});

describe("billing receipts", () => {
  it("each owner gets one receipt per paid invoice, keyed so a retry never sends it twice", async () => {
    const got: Mail[] = [];
    setMailTransport(async (m) => { got.push(m); });
    try {
      const second = await makeUser(tenant, "owner");
      await makeUser(tenant, "sales");
      const e = { id: 1, type: "billing.invoice_paid" as const, tenantId: tenant, actorUserId: null, occurredAt: new Date(),
        payload: { businessId: tenant, invoiceId: "in_123", number: "INV-1", amountCents: 4900, currency: "usd", paidAt: new Date().toISOString(), hostedUrl: "https://invoice.example.com/i/1" } };
      expect(await withSystem(tenant, (q) => sendReceipt(q, e))).toBe(2);
      expect(got.map((m) => m.template)).toEqual(["billing_receipt", "billing_receipt"]);
      expect(got.map((m) => m.key).sort()).toEqual([`receipt:in_123:${owner.userId}`, `receipt:in_123:${second}`].sort());
      expect(got[0].text).toContain("$49.00");
    } finally { setMailTransport(null); }
  });
});

