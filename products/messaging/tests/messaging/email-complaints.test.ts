import { describe, it, expect, beforeAll } from "vitest";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Email rules before newsletters go out at scale (finding IND-017, migration 0118): a From address needs SPF and DMARC
 * on its domain before it is approved, and spam complaints warn the business at 0.1% and pause its newsletters at 0.3%
 * until the super admin lifts the pause.
 */

const meta = { ip: "203.0.113.99", userAgent: "vitest email complaints" };
const SMS = { prove: false, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const addr = () => `c${Math.floor(Math.random() * 1e9)}@example.org`;
const dnsWith = (spf: string | null, dmarc: string | null) => async (d: string) => ({ domain: d, spf, dmarc, mx: [], error: null });

let t: string, owner: Actor, admin: Actor, sender: string;

beforeAll(async () => {
  t = await makeTenant("Complaints Ltd");
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 1000, 'test top-up', 'purchase', null)", [t]);
  ok(await M.setEmailPrice(admin, meta, { credits: 0.5 }));
  sender = ok(await M.askEmailSender(owner, meta, { fromName: "Complaints Ltd", fromEmail: "news@complaints.example", postalAddress: "2 Marina Road, Lagos" })).id;
});

describe("approving a From address", () => {
  it("needs SPF and DMARC on the From domain", async () => {
    const noDmarc = await M.decideEmailSender(admin, meta, { id: sender, approve: true }, dnsWith("v=spf1 -all", null));
    expect(noDmarc).toMatchObject({ ok: false, error: expect.stringMatching(/complaints\.example has no DMARC record/) });
    const neither = await M.decideEmailSender(admin, meta, { id: sender, approve: true }, dnsWith(null, null));
    expect(neither).toMatchObject({ ok: false, error: expect.stringMatching(/no SPF or DMARC record/) });
    expect((await M.decideEmailSender(admin, meta, { id: sender, approve: true }, async (d) => ({ domain: d, spf: null, dmarc: null, mx: [], error: "We couldn’t read this domain’s DNS just now. Try again in a minute." }))).ok).toBe(false);
    expect((await M.myEmailSenders(owner))[0].status).toBe("pending");
    // Refusing needs no DNS.
    await expect(M.decideEmailSender(owner, meta, { id: sender, approve: true }, dnsWith("v=spf1 -all", "v=DMARC1; p=none"))).rejects.toBeInstanceOf(ForbiddenError);
    ok(await M.decideEmailSender(admin, meta, { id: sender, approve: true }, dnsWith("v=spf1 -all", "v=DMARC1; p=none")));
    const [a] = await db<{ metadata: Record<string, unknown> }>("select metadata from platform.audit_log where action = 'sms.email_sender_approved' and target_id = $1", [sender]);
    expect(a.metadata).toMatchObject({ spf: true, dmarc: true });
  });
});

describe("spam complaints", () => {
  it("sets the warning and stop lines where the mailbox providers do", () => {
    expect(M.complaintLevel(10_000, 0)).toBe("ok");
    expect(M.complaintLevel(10_000, 5)).toBe("ok");
    expect(M.complaintLevel(10_000, 10)).toBe("warn");
    expect(M.complaintLevel(10_000, 30)).toBe("stop");
    // One unhappy person on a tiny list warns but never stops.
    expect(M.complaintLevel(10, 2)).toBe("warn");
    expect(M.complaintLevel(10, 3)).toBe("stop");
  });

  it("unsubscribes the person, warns, then pauses the business until the super admin lifts it", async () => {
    const people = [addr(), addr(), addr(), addr()];
    const id = ok(await M.createNewsletter(owner, meta, { name: "Spammy", senderId: sender, subject: "Deal", body: "Buy now", emails: people, consent: true })).id;
    ok(await M.startNewsletter(owner, meta, { id }));
    await M.runNewsletters();
    const sent = await asOwner<{ via: string; provider_ref: string; email: string }>("select via, provider_ref, email from messaging.newsletter_recipients where newsletter_id = $1 and status = 'sent' order by id", [id]);
    expect(sent.length).toBe(4);

    expect(await M.recordEmailComplaint("nobody", "nothing")).toEqual({ found: false });
    expect(await M.recordEmailComplaint(sent[0].via, sent[0].provider_ref)).toMatchObject({ found: true, level: "warn", paused: false });
    // The same complaint twice counts once.
    expect(await M.recordEmailComplaint(sent[0].via, sent[0].provider_ref)).toEqual({ found: false });
    const again = await M.createNewsletter(owner, meta, { name: "x", senderId: sender, subject: "s", body: "b", emails: [sent[0].email], consent: true });
    expect(again.ok).toBe(false);
    const notices = await db<{ text: string }>("select text from messaging.notices where tenant_id = $1 and kind = 'email_complaints'", [t]);
    expect(notices[0].text).toMatch(/Watch your list: 1 of 4 emails/);

    await M.recordEmailComplaint(sent[1].via, sent[1].provider_ref);
    expect(await M.recordEmailComplaint(sent[2].via, sent[2].provider_ref)).toMatchObject({ level: "stop", paused: true });
    expect(await M.myEmailPaused(owner)).toBe(true);

    // Paused: a new one can't start and one already going waits.
    const next = ok(await M.createNewsletter(owner, meta, { name: "Next", senderId: sender, subject: "s", body: "b", emails: [addr()], consent: true })).id;
    expect(await M.startNewsletter(owner, meta, { id: next })).toEqual({ ok: false, error: M.PAUSED_MESSAGE });
    await asOwner("update messaging.newsletters set status = 'sending', started_at = now() where id = $1", [next]);
    await M.runNewsletters();
    expect((await M.getNewsletter(owner, next))!.counts.waiting).toBe(1);

    // Only the platform lifts it, with a reason.
    const [pause] = (await M.consoleEmailPauses(admin)).filter((p) => p.tenantId === t);
    expect(pause).toMatchObject({ sent: 4, complaints: 3, liftedAt: null });
    await expect(M.liftEmailPause(owner, meta, { id: pause.id, note: "We cleaned the list" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("update messaging.email_pauses set lifted_at = now(), lifted_by = $2 where id = $1", [pause.id, owner.userId])))
      .resolves.toMatchObject({ rowCount: 0 });
    expect(await M.liftEmailPause(admin, meta, { id: pause.id, note: "x" })).toMatchObject({ ok: false, field: "note" });
    ok(await M.liftEmailPause(admin, meta, { id: pause.id, note: "Owner removed the bought list and confirmed consent" }));
    expect(await M.myEmailPaused(owner)).toBe(false);
    await M.runNewsletters();
    expect((await M.getNewsletter(owner, next))!.counts.sent).toBe(1);
  });

  it("keeps recording complaints to the scheduled job", async () => {
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("select * from messaging.email_complaint('a', 'b')"))).rejects.toThrow(/scheduled job/);
    await expect(withTenant({ tenantId: t, userId: owner.userId, role: "owner" }, (q) => q.query("select * from messaging.email_complaint('a', 'b')"))).rejects.toThrow();
  });
});
