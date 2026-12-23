import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import * as RCA from "@/platform/integrations/adapters/ringcentral";
import * as RC from "@/platform/integrations/ringcentral";
import * as OAuth from "@/platform/integrations/oauth";
import { calling, receiveWebhook, setCallLedger, type CallLedger } from "@/platform/integrations";
import { setLiveHttp } from "@/platform/integrations/live";
import { setRuntimeClock } from "@/platform/integrations/runtime";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { ProviderError } from "@/platform/integrations/errors";
import * as C from "@/platform/admin/commands";
import { recordOptOut } from "@/platform/privacy";
import "@/products/launch/sales"; // registers the lead lookup for calls, as the webhook routes do
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

// These tests are about routing and calls, not the console's key check (platform/tests/integrations/key-check.test.ts covers that).
vi.mock("@/platform/integrations/key-check", async (orig) => ({ ...(await orig<typeof import("@/platform/integrations/key-check")>()), checkProviderKey: async () => ({ ok: true, note: "Key works" }) }));

/**
 * RingCentral, end to end against recorded copies of RingCentral's documented responses (developers.ringcentral.com,
 * read 2026-12-04). Nothing here reaches RingCentral: the HTTP layer is replaced and every request is checked.
 */

const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const as = <T>(actor: Actor, fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, fn);
const meta = { ip: "127.0.0.1", userAgent: "vitest" };

// ---------- A fake RingCentral ----------
type Req = { method: string; url: string; headers: Record<string, string>; body?: string };
let reqs: Req[] = [];
let tokenSeq = 0;
let override: ((r: Req) => { status: number; body?: unknown; headers?: Record<string, string> } | undefined) | null = null;
const subscriptions = new Map<string, { address: string; verificationToken: string }>();
let validationAnswers: { status: number; echoed: string | null }[] = [];
const extFor = (token: string) => token.split("|")[1] ?? "400100";
const recordingBytes = new Uint8Array([73, 68, 51, 4, 0]);

const http: Http = async (url, init) => {
  const r: Req = { method: init.method, url, headers: init.headers, body: init.body };
  reqs.push(r);
  const res = (status: number, body?: unknown, headers: Record<string, string> = {}) => ({
    status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? (n.toLowerCase() === "content-type" ? "application/json" : null) },
    text: async () => (body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)),
    arrayBuffer: async () => recordingBytes.buffer,
  });
  const o = override?.(r);
  if (o) return res(o.status, o.body, o.headers);
  const u = new URL(url);
  const auth = init.headers.authorization ?? "";
  const form = new URLSearchParams(init.body ?? "");
  if (u.pathname === "/restapi/oauth/token") {
    if (!auth.startsWith("Basic ")) return res(401, { error: "invalid_client" });
    const ext = form.get("grant_type") === "authorization_code" ? form.get("code")!.split("-")[1] ?? "400100" : form.get("refresh_token")!.split("|")[1];
    tokenSeq++;
    return res(200, { access_token: `rc-access-${tokenSeq}|${ext}`, token_type: "bearer", expires_in: 3600, refresh_token: `rc-refresh-${tokenSeq}|${ext}`, refresh_token_expires_in: 604800,
      scope: "RingOut CallControl ReadCallLog ReadCallRecording ReadAccounts SubscriptionWebhook", owner_id: ext });
  }
  if (u.pathname === "/restapi/oauth/revoke") return res(200);
  if (!auth.startsWith("Bearer rc-access-")) return res(401, { errorCode: "OAU-213" });
  const ext = extFor(auth.slice(7));
  if (u.pathname === "/restapi/v1.0/account/~/extension/~") return res(200, { id: Number(ext), extensionNumber: "101", name: "Ada Rep", account: { id: 3700001 } });
  if (u.pathname === "/restapi/v1.0/account/~/extension/~/phone-number")
    return res(200, { records: [{ id: 1, phoneNumber: "18555551264", usageType: "AdditionalNumber", features: ["CallerId"] },
      { id: 3, phoneNumber: "+16505559999", usageType: "MainCompanyNumber", features: ["CallerId"] },
      { id: 2, phoneNumber: `+1650555${ext.slice(-4)}`, usageType: "DirectNumber", features: ["CallerId", "SmsSender"] }], paging: { page: 1 } });
  if (u.pathname === "/restapi/v1.0/account/~/extension/~/ring-out" && init.method === "POST")
    return res(200, { id: 234343434, uri: "/restapi/v1.0/account/~/extension/~/ringout/234343434", status: { callStatus: "InProgress", callerStatus: "InProgress", calleeStatus: "InProgress" } });
  if (u.pathname.startsWith("/restapi/v1.0/account/~/extension/~/ring-out/") && init.method === "DELETE") return res(204);
  if (u.pathname === "/restapi/v1.0/subscription" && init.method === "POST") {
    const b = JSON.parse(init.body!);
    // Like RingCentral: check the address before creating the subscription.
    const path = new URL(b.deliveryMode.address).pathname.split("/");
    const v = await receiveWebhook({ providerKey: path[3], connectionToken: path[4], raw: "", headers: new Headers({ "validation-token": "vt-123" }) });
    validationAnswers.push({ status: v.status, echoed: v.headers?.["Validation-Token"] ?? null });
    if (v.status !== 200 || v.headers?.["Validation-Token"] !== "vt-123") return res(400, { errorCode: "SUB-525", message: "WebHook server response is invalid" });
    const id = randomUUID();
    subscriptions.set(id, { address: b.deliveryMode.address, verificationToken: b.deliveryMode.verificationToken });
    return res(200, { id, status: "Active", expiresIn: 31535999, expirationTime: new Date(Date.now() + 365 * 86400_000).toISOString(), eventFilters: b.eventFilters });
  }
  const sub = /^\/restapi\/v1\.0\/subscription\/([^/]+)(\/renew)?$/.exec(u.pathname);
  if (sub && init.method === "POST") return subscriptions.has(sub[1]) ? res(200, { id: sub[1], status: "Active", expirationTime: new Date(Date.now() + 365 * 86400_000).toISOString() }) : res(404, { errorCode: "SUB-100" });
  if (sub && init.method === "DELETE") { subscriptions.delete(sub[1]); return res(204); }
  if (u.pathname === "/restapi/v1.0/account/~/extension/~/call-log") {
    const s = u.searchParams.get("telephonySessionId")!;
    return res(200, { records: [{ id: "ASaxDDkSZ5s42MA", sessionId: "13916417004", telephonySessionId: s, startTime: "2026-12-04T15:07:20.000Z", duration: 184, type: "Voice",
      direction: "Outbound", action: "RingOut PC", result: "Call connected", to: { phoneNumber: "+15125550142" }, from: { phoneNumber: "+16505550001" },
      recording: s.includes("norec") ? undefined : { uri: "https://platform.ringcentral.com/restapi/v1.0/account/3700001/recording/1662272004", id: "1662272004", type: "Automatic",
        contentUri: "https://media.ringcentral.com/restapi/v1.0/account/3700001/recording/1662272004/content" } }] });
  }
  if (u.pathname.startsWith("/ai/ringsense/v1/public/accounts/~/domains/pbx/sessions/")) {
    if (u.pathname.includes("nolicence")) return res(403, { errorCode: "AGW-402", message: "In order to call this API endpoint, user needs to have [ReadRingSenseInsights] permission" });
    return res(200, { records: [{ domain: "pbx", sourceSessionId: "s", speakerInfo: [{ speakerId: "p-1", name: "Ada Rep", extensionId: ext }, { speakerId: "p-2", name: "Pat Lead", extensionId: null }],
      insights: { Transcript: [{ start: 2.2, end: 4, text: "This call may be recorded.", speakerId: "p-1" }, { start: 5, end: 8, text: "Send me the pricing.", speakerId: "p-2" }],
        Summary: [{ start: 0, end: 1, value: "The lead asked for pricing." }], NextSteps: [{ value: "Email pricing.", speakerId: "p-1" }] } }] });
  }
  if (u.hostname === "media.ringcentral.com") return res(200, undefined, { "content-type": "audio/mpeg" });
  return res(404, { errorCode: "CMN-102" });
};

// ---------- A ledger that records what the adapter hands over ----------
type Seen = { op: string; p: Record<string, unknown> };
let seen: Seen[] = [];
const ledger: CallLedger = {
  async startCall(_q, p) { seen.push({ op: "startCall", p }); return { callId: randomUUID(), externalId: "ro:234343434" }; },
  async recordExternalCall(_q, p) { seen.push({ op: "recordExternalCall", p }); return p.callId ?? randomUUID(); },
  async recordCallEvent(_q, p) { seen.push({ op: "recordCallEvent", p }); },
  async saveRecording(_q, p) { seen.push({ op: "saveRecording", p }); },
  async saveTranscript(_q, p) { seen.push({ op: "saveTranscript", p }); },
};
const of = (op: string) => seen.filter((s) => s.op === op).map((s) => s.p);

// ---------- Fixtures ----------
let a: string, b: string, ownerA: Actor, ownerB: Actor, repA: Actor, rep2A: Actor, mktA: Actor, repB: Actor, admin: Actor;
async function makeLead(tenant: string, owner: string, phone: string, name = "Pat Lead") {
  return withPlatform(PLATFORM_ACTOR, async (q) => {
    const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Northlake Dental','Dental clinics') returning id", [tenant, "co-" + randomUUID()])).rows[0].id;
    const ct = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, phone) values ($1,$2,$3,$4,$5) returning id", [tenant, co, "ct-" + randomUUID(), name, phone])).rows[0].id;
    return (await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1,$2,$3,$4) returning id", [tenant, ct, co, owner])).rows[0].id;
  });
}
/** Connects a rep the way a person does: start, RingCentral sign-in, callback, then the post-connect setup. */
async function connect(rep: Actor, ext: string) {
  const s = OAuth.startConnect(rep, RCA.RC_KEY, "/sales");
  const r = await as(rep, (q) => OAuth.finishConnect(q, rep, RCA.RC_KEY, { code: `code-${ext}`, state: new URL(s.url).searchParams.get("state"), error: null, cookie: s.cookie }));
  if (!r.ok) throw new Error(r.error);
  return RC.afterConnect(rep, (fn) => as(rep, fn));
}
const addressOf = async (rep: Actor) => {
  const [l] = await db<{ subscription_id: string }>("select subscription_id from integrations.ringcentral_lines where user_id = $1", [rep.userId]);
  return subscriptions.get(l.subscription_id)!;
};
const event = (o: { uuid?: string; session: string; ext: string; code: string; origin?: string; repDir?: string; from: string; to: string; missed?: boolean }) => JSON.stringify({
  uuid: o.uuid ?? randomUUID(), event: `/restapi/v1.0/account/3700001/extension/${o.ext}/telephony/sessions`, timestamp: new Date().toISOString(), subscriptionId: "x", ownerId: o.ext,
  body: { sequence: 3, sessionId: "402936341008", telephonySessionId: o.session, serverId: "10.62.25.111.TAM", eventTime: new Date().toISOString(), origin: { type: o.origin ?? "Call" },
    parties: [{ extensionId: o.ext, id: "cs1-2", direction: o.repDir ?? "Outbound", from: { phoneNumber: o.from, extensionId: o.repDir === "Inbound" ? undefined : o.ext },
      to: { phoneNumber: o.to }, status: { code: o.code, reason: o.code === "Disconnected" ? "CallFinished" : undefined }, missedCall: !!o.missed, standAlone: false, muted: false }] },
});
async function post(addr: { address: string; verificationToken: string }, raw: string, token = addr.verificationToken) {
  const path = new URL(addr.address).pathname.split("/");
  return receiveWebhook({ providerKey: path[3], connectionToken: path[4], raw, headers: new Headers({ "verification-token": token, "content-type": "application/json" }) });
}
const jobFor = async (op: string, session: string) => (await db<{ payload: Record<string, unknown> }>(`select payload from integrations.jobs where operation = $1 and payload->>'session' = $2 order by id desc limit 1`, [op, session]))[0]?.payload;

const before = { flag: process.env.RINGCENTRAL_ADAPTER, client: process.env.RINGCENTRAL_CLIENT_ID, app: process.env.APP_URL };
beforeAll(async () => {
  // 1pm in Austin: inside calling hours for the leads' (512) numbers.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-03T19:00:00Z"));
  process.env.RINGCENTRAL_ADAPTER = "live";
  process.env.RINGCENTRAL_CLIENT_ID = "rc-client-id-test";
  process.env.APP_URL = "https://app.example.test";
  setLiveHttp(http);
  setRuntimeClock({ sleep: async () => undefined });
  setCallLedger(ledger);
  a = await makeTenant(); b = await makeTenant();
  ownerA = { userId: await makeUser(a, "owner"), tenantId: a, role: "owner" };
  repA = { userId: await makeUser(a, "sales"), tenantId: a, role: "sales" };
  rep2A = { userId: await makeUser(a, "sales"), tenantId: a, role: "sales" };
  mktA = { userId: await makeUser(a, "marketing_lead"), tenantId: a, role: "marketing_lead" };
  repB = { userId: await makeUser(b, "sales"), tenantId: b, role: "sales" };
  ownerB = { userId: await makeUser(b, "owner"), tenantId: b, role: "owner" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  await db("update integrations.provider_state set breaker = 'closed', failures = 0, window_count = 0 where provider_id = (select id from integrations.providers where key = 'RingCentral')");
  const r = await C.setProviderKey(admin, meta, { key: "RingCentral", secret: "rc~client~secret~0123456789", reason: "RingCentral app for reps" });
  if (!r.ok) throw new Error(r.error);
  // A fresh national Do Not Call list for the leads' area code, with one number on it.
  await withPlatform(PLATFORM_ACTOR, (q) => calling.importDnc(q, admin, { areaCodes: ["512"], numbers: "5125550199", source: "FTC download test" }));
});
afterAll(async () => {
  // Jobs queued under the test clock look due to the database's real clock; don't leave them for other test files' drains.
  await asOwner("delete from integrations.jobs where provider_key = 'RingCentral'");
  process.env.RINGCENTRAL_ADAPTER = before.flag; process.env.RINGCENTRAL_CLIENT_ID = before.client; process.env.APP_URL = before.app;
  setLiveHttp(); setRuntimeClock(); setCallLedger(); vi.useRealTimers();
});
beforeEach(() => { reqs = []; seen = []; override = null; validationAnswers = []; });

describe("finding a call's lead without integrations importing sales", () => {
  it("both webhook routes load sales, which registers the lead lookup", () => {
    for (const f of ["app/api/webhooks/[provider]/route.ts", "app/api/webhooks/[provider]/[connection]/route.ts"])
      expect(readFileSync(join(__dirname, "../../..", f), "utf8")).toContain('import "@/products/launch/sales";');
  });
});

describe("RingCentral adapter (recorded responses)", () => {
  const deps = (): RCA.RcDeps => ({ http, client: async () => ({ clientId: "cid", clientSecret: "secret" }) });
  const o = { signal: new AbortController().signal, token: "rc-access-1|400100" };

  it("normalises numbers to E.164 and drops extensions", () => {
    expect(RCA.toE164("13445554444")).toBe("+13445554444");
    expect(RCA.toE164("(512) 555-0142")).toBe("+15125550142");
    expect(RCA.toE164("+44 20 7946 0958")).toBe("+442079460958");
    for (const bad of ["102", "", null, "abc", "+0123"]) expect(RCA.toE164(bad)).toBeNull();
  });

  it("builds the sign-in URL with PKCE S256 and no client secret", () => {
    const url = new URL(RCA.ringcentralOAuth(deps(), () => "cid").authorizeUrl({ state: "st", codeChallenge: "ch", redirectUri: "https://app.example.test/cb" }));
    expect(url.origin + url.pathname).toBe("https://platform.ringcentral.com/restapi/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({ response_type: "code", client_id: "cid", redirect_uri: "https://app.example.test/cb", state: "st", code_challenge: "ch", code_challenge_method: "S256" });
  });

  it("swaps the code server-side with the verifier and the app's credentials, and reads who signed in", async () => {
    const t = await RCA.ringcentralOAuth(deps(), () => "cid").exchange({ code: "code-400777", verifier: "ver", redirectUri: "https://app.example.test/cb" }, o.signal);
    const tok = reqs.find((r) => r.url.endsWith("/restapi/oauth/token"))!;
    expect(tok.headers.authorization).toBe(`Basic ${Buffer.from("cid:secret").toString("base64")}`);
    expect(Object.fromEntries(new URLSearchParams(tok.body))).toMatchObject({ grant_type: "authorization_code", code: "code-400777", code_verifier: "ver" });
    expect(t).toMatchObject({ accountLabel: "Ada Rep, ext. 101", externalUserId: "400777", externalAccountId: "3700001", scopes: expect.arrayContaining(["RingOut", "CallControl"]) });
    expect(+t.refreshExpiresAt! - Date.now()).toBeGreaterThan(6 * 86400_000);
  });

  it("treats a refused refresh as a sign-in problem and a 429 as a wait", async () => {
    override = (r) => (r.url.endsWith("/oauth/token") ? { status: 400, body: { error: "invalid_grant", error_description: "Token is expired" } } : undefined);
    const e1 = await RCA.ringcentralOAuth(deps(), () => "cid").refresh("old|1", o.signal).catch((e) => e);
    expect(e1).toBeInstanceOf(ProviderError); expect((e1 as ProviderError).kind).toBe("auth");
    override = () => ({ status: 429, body: { errorCode: "CMN-301" }, headers: { "retry-after": "60" } });
    const e2 = await RCA.ringcentralCalling(deps()).startCall({ to: "+15125550142", from: "+16505550001", record: true }, o).catch((e) => e);
    expect((e2 as ProviderError).kind).toBe("rate_limited"); expect((e2 as ProviderError).retryAfterMs).toBe(60_000);
  });

  it("places a RingOut that rings the rep's own number first, with no press-1 prompt", async () => {
    const r = await RCA.ringcentralCalling(deps()).startCall({ to: "(512) 555-0142", from: "+16505550001", record: true }, o);
    expect(r).toEqual({ callId: "ro:234343434" });
    const ro = reqs.find((x) => x.url.endsWith("/ring-out"))!;
    expect(ro.headers.authorization).toBe("Bearer rc-access-1|400100");
    expect(JSON.parse(ro.body!)).toEqual({ to: { phoneNumber: "+15125550142" }, from: { phoneNumber: "+16505550001" }, playPrompt: false });
    await expect(RCA.ringcentralCalling(deps()).startCall({ to: "102", from: "", record: true }, o)).rejects.toMatchObject({ kind: "bad_request" });
    await expect(RCA.ringcentralCalling(deps()).startCall({ to: "+15125550142", from: "", record: true }, { signal: o.signal })).rejects.toMatchObject({ kind: "auth" });
  });

  it("reads the call log, recording and RingSense transcript; no licence means no transcript, not an error", async () => {
    const c = RCA.ringcentralCalling(deps());
    const [e] = await c.callLog("s-abc", o);
    expect(e).toMatchObject({ telephonySessionId: "s-abc", durationSec: 184, direction: "outbound", toNumber: "+15125550142", recording: { id: "1662272004" } });
    expect((await c.getRecording("s-abc", o))!.url).toBe("ringcentral-recording:1662272004");
    expect(await c.insights("s-abc", o)).toEqual({ transcript: "Rep: This call may be recorded.\nLead: Send me the pricing.", summary: "The lead asked for pricing.", nextSteps: ["Email pricing."] });
    expect(await c.insights("s-nolicence", o)).toBeNull();
    expect(await c.getTranscript("s-nolicence", o)).toBeNull();
    await expect(c.sendText({ to: "+1", from: "+1", body: "x" }, o)).rejects.toMatchObject({ kind: "unsupported" });
  });

  it("only accepts audio for recordings and checks the recording id", async () => {
    const c = RCA.ringcentralCalling(deps());
    expect((await c.streamRecording("1662272004", o))!.contentType).toBe("audio/mpeg");
    await expect(c.streamRecording("../../account", o)).rejects.toMatchObject({ kind: "bad_request" });
    override = (r) => (r.url.includes("media.ringcentral.com") ? { status: 200, body: "<html>", headers: { "content-type": "text/html" } } : undefined);
    await expect(c.streamRecording("1662272004", o)).rejects.toMatchObject({ kind: "server" });
  });

  it("checks the verification token in constant time and echoes only well-formed validation tokens", () => {
    expect(RCA.rcVerify("", new Headers({ "verification-token": "abc" }), "abc")).toBe(true);
    expect(RCA.rcVerify("", new Headers({ "verification-token": "abd" }), "abc")).toBe(false);
    expect(RCA.rcVerify("", new Headers(), "abc")).toBe(false);
    expect(RCA.rcHandshake(new Headers({ "validation-token": "4e3c-11" }))).toEqual({ "Validation-Token": "4e3c-11" });
    // Headers refuses CR/LF itself; check the guard on a raw value too.
    expect(RCA.rcHandshake({ get: () => "x\r\nSet-Cookie: a" } as unknown as Headers)).toBeNull();
    expect(RCA.rcHandshake(new Headers({ "validation-token": "a".repeat(2000) }))).toBeNull();
  });

  it("reads a RingOut as outbound and finds the lead's number, never the rep's own", () => {
    const e = RCA.parseRcEvent(event({ session: "s1", ext: "400100", code: "Answered", origin: "RingOut", repDir: "Inbound", from: "+15125550142", to: "+16505550100" }), "400100", ["+16505550100"]);
    expect(e).toMatchObject({ stage: "answered", direction: "outbound", viaRingOut: true, otherNumber: "+15125550142" });
    const inbound = RCA.parseRcEvent(event({ session: "s2", ext: "400100", code: "Disconnected", repDir: "Inbound", from: "+15125550199", to: "+16505550100", missed: true }), "400100", ["+16505550100"]);
    expect(inbound).toMatchObject({ stage: "ended", direction: "inbound", otherNumber: "+15125550199", missed: true });
    expect(() => RCA.parseRcEvent(JSON.stringify({ uuid: "1", event: "/restapi/v1.0/account/~/extension/~/message-store", body: { telephonySessionId: "x" } }), "1")).toThrow();
  });
});

describe("RingCentral for a business's reps", () => {
  it("lets only the owner turn RingCentral on for the business; until then reps can't call from here", async () => {
    expect(await as(repA, (q) => RC.myLine(q))).toEqual({ connected: false, available: false });
    await expect(as(repA, (q) => RC.setBusinessUsesRingCentral(q, repA, true))).rejects.toBeInstanceOf(ForbiddenError);
    await expect(as(mktA, (q) => RC.setBusinessUsesRingCentral(q, mktA, true))).rejects.toBeInstanceOf(ForbiddenError);
    await as(ownerA, (q) => RC.setBusinessUsesRingCentral(q, ownerA, true));
    await as(ownerB, (q) => RC.setBusinessUsesRingCentral(q, ownerB, true));
    expect(await as(repA, (q) => RC.myLine(q))).toEqual({ connected: false, available: true });
    expect(await as(ownerA, (q) => RC.announcementStatus(q))).toEqual({ available: true, enabled: true, confirmedAt: null });
    expect((await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'calling.ringcentral_enabled'", [a])).length).toBe(1);
  });

  it("connects a rep: client secret from the vault, their numbers, and a validated call-events subscription", async () => {
    expect(await connect(repA, "400100")).toBe("ok");
    expect(reqs.find((r) => r.url.endsWith("/oauth/token"))!.headers.authorization).toBe(`Basic ${Buffer.from("rc-client-id-test:rc~client~secret~0123456789").toString("base64")}`);
    expect(validationAnswers).toEqual([{ status: 200, echoed: "vt-123" }]);
    const line = await as(repA, (q) => RC.myLine(q));
    expect(line).toMatchObject({ connected: true, status: "active", accountLabel: "Ada Rep, ext. 101", ringFrom: "+16505550100", ringOptions: ["+16505550100", "+18555551264"], listening: true });
    const addr = await addressOf(repA);
    expect(addr.address).toMatch(/^https:\/\/app\.example\.test\/api\/webhooks\/RingCentral\/[A-Za-z0-9_-]{20,}$/);
    // Only a hash of the address and the encrypted verification token are stored.
    const [row] = await db<{ webhook_token_hash: string; webhook_secret_ct: string }>("select webhook_token_hash, webhook_secret_ct from integrations.user_connections where user_id = $1", [repA.userId]);
    expect(row.webhook_secret_ct).not.toContain(addr.verificationToken);
    expect(addr.address).not.toContain(row.webhook_token_hash);
    expect(JSON.stringify(line)).not.toMatch(/rc-access|rc-refresh|400100/);
    await connect(rep2A, "400200");
    await connect(repB, "400300");
  });

  it("refuses events with the wrong verification token or at an unknown address, and doesn't leak why", async () => {
    const addr = await addressOf(repA);
    const raw = event({ session: "s-bad", ext: "400100", code: "Setup", from: "+16505550100", to: "+15125550142" });
    expect(await post(addr, raw, "wrong-token")).toEqual({ status: 401 });
    expect(await post({ ...addr, address: addr.address.replace(/[^/]+$/, "unknown-address-token-xxxxxxxx") }, raw)).toEqual({ status: 404 });
    expect(await post(addr, "{not json")).toEqual({ status: 400 });
    expect(of("recordExternalCall")).toEqual([]);
  });

  it("matches a call the rep dialled from RingCentral to their lead by phone number, once per event", async () => {
    const lead = await makeLead(a, repA.userId, "(512) 555-0142");
    const addr = await addressOf(repA);
    const uuid = randomUUID();
    const raw = event({ uuid, session: "s-direct", ext: "400100", code: "Answered", from: "+16505550100", to: "+15125550142" });
    expect(await post(addr, raw)).toEqual({ status: 200, outcome: "published" });
    expect(await post(addr, raw)).toEqual({ status: 200, outcome: "duplicate" });
    expect(of("recordExternalCall")).toEqual([expect.objectContaining({ providerKey: "RingCentral", externalId: "s-direct", direction: "outbound", leadId: lead, userId: repA.userId })]);
    expect(of("recordCallEvent")).toEqual([expect.objectContaining({ kind: "answered" })]);
    // The hang-up completes the call and queues the call-log follow-up.
    expect(await post(addr, event({ session: "s-direct", ext: "400100", code: "Disconnected", from: "+16505550100", to: "+15125550142" }))).toMatchObject({ status: 200, outcome: "published" });
    expect(of("recordExternalCall")).toHaveLength(1);
    expect(of("recordCallEvent").map((p) => p.kind)).toEqual(["answered", "completed"]);
    expect(await jobFor("ringcentral.callLog", "s-direct")).toMatchObject({ tenantId: a, session: "s-direct" });
  });

  it("never matches a lead in another business, even with the same number", async () => {
    await makeLead(b, repB.userId, "+1 512 555 0177");
    const addr = await addressOf(repA);
    await post(addr, event({ session: "s-cross", ext: "400100", code: "Setup", from: "+16505550100", to: "+15125550177" }));
    expect(of("recordExternalCall")).toEqual([expect.objectContaining({ externalId: "s-cross", leadId: null })]);
    expect((await db("select tenant_id from integrations.external_refs where external_id = 's-cross'"))).toEqual([{ tenant_id: a }]);
  });

  it("attaches a click-to-call to the lead it was placed from, and stores the number only as a fingerprint", async () => {
    const lead = await makeLead(a, repA.userId, "+15125550188", "Click Lead");
    await makeLead(a, rep2A.userId, "+15125550188", "Same Number Other Rep");
    const r = await as(repA, (q) => RC.placeCall(q, repA, { leadId: lead, to: "+15125550188" }));
    expect(of("startCall")).toEqual([{ leadId: lead, to: "+15125550188", from: "+16505550100", providerKey: "RingCentral", userId: repA.userId }]);
    const dials = await db<{ to_hash: string }>("select to_hash from integrations.ringcentral_dials where lead_id = $1", [lead]);
    expect(dials).toHaveLength(1);
    expect(JSON.stringify(dials)).not.toContain("5550188");
    const addr = await addressOf(repA);
    await post(addr, event({ session: "s-click", ext: "400100", code: "Proceeding", origin: "RingOut", repDir: "Inbound", from: "+15125550188", to: "+16505550100" }));
    expect(of("recordExternalCall")).toEqual([expect.objectContaining({ externalId: "s-click", leadId: lead, callId: r.callRef })]);
  });

  it("refuses to call someone on the opt-out list without contacting RingCentral, and marketing can't call", async () => {
    const lead = await makeLead(a, repA.userId, "+15125550766");
    await as(repA, (q) => recordOptOut(q, { phone: "+15125550766", note: "test" }));
    await expect(as(repA, (q) => RC.placeCall(q, repA, { leadId: lead, to: "+15125550766" }))).rejects.toBeInstanceOf(RC.OptedOutError);
    await expect(as(mktA, (q) => RC.placeCall(q, mktA, { leadId: lead, to: "+15125550142" }))).rejects.toBeInstanceOf(ForbiddenError);
    // The owner switched Calls off for this rep (migration 0090): refused before anything is dialled.
    await expect(as(repA, (q) => RC.placeCall(q, { ...repA, services: ["sales"] }, { leadId: lead, to: "+15125550143" }))).rejects.toBeInstanceOf(ForbiddenError);
    expect(of("startCall")).toEqual([]);
  });

  it("applies the Do Not Call registry and calling hours in the lead's time zone, like every calling provider", async () => {
    const dnc = await makeLead(a, repA.userId, "+15125550199");
    await expect(as(repA, (q) => RC.placeCall(q, repA, { leadId: dnc, to: "+15125550199" }))).rejects.toThrow(/Do Not Call/);
    const late = await makeLead(a, repA.userId, "+15125550144");
    vi.setSystemTime(new Date("2026-12-04T03:30:00Z")); // 9:30pm in Austin
    try { await expect(as(repA, (q) => RC.placeCall(q, repA, { leadId: late, to: "+15125550144" }))).rejects.toThrow(/outside 8am/); }
    finally { vi.setSystemTime(new Date("2026-12-03T19:00:00Z")); }
    expect(of("startCall")).toEqual([]);
  });

  it("only rings a number that is the rep's own", async () => {
    await expect(as(repA, (q) => RC.setRingFrom(q, repA, "+15125550142"))).rejects.toThrow(/your own/);
    await as(repA, (q) => RC.setRingFrom(q, repA, "+18555551264"));
    expect((await as(repA, (q) => RC.myLine(q)) as { ringFrom: string }).ringFrom).toBe("+18555551264");
    await as(repA, (q) => RC.setRingFrom(q, repA, "+16505550100"));
  });

  it("takes in no recording or transcript until the owner confirms RingCentral's recording announcement", async () => {
    const addr = await addressOf(repA);
    await makeLead(a, repA.userId, "+15125550142");
    await post(addr, event({ session: "s-rec", ext: "400100", code: "Disconnected", from: "+16505550100", to: "+15125550142" }));
    const h = RC.rcJobHandlers();
    await h["ringcentral.callLog"]({ id: 1, providerKey: "RingCentral", payload: (await jobFor("ringcentral.callLog", "s-rec"))! });
    expect(of("recordCallEvent").at(-1)).toMatchObject({ kind: "completed", durationSec: 184 });
    expect(of("saveRecording")).toEqual([]);
    expect(await jobFor("ringcentral.insights", "s-rec")).toBeUndefined();

    await expect(as(repA, (q) => RC.setAnnouncementConfirmed(q, repA, true))).rejects.toBeInstanceOf(ForbiddenError);
    await as(ownerA, (q) => RC.setAnnouncementConfirmed(q, ownerA, true));
    expect((await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'calling.recording_announcement_confirmed'", [a])).length).toBe(1);

    await h["ringcentral.callLog"]({ id: 2, providerKey: "RingCentral", payload: (await jobFor("ringcentral.callLog", "s-rec"))! });
    const [rec] = of("saveRecording");
    expect(rec).toMatchObject({ consentSource: "provider_announcement" });
    expect(String(rec.providerRef)).toMatch(/^RingCentral:[0-9a-f-]{36}:1662272004$/);
    await h["ringcentral.insights"]({ id: 3, providerKey: "RingCentral", payload: (await jobFor("ringcentral.insights", "s-rec"))! });
    expect(of("saveTranscript")).toEqual([expect.objectContaining({ text: expect.stringContaining("Send me the pricing."), providerSummary: "The lead asked for pricing.", nextSteps: ["Email pricing."] })]);
  });

  it("keeps looking for a RingSense transcript a few times, then stops quietly when the business has no licence", async () => {
    const addr = await addressOf(repA);
    await post(addr, event({ session: "s-nolicence", ext: "400100", code: "Disconnected", from: "+16505550100", to: "+15125550142" }));
    const h = RC.rcJobHandlers();
    await h["ringcentral.callLog"]({ id: 4, providerKey: "RingCentral", payload: (await jobFor("ringcentral.callLog", "s-nolicence"))! });
    for (let i = 0; i < RC.INSIGHTS_TRIES; i++) {
      const p = await jobFor("ringcentral.insights", "s-nolicence");
      await h["ringcentral.insights"]({ id: 5 + i, providerKey: "RingCentral", payload: p! });
    }
    const tries = await db<{ n: number }>("select count(*)::int n from integrations.jobs where operation = 'ringcentral.insights' and payload->>'session' = 's-nolicence'");
    expect(tries[0].n).toBe(RC.INSIGHTS_TRIES);
    expect(of("saveTranscript")).toEqual([]);
  });

  it("streams a recording only with the rep's connection from the listener's own business", async () => {
    const [c] = await db<{ id: string }>("select id from integrations.user_connections where user_id = $1", [repA.userId]);
    const got = await as(ownerA, (q) => RC.fetchRcRecording(q, `RingCentral:${c.id}:1662272004`));
    expect(got?.contentType).toBe("audio/mpeg");
    expect(await as(repB, (q) => RC.fetchRcRecording(q, `RingCentral:${c.id}:1662272004`))).toBeNull();
    expect(await as(ownerA, (q) => RC.fetchRcRecording(q, "RingCentral:../../x"))).toBeNull();
  });

  it("renews subscriptions before they lapse and re-creates one RingCentral dropped", async () => {
    await db("update integrations.ringcentral_lines set subscription_expires_at = now() + interval '2 days' where user_id = $1", [rep2A.userId]);
    const [l] = await db<{ subscription_id: string }>("select subscription_id from integrations.ringcentral_lines where user_id = $1", [repB.userId]);
    subscriptions.delete(l.subscription_id);
    await db("update integrations.ringcentral_lines set subscription_expires_at = now() + interval '1 day' where user_id = $1", [repB.userId]);
    const r = await RC.renewSubscriptions();
    expect(r).toEqual({ renewed: 2, failed: 0 });
    const lines = await db<{ user_id: string; subscription_id: string; subscription_expires_at: Date }>("select user_id, subscription_id, subscription_expires_at from integrations.ringcentral_lines where user_id = any($1)", [[rep2A.userId, repB.userId]]);
    for (const x of lines) { expect(+x.subscription_expires_at).toBeGreaterThan(Date.now() + 300 * 86400_000); expect(subscriptions.has(x.subscription_id)).toBe(true); }
  });

  it("disconnects: stops the subscription, ends the RingCentral session and wipes the tokens", async () => {
    const addr = await addressOf(rep2A);
    await as(rep2A, (q) => RC.disconnectLine(q, rep2A));
    expect(reqs.some((r) => r.method === "DELETE" && r.url.includes("/restapi/v1.0/subscription/"))).toBe(true);
    expect(reqs.some((r) => r.url.endsWith("/restapi/oauth/revoke"))).toBe(true);
    expect(await as(rep2A, (q) => RC.myLine(q))).toEqual({ connected: false, available: true });
    expect(await post(addr, event({ session: "s-after", ext: "400200", code: "Setup", from: "+16505550200", to: "+15125550142" }))).toEqual({ status: 404 });
  });

  it("puts a click-to-call on the shared call record: one row, the lead, RingCentral's consent, and its recording played back", async () => {
    setCallLedger(); // the real shared call record
    try {
      const lead = await makeLead(a, repA.userId, "+15125550755", "Shared Lead");
      const { callRef } = await as(repA, (q) => RC.placeCall(q, repA, { leadId: lead, to: "+15125550755" }));
      const addr = await addressOf(repA);
      await post(addr, event({ session: "s-shared", ext: "400100", code: "Proceeding", origin: "RingOut", repDir: "Inbound", from: "+15125550755", to: "+16505550100" }));
      await post(addr, event({ session: "s-shared", ext: "400100", code: "Answered", origin: "RingOut", repDir: "Inbound", from: "+15125550755", to: "+16505550100" }));
      await post(addr, event({ session: "s-shared", ext: "400100", code: "Disconnected", origin: "RingOut", repDir: "Inbound", from: "+15125550755", to: "+16505550100" }));
      await RC.rcJobHandlers()["ringcentral.callLog"]({ id: 9, providerKey: "RingCentral", payload: (await jobFor("ringcentral.callLog", "s-shared"))! });
      const rows = await db<{ id: string; lead_id: string; user_id: string; status: string; external_id: string; consent_source: string; recording_status: string; credits: number }>(
        "select id, lead_id, user_id, status, external_id, consent_source, recording_status, credits from integrations.calls where lead_id = $1", [lead]);
      expect(rows).toEqual([expect.objectContaining({ id: callRef, lead_id: lead, user_id: repA.userId, status: "completed", external_id: "s-shared",
        consent_source: "provider_announcement", recording_status: "provider", credits: 0 })]);
      expect((await db("select 1 from platform.events_outbox where type = 'call.completed' and payload->>'callId' = $1", [callRef])).length).toBe(1);
      const audio = await as(ownerA, (q) => calling.recordingFor(q, callRef!));
      expect(audio?.contentType).toBe("audio/mpeg");
      expect(await as(repB, (q) => calling.recordingFor(q, callRef!))).toBeNull();
    } finally { setCallLedger(ledger); }
  });

  it("stops click-to-call and call intake when the owner turns RingCentral off", async () => {
    const lead = await makeLead(a, repA.userId, "+15125550461");
    await as(ownerA, (q) => RC.setBusinessUsesRingCentral(q, ownerA, false));
    try {
      await expect(as(repA, (q) => RC.placeCall(q, repA, { leadId: lead, to: "+15125550461" }))).rejects.toThrow(/turned on/);
      const addr = await addressOf(repA);
      await post(addr, event({ session: "s-off", ext: "400100", code: "Answered", from: "+16505550100", to: "+15125550461" }));
      expect(of("startCall")).toEqual([]);
      expect(of("recordExternalCall")).toEqual([]);
    } finally { await as(ownerA, (q) => RC.setBusinessUsesRingCentral(q, ownerA, true)); }
  });

  it("tells reps it isn't available while switched off", async () => {
    process.env.RINGCENTRAL_ADAPTER = "off";
    try {
      expect(() => OAuth.startConnect(rep2A, RCA.RC_KEY, "/sales")).toThrow(/switched on/);
      expect(await as(rep2A, (q) => RC.myLine(q))).toEqual({ connected: false, available: false });
    } finally { process.env.RINGCENTRAL_ADAPTER = "live"; }
  });
});
