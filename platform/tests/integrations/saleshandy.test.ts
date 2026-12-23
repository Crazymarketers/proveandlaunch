import { describe, it, expect } from "vitest";
import { SALESHANDY_BASE, SALESHANDY_EVENTS, saleshandyAdapter, saleshandyWebhook, WEBHOOK_TOKEN_HEADER, prospectKey } from "@/platform/integrations/adapters/saleshandy";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { ProviderError } from "@/platform/integrations/errors";
import { hashSubject } from "@/platform/privacy";

/**
 * The Saleshandy adapter against recorded answers from its Open API reference (developer.saleshandy.com, read 2026-12-04).
 * No network: a fake transport answers by method and path and records every request.
 */
type Call = { method: string; path: string; headers: Record<string, string>; body: unknown };
function fake(routes: Record<string, (c: Call, n: number) => { status?: number; body?: unknown; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  const counts = new Map<string, number>();
  const http: Http = async (url, init) => {
    const u = new URL(url);
    const c: Call = { method: init.method, path: u.pathname + u.search, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(c);
    const key = `${init.method} ${u.pathname}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    const r = routes[key]?.(c, n) ?? { status: 404, body: { error: true, message: "Not found" } };
    const text = JSON.stringify(r.body ?? {});
    return { status: r.status ?? 200, headers: { get: (h: string) => r.headers?.[h.toLowerCase()] ?? null }, text: async () => text };
  };
  return { http, calls };
}
const o = { signal: new AbortController().signal, token: "sh_key_tenant_a_123456" };
const SEQS = { message: "ok", payload: [
  { id: "JA5YdAr9wy", title: "Intro <b>sequence</b>", active: true, steps: [{ id: "bwOLEx4l8G", name: "Step 1" }, { id: "s2", name: "Step 2" }] },
  { id: "Empty1", title: "No steps yet", active: false, steps: [] },
] };
const PROSPECT = { payload: [{ id: "jzRkmgMdwA", email: "dana@acme.test", attributes: [] }] };
const adapter = (routes: Parameters<typeof fake>[0]) => { const f = fake(routes); return { a: saleshandyAdapter({ apiKey: async () => "platform-key", http: f.http, sleep: async () => {} }), calls: f.calls }; };

describe("Saleshandy adapter: requests", () => {
  it("sends the business's key in x-api-key to the v1 base and maps sequences with their first step", async () => {
    const { a, calls } = adapter({ "GET /v1/sequences": () => ({ body: SEQS }) });
    const seqs = await a.listSequences(o);
    expect(calls[0].headers["x-api-key"]).toBe(o.token);
    expect(calls[0].headers.Authorization).toBeUndefined();
    expect(SALESHANDY_BASE).toBe("https://open-api.saleshandy.com/v1");
    expect(seqs).toEqual([
      { id: "JA5YdAr9wy", name: "Intro sequence", active: true, firstStepId: "bwOLEx4l8G" },
      { id: "Empty1", name: "No steps yet", active: false, firstStepId: null },
    ]);
  });

  it("uses the platform key from the vault when no business key is given, limited to the business's client", async () => {
    const { a, calls } = adapter({ "GET /v1/sequences": () => ({ body: SEQS }) });
    await a.listSequences({ signal: o.signal, account: { clientId: "g9bzZq4aMd" } });
    expect(calls[0].headers["x-api-key"]).toBe("platform-key");
    expect(calls[0].path).toContain("clientIds=g9bzZq4aMd");
  });

  it("finds an existing prospect by exact email instead of importing again", async () => {
    const { a, calls } = adapter({ "GET /v1/prospects": () => ({ body: { payload: [{ id: "other", email: "dana@acme.test.au" }, ...PROSPECT.payload] } }) });
    expect(await a.upsertProspect({ email: " Dana@Acme.test ", firstName: "Dana", lastName: "Reyes", company: "Acme" }, o)).toEqual({ externalId: "jzRkmgMdwA" });
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    expect(calls[0].path).toContain("search=dana%40acme.test");
  });

  it("imports a new prospect by field name, waits for the import, then reads back its id", async () => {
    const { a, calls } = adapter({
      "GET /v1/prospects": (_c, n) => ({ body: n === 1 ? { payload: [] } : PROSPECT }),
      "POST /v1/prospects/import-with-field-name": () => ({ status: 201, body: { payload: { requestId: "129a184" } } }),
      "GET /v1/prospects/import-status/129a184": () => ({ body: { isCompleted: true } }),
    });
    expect(await a.upsertProspect({ email: "dana@acme.test", firstName: "Dana", lastName: "Reyes", company: "Acme", title: "Ops lead" }, o)).toEqual({ externalId: "jzRkmgMdwA" });
    const imp = calls.find((c) => c.path.startsWith("/v1/prospects/import-with-field-name"))!;
    expect(imp.body).toEqual({ prospectList: [{ "First Name": "Dana", "Last Name": "Reyes", Email: "dana@acme.test", Company: "Acme", "Job Title": "Ops lead" }],
      conflictAction: "addMissingFields", verifyProspects: false });
  });

  it("fails retryably when an import hasn't finished, so the job runtime tries again", async () => {
    const { a } = adapter({
      "GET /v1/prospects": () => ({ body: { payload: [] } }),
      "POST /v1/prospects/import-with-field-name": () => ({ status: 201, body: { payload: { requestId: "r1" } } }),
      "GET /v1/prospects/import-status/r1": () => ({ body: { isCompleted: false } }),
    });
    const e = await a.upsertProspect({ email: "new@acme.test", firstName: "N", lastName: "P", company: "Acme" }, o).catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe("server");
  });

  it("adds the prospect at the sequence's first step", async () => {
    const { a, calls } = adapter({ "GET /v1/sequences": () => ({ body: SEQS }), "POST /v1/sequences/JA5YdAr9wy/contacts": () => ({ body: { message: "ok" } }) });
    await a.addToSequence("jzRkmgMdwA", "JA5YdAr9wy", o);
    expect(calls.at(-1)!.body).toEqual({ stepId: "bwOLEx4l8G", contactIds: ["jzRkmgMdwA"] });
  });

  it("refuses a sequence with no steps or one that doesn't exist", async () => {
    const { a } = adapter({ "GET /v1/sequences": () => ({ body: SEQS }) });
    await expect(a.addToSequence("p", "Empty1", o)).rejects.toMatchObject({ kind: "bad_request" });
    await expect(a.addToSequence("p", "nope", o)).rejects.toMatchObject({ kind: "bad_request" });
  });

  it("pauses, resumes and removes through the prospect status endpoint", async () => {
    const { a, calls } = adapter({ "PATCH /v1/prospects/status": () => ({ body: { payload: { success: 1, failed: 0 } } }) });
    await a.pauseProspect("p1", "s1", o);
    await a.resumeProspect("p1", "s1", o);
    await a.removeProspect("p1", "s1", o);
    expect(calls.map((c) => (c.body as { status: string }).status)).toEqual(["paused", "active", "finished"]);
    expect((calls[0].body as { prospectAndSequenceIds: unknown }).prospectAndSequenceIds).toEqual([{ prospectId: "p1", sequenceId: "s1" }]);
  });

  it("treats a status change the provider reports as failed as an error", async () => {
    const { a } = adapter({ "PATCH /v1/prospects/status": () => ({ body: { payload: { success: 0, failed: 1 } } }) });
    await expect(a.pauseProspect("p1", "s1", o)).rejects.toMatchObject({ kind: "bad_request" });
  });

  it("reads readiness: mailboxes, daily limit, what's left today and the unsubscribe link setting", async () => {
    const { a } = adapter({
      "GET /v1/sequences/JA5YdAr9wy/settings": () => ({ body: { payload: [{ code: 1, value: 'Not interested? <a href="{{link}}">Unsubscribe here</a>.' }, { code: 4, value: "x" }] } }),
      "POST /v1/email-accounts": () => ({ body: { emails: [
        { id: "a1", status: 1, settings: [{ code: "daily-sending-limit", value: "40" }, { code: "available-quota", value: "6" }] },
        { id: "a2", status: 1, settings: [{ code: "daily-sending-limit", value: "60" }, { code: "available-quota", value: "50" }] },
        { id: "a3", status: 0, settings: [{ code: "daily-sending-limit", value: "500" }] },
      ] } }),
    });
    expect(await a.sequenceReadiness("JA5YdAr9wy", o)).toEqual({ mailboxes: 2, dailyLimit: 100, remainingToday: 56, unsubscribeLink: true });
  });

  it("reports no unsubscribe link when neither unsubscribe setting carries one", async () => {
    const { a } = adapter({
      "GET /v1/sequences/S/settings": () => ({ body: { payload: [{ code: 1, value: "" }, { code: 2, value: "" }] } }),
      "POST /v1/email-accounts": () => ({ body: { emails: [] } }),
    });
    expect(await a.sequenceReadiness("S", o)).toEqual({ mailboxes: 0, dailyLimit: null, remainingToday: null, unsubscribeLink: false });
  });

  it("registers one webhook for the events we handle, with our token header", async () => {
    const { a, calls } = adapter({ "POST /v1/webhook/create": () => ({ status: 201, body: { payload: { id: "69fb3ac1", status: "active" } } }) });
    expect(await a.registerWebhook("https://app.test/api/webhooks/saleshandy/tok", { [WEBHOOK_TOKEN_HEADER]: "s3cret" }, o)).toEqual({ id: "69fb3ac1" });
    expect(calls[0].body).toMatchObject({ webhookUrl: "https://app.test/api/webhooks/saleshandy/tok", webhookEvent: SALESHANDY_EVENTS, headers: { [WEBHOOK_TOKEN_HEADER]: "s3cret" } });
    expect(SALESHANDY_EVENTS).toEqual(expect.arrayContaining(["email-sent", "email-opened", "email-link-clicked", "reply-received", "email-bounced", "prospect-unsubscribed", "prospect-outcome-updated"]));
  });

  it("calls a webhook unhealthy when the provider paused it or its last delivery failed", async () => {
    const { a } = adapter({ "GET /v1/webhook/w1": () => ({ body: { payload: { status: "active", failed: false } } }), "GET /v1/webhook/w2": () => ({ body: { payload: { status: "paused", failed: true } } }) });
    expect(await a.webhookHealthy("w1", o)).toBe(true);
    expect(await a.webhookHealthy("w2", o)).toBe(false);
  });

  it("adds an address to the first do-not-contact list, and does nothing when there is none", async () => {
    const one = adapter({ "GET /v1/dnc": () => ({ body: { payload: { payload: [{ id: "vWjzRkZwAq", name: "Main" }] } } }), "POST /v1/dnc": () => ({ status: 201 }) });
    await one.a.blockAddress("Dana@Acme.test", o);
    expect(one.calls.at(-1)!.body).toEqual({ items: ["dana@acme.test"], dncListId: "vWjzRkZwAq" });
    const none = adapter({ "GET /v1/dnc": () => ({ body: { payload: { payload: [] } } }) });
    await none.a.blockAddress("dana@acme.test", o);
    expect(none.calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("maps sequence history to activity for the polling fallback", async () => {
    const { a } = adapter({ "GET /v1/prospects/p1/minimal/sequences": () => ({ body: { payload: { payload: [
      { id: 1, stepId: 42, status: "replied", createdAt: "2026-12-01T10:00:00.000Z" },
      { id: 2, stepId: 43, status: "active", createdAt: "2026-11-01T10:00:00.000Z" },
      { id: 3, stepId: 44, status: "bounced", createdAt: "2026-12-02T10:00:00.000Z" },
    ] } } }) });
    expect(await a.getActivity("p1", "2026-11-15T00:00:00.000Z", o)).toEqual([
      { at: "2026-12-01T10:00:00.000Z", kind: "replied" },
      { at: "2026-12-02T10:00:00.000Z", kind: "bounced" },
    ]);
  });
});

describe("Saleshandy adapter: errors", () => {
  it.each([[401, "auth"], [403, "auth"], [429, "rate_limited"], [500, "server"], [400, "bad_request"]] as const)("maps HTTP %i to %s", async (status, kind) => {
    const { a } = adapter({ "GET /v1/sequences": () => ({ status, body: { error: true, message: "nope" }, headers: { "retry-after": "3" } }) });
    const e = await a.listSequences(o).catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e.kind).toBe(kind);
    if (kind === "rate_limited") expect(e.retryAfterMs).toBe(3000);
  });

  it("never puts the key in an error message", async () => {
    const { a } = adapter({ "GET /v1/sequences": () => ({ status: 401, body: { message: `bad key ${o.token}` } }) });
    const e = await a.listSequences(o).catch((x) => x);
    expect(String(e.message)).not.toContain(o.token);
  });
});

describe("Saleshandy webhooks", () => {
  const secret = "whsec_" + "k".repeat(30);
  const body = (event: string, extra: Record<string, unknown> = {}) => JSON.stringify({
    event, prospect: { email: "Dana@Acme.test", firstName: "Dana", latestStatus: "Active" }, sequence: { id: "139223", stepNumber: "3", emailSubject: "Hi", emailBody: "secret body" },
    user: { email: "rep@biz.test" }, ...extra,
  });
  const headers = (v?: string) => new Headers(v === undefined ? {} : { [WEBHOOK_TOKEN_HEADER]: v });

  it("verifies the token header we registered, in constant time, and refuses a missing or wrong one", () => {
    expect(saleshandyWebhook.verify(body("email-sent"), headers(secret), secret)).toBe(true);
    expect(saleshandyWebhook.verify(body("email-sent"), headers(secret + "x"), secret)).toBe(false);
    expect(saleshandyWebhook.verify(body("email-sent"), headers(), secret)).toBe(false);
    expect(saleshandyWebhook.verify(body("email-sent"), headers(""), "")).toBe(false);
  });

  it.each([
    ["email-sent", "email.sent", { emailSentAt: "2026-12-04T07:13:42.439Z" }],
    ["email-opened", "email.opened", { emailOpenedAt: "2026-12-04T07:14:48.306Z", openCount: "3" }],
    ["email-link-clicked", "email.clicked", { linkClickedAt: "2026-12-04T07:35:52.331Z", clickCount: "2", link: "https://acme.test/pricing?u=dana" }],
    ["reply-received", "email.replied", { replyReceiveAt: "2026-12-04T07:34:45.575Z", conversationId: "Rxh247rdgp", receivedReplyMessage: "Yes please" }],
    ["email-bounced", "email.bounced", { emailBouncedAt: "2026-12-04T07:35:52.331Z", bounceReason: "554 5.1.8 fsmith@x.test" }],
    ["prospect-unsubscribed", "prospect.unsubscribed", { prospectUnsubscribedAt: "2026-12-04T07:34:45.575Z" }],
    ["prospect-outcome-updated", "sequence.outcome_changed", { outcomeChangedAt: "2026-12-04T07:34:45.575Z", newOutcome: "Interested", oldOutcome: "Uncategorized" }],
    ["prospect-finished", "sequence.finished", { prospectFinishedAt: "2026-12-04T07:34:45.575Z" }],
  ])("maps %s to %s keyed by the address fingerprint, keeping no message text", (event, kind, extra) => {
    const [e] = saleshandyWebhook.parse(body(event, extra));
    expect(e.kind).toBe(kind);
    expect(e.externalId).toBe(prospectKey("dana@acme.test"));
    expect(e.externalId).toBe(`eh:${hashSubject("email", "dana@acme.test")}`);
    expect(e.detail.email).toBe("dana@acme.test");
    expect(e.at).toMatch(/^2026-12-04T07:/);
    const json = JSON.stringify(e);
    for (const leak of ["secret body", "Yes please", "554 5.1.8", "rep@biz.test", "u=dana"]) expect(json).not.toContain(leak);
    if (kind === "email.replied") expect(e.detail.threadId).toBe("Rxh247rdgp");
    if (kind === "sequence.outcome_changed") expect(e.detail.outcome).toBe("Interested");
    if (kind === "email.sent") expect(e.detail.step).toBe(3);
  });

  it("gives the same delivery the same id, and a different open a different one", () => {
    const one = saleshandyWebhook.parse(body("email-opened", { emailOpenedAt: "2026-12-04T07:14:48.306Z", openCount: "3" }))[0].eventId;
    expect(saleshandyWebhook.parse(body("email-opened", { emailOpenedAt: "2026-12-04T07:14:48.306Z", openCount: "3" }))[0].eventId).toBe(one);
    expect(saleshandyWebhook.parse(body("email-opened", { emailOpenedAt: "2026-12-04T07:20:00.000Z", openCount: "4" }))[0].eventId).not.toBe(one);
  });

  it("answers a delivery it doesn't handle (a test ping, a task event) with no events instead of failing", () => {
    expect(saleshandyWebhook.parse(JSON.stringify({ event: "task-created", task: {} }))).toEqual([]);
    expect(saleshandyWebhook.parse(JSON.stringify({ test: true }))).toEqual([]);
  });

  it("drops an event whose address isn't an email", () => {
    expect(saleshandyWebhook.parse(body("email-sent").replace("Dana@Acme.test", "not-an-email"))).toEqual([]);
  });

  it("refuses a body that isn't JSON", () => {
    expect(() => saleshandyWebhook.parse("<xml/>")).toThrow();
  });
});
