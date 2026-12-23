import { describe, it, expect } from "vitest";
import { APP_TAG, RESEND_BASE, parseResend, resendMailer, verifyResend } from "@/platform/integrations/adapters/resend";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { ProviderError } from "@/platform/integrations/errors";
import { RESEND_SECRET, svix } from "../../../tests/helpers/webhook";

/** Resend adapter: the send request, how its errors map, and Svix-signed webhooks. No network. */
const respond = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  ({ status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
const mail = { from: "Prove and Launch <no-reply@mail.example.com>", replyTo: null, to: "ada@example.com", subject: "Hi", html: "<p>x</p>", text: "x", template: "invite", idempotencyKey: "invite:1" };
const signal = new AbortController().signal;

describe("Resend send", () => {
  it("posts one email with the key, the idempotency key and our app tag", async () => {
    let seen: Parameters<Http>[1] | null = null, url = "";
    const m = resendMailer({ apiKey: async () => "re_test_key", http: async (u, init) => { url = u; seen = init; return respond(200, { id: "em_1" }); } });
    expect(await m.send(mail, signal)).toEqual({ id: "em_1" });
    expect(url).toBe(`${RESEND_BASE}/emails`);
    expect(seen!.method).toBe("POST");
    expect(seen!.headers.authorization).toBe("Bearer re_test_key");
    expect(seen!.headers["idempotency-key"]).toBe("invite:1");
    const body = JSON.parse(seen!.body!);
    expect(body).toMatchObject({ from: mail.from, to: ["ada@example.com"], subject: "Hi", html: "<p>x</p>", text: "x" });
    expect(body.tags).toEqual([APP_TAG, { name: "category", value: "invite" }]);
    expect(body).not.toHaveProperty("bcc");
  });

  it.each([
    [401, {}, "auth"], [403, {}, "auth"], [429, { "retry-after": "3" }, "rate_limited"], [500, {}, "server"], [422, {}, "bad_request"],
  ])("maps %i to %s", async (status, headers, kind) => {
    const m = resendMailer({ apiKey: async () => "k", http: async () => respond(status, { name: "x", message: "Nope for ada@example.com" }, headers as Record<string, string>) });
    const e = await m.send(mail, signal).catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe(kind);
    expect(e.message).not.toContain("ada@example.com");
    if (status === 429) expect(e.retryAfterMs).toBe(3000);
  });

  it("treats a concurrent request with the same key as retryable, and a reused key with another payload as final", async () => {
    const busy = await resendMailer({ apiKey: async () => "k", http: async () => respond(409, { name: "concurrent_idempotent_requests" }) }).send(mail, signal).catch((x) => x);
    expect(busy.kind).toBe("rate_limited");
    const reused = await resendMailer({ apiKey: async () => "k", http: async () => respond(409, { name: "invalid_idempotent_request" }) }).send(mail, signal).catch((x) => x);
    expect(reused.kind).toBe("bad_request");
  });

  it("refuses an answer without an email id", async () => {
    const e = await resendMailer({ apiKey: async () => "k", http: async () => respond(200, "<html>") }).send(mail, signal).catch((x) => x);
    expect(e.kind).toBe("server");
  });
});

describe("Resend webhooks", () => {
  const event = { type: "email.bounced", created_at: "2026-12-04T10:00:00.000Z", data: { email_id: "em_1", to: ["Ada@Example.com"], tags: { app: "proveandlaunch", category: "invite" }, bounce: { type: "Permanent", subType: "General", message: "x" } } };

  it("accepts a correct Svix signature and refuses a tampered body, a wrong secret or an old timestamp", () => {
    const s = svix(event);
    expect(verifyResend(s.raw, s.headers, RESEND_SECRET)).toBe(true);
    expect(verifyResend(s.raw.replace("Permanent", "Temporary"), s.headers, RESEND_SECRET)).toBe(false);
    expect(verifyResend(s.raw, s.headers, "whsec_" + Buffer.alloc(24, 6).toString("base64"))).toBe(false);
    const old = svix(event, { at: Math.floor(Date.now() / 1000) - 600 });
    expect(verifyResend(old.raw, old.headers, RESEND_SECRET)).toBe(false);
    const missing = new Headers(s.headers); missing.delete("svix-id");
    expect(verifyResend(s.raw, missing, RESEND_SECRET)).toBe(false);
  });

  it("accepts any one of several signatures (secret rotation)", () => {
    const s = svix(event);
    s.headers.set("svix-signature", `v1,${Buffer.alloc(32).toString("base64")} ${s.headers.get("svix-signature")}`);
    expect(verifyResend(s.raw, s.headers, RESEND_SECRET)).toBe(true);
  });

  it("reads an event into our terms with the domain only, never the address", () => {
    const s = svix(event, { id: "msg_abc" });
    const [e] = parseResend(s.raw, s.headers);
    expect(e).toEqual({ eventId: "msg_abc", type: "bounced", emailId: "em_1", at: "2026-12-04T10:00:00.000Z", ours: true, template: "invite",
      bounceType: "Permanent", bounceSubType: "General", recipientDomain: "example.com" });
    expect(JSON.stringify(e)).not.toContain("Ada@");
  });

  it("marks events without our tag as not ours, and unknown types as other", () => {
    const s = svix({ type: "contact.created", data: { email_id: "x", tags: { app: "someone-else" } } });
    const [e] = parseResend(s.raw, s.headers);
    expect(e.ours).toBe(false);
    expect(e.type).toBe("other");
  });
});
