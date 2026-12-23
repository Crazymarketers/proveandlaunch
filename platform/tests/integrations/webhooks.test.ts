import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as W from "@/platform/integrations/webhooks";
import { DEFAULT_LIMITS, registerAdapter, unregisterAdapter } from "@/platform/integrations/catalog";
import { saveConnection } from "@/platform/integrations/connections";
import { mockOutreach, mockWebhook } from "@/platform/integrations/adapters/mock-outreach";
import { hashSubject, isOptedOut } from "@/platform/privacy";
import { eraseSubjects } from "@/platform/integrations/store";
import { calling } from "@/platform/integrations";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";
import { signed } from "../../../tests/helpers/webhook";

/** One endpoint per provider: signature checked first, each event processed once, then published internally. */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const PLATFORM_SECRET = "whsec_platform_" + "p".repeat(24);
let a: string, b: string, ownerA: Actor, ownerB: Actor, admin: Actor;
let hookA: { token: string; secret: string }, hookB: { token: string; secret: string };
const as = <T>(actor: Actor, fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: "owner" }, fn);
const leadA = randomUUID(), leadB = randomUUID(), callLead = randomUUID();
let callId = "";
const ev = (o: Record<string, unknown>) => ({ events: [{ id: "evt-" + randomUUID(), at: new Date().toISOString(), ...o }] });
const outbox = (type: string, tenant: string) => db<{ payload: Record<string, unknown> }>("select payload from platform.events_outbox where type = $1 and tenant_id = $2 order by id", [type, tenant]);
const post = (body: unknown, secret: string, connectionToken?: string, at?: number, providerKey = connectionToken ? "HookSeq" : "mock") => {
  const s = signed(body, secret, at);
  return W.receiveWebhook({ providerKey, connectionToken, raw: s.raw, headers: s.headers });
};

beforeAll(async () => {
  registerAdapter({ key: "HookSeq", version: "1.0.0", flag: null, ownership: "tenant", ports: { outreach: () => mockOutreach }, limits: DEFAULT_LIMITS, creditCents: 0, webhook: mockWebhook });
  a = await makeTenant(); b = await makeTenant();
  ownerA = { userId: await makeUser(a, "owner"), tenantId: a, role: "owner" };
  ownerB = { userId: await makeUser(b, "owner"), tenantId: b, role: "owner" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await withPlatform({ userId: admin.userId }, (q) => W.setWebhookSecret(q, admin, "mock", PLATFORM_SECRET));
  for (const [actor, lead] of [[ownerA, leadA], [ownerB, leadB]] as const) {
    await as(actor, (q) => saveConnection(q, actor, { providerKey: "HookSeq", accountLabel: "Sequences", accessToken: "t", scopes: [] }));
    await as(actor, (q) => W.linkExternal(q, { providerKey: "HookSeq", externalId: `p-${lead}`, entity: "lead", ourId: lead }));
  }
  callId = await as(ownerA, (q) => calling.recordExternalCall(q, { providerKey: "mock", externalId: "call-1", direction: "outbound", leadId: callLead, userId: ownerA.userId, startedAt: new Date() }));
  await as(ownerA, (q) => W.linkExternal(q, { providerKey: "mock", externalId: "p-platform", entity: "lead", ourId: leadA }));
  const setup = async (actor: Actor) => { const r = await as(actor, (q) => W.setupWebhook(q, actor, "HookSeq")); return { token: r.path.split("/").pop()!, secret: r.secret }; };
  hookA = await setup(ownerA); hookB = await setup(ownerB);
});
afterAll(() => unregisterAdapter("HookSeq"));

describe("webhook receiver", () => {
  it("accepts a correctly signed webhook and publishes email.replied for the right lead", async () => {
    const r = await post(ev({ type: "email.replied", externalId: `p-${leadA}`, threadId: "th-1" }), hookA.secret, hookA.token);
    expect(r).toEqual({ status: 200, outcome: "published" });
    expect((await outbox("email.replied", a)).at(-1)?.payload).toEqual({ leadId: leadA, threadId: "th-1" });
  });

  it("rejects a tampered body", async () => {
    const s = signed(ev({ type: "email.replied", externalId: `p-${leadA}`, threadId: "th-x" }), hookA.secret);
    const before = (await outbox("email.replied", a)).length;
    const r = await W.receiveWebhook({ providerKey: "HookSeq", connectionToken: hookA.token, raw: s.raw.replace("th-x", "th-y"), headers: s.headers });
    expect(r.status).toBe(401);
    expect((await outbox("email.replied", a)).length).toBe(before);
  });

  it("rejects a missing or wrong signature", async () => {
    const body = ev({ type: "email.replied", externalId: `p-${leadA}`, threadId: "th-2" });
    expect((await post(body, "wrong-secret", hookA.token)).status).toBe(401);
    expect((await W.receiveWebhook({ providerKey: "HookSeq", connectionToken: hookA.token, raw: JSON.stringify(body), headers: new Headers() })).status).toBe(401);
  });

  it("rejects a webhook signed more than five minutes ago", async () => {
    const r = await post(ev({ type: "email.replied", externalId: `p-${leadA}`, threadId: "th-3" }), hookA.secret, hookA.token, Math.floor(Date.now() / 1000) - 301);
    expect(r.status).toBe(401);
  });

  it("processes a repeated event once", async () => {
    const body = ev({ type: "email.replied", externalId: `p-${leadA}`, threadId: "th-dup" });
    const before = (await outbox("email.replied", a)).length;
    expect((await post(body, hookA.secret, hookA.token)).outcome).toBe("published");
    expect(await post(body, hookA.secret, hookA.token)).toEqual({ status: 200, outcome: "duplicate" });
    expect((await outbox("email.replied", a)).length).toBe(before + 1);
  });

  it("ignores an event for a prospect we never pushed", async () => {
    const body = ev({ type: "email.replied", externalId: "p-unknown", threadId: "th-4" });
    expect(await post(body, hookA.secret, hookA.token)).toEqual({ status: 200, outcome: "ignored" });
    expect((await db("select outcome from integrations.webhook_receipts where event_id = $1", [body.events[0].id]))[0]).toEqual({ outcome: "ignored" });
  });

  it("won't let one business's webhook address act for another", async () => {
    // Signed with B's secret, sent to A's address: refused.
    expect((await post(ev({ type: "email.replied", externalId: `p-${leadA}`, threadId: "th-5" }), hookB.secret, hookA.token)).status).toBe(401);
    // Signed by A, naming B's prospect: A can't reach B's records.
    const before = (await outbox("email.replied", b)).length;
    expect((await post(ev({ type: "email.replied", externalId: `p-${leadB}`, threadId: "th-6" }), hookA.secret, hookA.token)).outcome).toBe("ignored");
    expect((await outbox("email.replied", b)).length).toBe(before);
  });

  it("adds an unsubscribed person to the opt-out list without putting their address in the event", async () => {
    const email = `gone-${randomUUID().slice(0, 6)}@example.test`;
    expect((await post(ev({ type: "prospect.unsubscribed", externalId: `p-${leadA}`, email, channel: "email" }), hookA.secret, hookA.token)).outcome).toBe("published");
    expect(await as(ownerA, (q) => isOptedOut(q, { email }))).toBe(true);
    const p = (await outbox("prospect.unsubscribed", a)).at(-1)!.payload;
    expect(p).toEqual({ leadId: leadA, channel: "email" });
    expect(JSON.stringify(p)).not.toContain("@");
  });

  it("publishes call.completed with duration and outcome, from a platform-level webhook", async () => {
    const r = await post(ev({ type: "call.completed", externalId: "call-1", durationSec: 184, outcome: "connected" }), PLATFORM_SECRET);
    expect(r).toEqual({ status: 200, outcome: "published" });
    // Our own call id, never the provider's; the call row is finished with its duration.
    expect((await outbox("call.completed", a)).at(-1)?.payload).toEqual({ leadId: callLead, callId, durationSec: 184, outcome: "connected" });
  });

  it("refuses oversized bodies, unknown providers and unknown addresses", async () => {
    expect((await W.receiveWebhook({ providerKey: "mock", raw: "x".repeat(1_000_001), headers: new Headers() })).status).toBe(413);
    expect((await W.receiveWebhook({ providerKey: "NoSuchProvider", raw: "{}", headers: new Headers() })).status).toBe(404);
    expect((await post(ev({ type: "email.replied", externalId: "x" }), hookA.secret, "not-a-real-token")).status).toBe(404);
  });

  it("rejects a signed body it can't read", async () => {
    expect((await post("not json", PLATFORM_SECRET)).status).toBe(400);
  });

  it("sends a shared-account event to every business that holds the record, and never one business's reply to another", async () => {
    await as(ownerA, (q) => W.linkExternal(q, { providerKey: "mock", externalId: "p-shared", entity: "lead", ourId: leadA }));
    await as(ownerB, (q) => W.linkExternal(q, { providerKey: "mock", externalId: "p-shared", entity: "lead", ourId: leadB }));
    const repliesA = (await outbox("email.replied", a)).length, repliesB = (await outbox("email.replied", b)).length;
    expect((await post(ev({ type: "email.replied", externalId: "p-shared", threadId: "th-s" }), PLATFORM_SECRET)).status).toBe(200);
    expect((await outbox("email.replied", a)).length).toBe(repliesA);
    expect((await outbox("email.replied", b)).length).toBe(repliesB);
    expect((await post(ev({ type: "prospect.unsubscribed", externalId: "p-shared", channel: "email" }), PLATFORM_SECRET)).status).toBe(200);
    expect((await outbox("prospect.unsubscribed", a)).at(-1)!.payload).toEqual({ leadId: leadA, channel: "email" });
    expect((await outbox("prospect.unsubscribed", b)).at(-1)!.payload).toEqual({ leadId: leadB, channel: "email" });
  });

  it("adds someone who texted STOP to the opt-out list by phone", async () => {
    const phone = "+1512555" + String(Math.floor(1000 + Math.random() * 8999));
    expect((await post(ev({ type: "prospect.unsubscribed", externalId: `p-${leadA}`, phone, channel: "sms" }), hookA.secret, hookA.token)).outcome).toBe("published");
    expect(await as(ownerA, (q) => isOptedOut(q, { phone }))).toBe(true);
  });

  it("forgets a person's links when they are erased, so later events about them are ignored", async () => {
    const email = `erased-${randomUUID().slice(0, 6)}@example.test`, lead = randomUUID();
    await as(ownerA, (q) => W.linkExternal(q, { providerKey: "HookSeq", externalId: "p-erased", entity: "lead", ourId: lead, subject: { email } }));
    await withPlatform(PLATFORM_ACTOR, (q) => eraseSubjects(q, [hashSubject("email", email)]));
    expect((await post(ev({ type: "email.replied", externalId: "p-erased" }), hookA.secret, hookA.token)).outcome).toBe("ignored");
  });

  it("keeps webhook secrets and receipts out of every business's reach", async () => {
    const [row] = await db<{ webhook_secret_ct: string; webhook_token_hash: string }>("select webhook_secret_ct, webhook_token_hash from integrations.tenant_connections where tenant_id = $1", [a]);
    expect(row.webhook_secret_ct).not.toContain(hookA.secret);
    expect(row.webhook_token_hash).not.toContain(hookA.token);
    await expect(as(ownerA, (q) => q.query("select * from integrations.webhook_receipts"))).resolves.toMatchObject({ rows: [] });
  });
});
