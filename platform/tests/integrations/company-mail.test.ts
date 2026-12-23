import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { generateKeyPairSync, createVerify, randomUUID } from "node:crypto";
import * as I from "@/platform/integrations";
import * as S from "@/products/launch/sales";
import * as CM from "@/platform/integrations/company-mail";
import * as B from "@/platform/business/commands";
import { hashToken } from "@/shared/security/crypto";
import {
  googleCompanyExchange, microsoftAdminConsentUrl, microsoftCompanyExchange, googleDelegatedToken, isDomain, GMAIL_SEND_SCOPE,
} from "@/platform/integrations/adapters/company-mail";
import { appOnlyToken, outlookMail } from "@/platform/integrations/adapters/outlook-mail";
import { setCatalogHttp } from "@/platform/integrations/catalog";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { ProviderError } from "@/platform/integrations/errors";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { encryptVault } from "@/shared/security/crypto";
import { withAnonymous, withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/**
 * The business's company email account (Google Workspace / Microsoft 365, connected once by the owner): only the owner
 * connects it, the organisation is proven by the provider's own token answer, one organisation belongs to one business,
 * each person sends only as their own work address, and no business sees another's connection.
 */
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const as = <T>(actor: Actor, fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, fn);
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const FOOTER = "Acme Dental LLC · 1400 Main St, Dallas, TX 75202\nNot interested? Reply “stop”.";
const signal = () => new AbortController().signal;
const jwt = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = { type: "service_account", client_email: "pl-mail@proveandlaunch.iam.gserviceaccount.com", client_id: "1234567890123456789",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };

// ---------- Faked Google and Microsoft ----------
type Call = { url: string; body: string | undefined; auth: string | null };
let calls: Call[] = [];
let google = { hd: "acme-co.com" as string | undefined, email: "it@acme-co.com", admin: true, delegated: true };
let ms = { tid: "11111111-2222-4333-8444-555555555555", consented: true, sendOk: true, wids: ["62e90394-69f5-4237-9190-012177145e10"] as string[] | undefined };
const res = (status: number, b: unknown) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(b) });
const http: Http = async (url, init) => {
  const h = init.headers as Record<string, string> | undefined;
  calls.push({ url, body: init.body as string | undefined, auth: h?.Authorization ?? h?.authorization ?? null });
  const form = new URLSearchParams(typeof init.body === "string" ? init.body : "");
  if (url === "https://oauth2.googleapis.com/token" && form.get("grant_type") === "authorization_code")
    return res(200, { access_token: "g-user", expires_in: 3600, id_token: jwt({ aud: "gid", email: google.email, email_verified: true, ...(google.hd ? { hd: google.hd } : {}) }) });
  if (url === "https://oauth2.googleapis.com/token" && form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer")
    return google.delegated ? res(200, { access_token: "g-delegated", expires_in: 3600 }) : res(401, { error: "unauthorized_client" });
  if (url.startsWith("https://admin.googleapis.com/admin/directory/v1/users/")) return google.admin ? res(200, { isAdmin: true }) : res(403, { error: { code: 403 } });
  if (url.startsWith("https://gmail.googleapis.com/gmail/v1/users/me/messages/send")) return res(200, { id: "gm1", threadId: "gt1" });
  if (url === "https://login.microsoftonline.com/organizations/oauth2/v2.0/token")
    return res(200, { access_token: "m-user", expires_in: 3600, id_token: jwt({ aud: "mid", tid: ms.tid, preferred_username: "it@contoso-x.com", ...(ms.wids ? { wids: ms.wids } : {}) }) });
  if (url === `https://login.microsoftonline.com/${ms.tid}/oauth2/v2.0/token`)
    return ms.consented ? res(200, { access_token: "m-app", expires_in: 3600 }) : res(401, { error: "invalid_client" });
  if (url.startsWith("https://graph.microsoft.com/v1.0/users/")) {
    if (!ms.sendOk) return res(401, { error: { code: "InvalidAuthenticationToken" } });
    if (url.endsWith("/send")) return res(202, {});
    if (url.includes("/mailFolders/inbox/messages")) return res(200, { value: [{ id: "r1", conversationId: "conv1", receivedDateTime: new Date().toISOString(),
      bodyPreview: "Sounds good, call me", from: { emailAddress: { address: "ana@prospect-b.test" } } }] });
    return res(201, { id: "AAMk1", conversationId: "conv1", internetMessageId: "<m1@contoso-x.com>" });
  }
  return res(404, {});
};

let envBefore: NodeJS.ProcessEnv;
let a: string, b: string, c: string;
let ownerA: Actor, repA: Actor, offRepA: Actor, ownerB: Actor, repB: Actor, ownerC: Actor;

async function vault(providerKey: string, secret: string) {
  const pid = (await db<{ id: string }>("select id from integrations.providers where key = $1", [providerKey]))[0].id;
  const ref = `vault://providers/${providerKey.toLowerCase()}/${randomUUID()}`;
  await db("insert into integrations.vault_secrets(ref, ciphertext) values ($1, $2)", [ref, encryptVault(secret)]);
  await db("insert into integrations.provider_keys(provider_id, prefix, last4, vault_ref) values ($1, '', 'cret', $2)", [pid, ref]);
}
async function makeLead(t: string, owner: string, email: string) {
  return withPlatform(PLATFORM_ACTOR, async (q) => {
    const tag = randomUUID().slice(0, 8);
    const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1,$2,'Acme','Software') returning id", [t, "co-" + tag])).rows[0].id;
    const ct = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name, title, email, verified) values ($1,$2,$3,'Lee Park','Ops lead',$4,true) returning id",
      [t, co, "p-" + tag, email])).rows[0].id;
    return (await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1,$2,$3,$4) returning id", [t, ct, co, owner])).rows[0].id;
  });
}
/** Walks the owner through the whole connect: start, the provider's redirect back, and (Microsoft) admin consent. */
async function connect(owner: Actor, key: string) {
  const start = await I.companyMailbox.start(owner, key);
  const state = new URL(start.url).searchParams.get("state")!;
  const first = await as(owner, (q) => I.companyMailbox.finish(q, owner, key, { code: "code-1", state, error: null, tenant: null, adminConsent: null, cookie: start.cookie }));
  if (!first.ok || !("next" in first)) return first;
  const st2 = new URL(first.next.url).searchParams.get("state")!;
  return as(owner, (q) => I.companyMailbox.finish(q, owner, key, { code: null, state: st2, error: null, tenant: ms.tid, adminConsent: "True", cookie: first.next.cookie }));
}

beforeAll(async () => {
  envBefore = { ...process.env };
  Object.assign(process.env, { GOOGLE_WORKSPACE_MAIL_ADAPTER: "live", MICROSOFT_365_MAIL_ADAPTER: "live", GOOGLE_CALENDAR_CLIENT_ID: "gid", MICROSOFT_CALENDAR_CLIENT_ID: "mid",
    APP_URL: "https://app.example.test", GOOGLE_WORKSPACE_SERVICE_ACCOUNT: JSON.stringify(SA) });
  setCatalogHttp(http);
  await vault("GoogleCalendar", "g-secret");
  await vault("Microsoft365", "m-secret");
  a = await makeTenant(); b = await makeTenant(); c = await makeTenant();
  ownerA = { userId: await makeUser(a, "owner", `owner.${randomUUID().slice(0, 6)}@acme-co.com`), tenantId: a, role: "owner" };
  repA = { userId: await makeUser(a, "sales", `rep.${randomUUID().slice(0, 6)}@acme-co.com`), tenantId: a, role: "sales" };
  offRepA = { userId: await makeUser(a, "sales", `rep.${randomUUID().slice(0, 6)}@gmail-like.test`), tenantId: a, role: "sales" };
  ownerB = { userId: await makeUser(b, "owner", `owner.${randomUUID().slice(0, 6)}@contoso-x.com`), tenantId: b, role: "owner" };
  repB = { userId: await makeUser(b, "sales", `rep.${randomUUID().slice(0, 6)}@contoso-x.com`), tenantId: b, role: "sales" };
  ownerC = { userId: await makeUser(c, "owner"), tenantId: c, role: "owner" };
  for (const o of [ownerA, ownerB]) ok(await S.saveSetup(o, meta, { section: "email", data: { footer: FOOTER } }));
});
afterAll(() => { process.env = envBefore; setCatalogHttp(undefined); });
beforeEach(() => {
  calls = [];
  google = { hd: "acme-co.com", email: "it@acme-co.com", admin: true, delegated: true };
  ms = { tid: "11111111-2222-4333-8444-555555555555", consented: true, sendOk: true, wids: ["62e90394-69f5-4237-9190-012177145e10"] };
});

describe("provider pieces", () => {
  it("refuses personal Google accounts and tokens meant for another app", async () => {
    google.hd = undefined;
    await expect(googleCompanyExchange(http, { clientId: "gid", clientSecret: "s" }, { code: "c", verifier: "v", redirectUri: "r" }, signal())).rejects.toThrow("personal");
    google.hd = "acme-co.com";
    await expect(googleCompanyExchange(http, { clientId: "someone-else", clientSecret: "s" }, { code: "c", verifier: "v", redirectUri: "r" }, signal())).rejects.toMatchObject({ kind: "auth" });
  });
  it("refuses personal Microsoft accounts (the consumer tenant)", async () => {
    ms.tid = "9188040d-6c67-4c5b-b112-36a304b66dad";
    await expect(microsoftCompanyExchange(http, { clientId: "mid", clientSecret: "s" }, { code: "c", verifier: "v", redirectUri: "r" }, signal())).rejects.toThrow("personal");
  });
  it("only builds admin consent for a real organisation id", () => {
    expect(() => microsoftAdminConsentUrl({ clientId: "mid", tenantId: "common", state: "s", redirectUri: "r" })).toThrow(ProviderError);
    expect(microsoftAdminConsentUrl({ clientId: "mid", tenantId: ms.tid, state: "s", redirectUri: "r" })).toContain(`/${ms.tid}/v2.0/adminconsent?`);
    expect(isDomain("acme-co.com")).toBe(true);
    expect(isDomain("acme-co.com/evil")).toBe(false);
  });
  it("signs the domain-wide delegation request with the service account key, for gmail.send and one person only", async () => {
    await googleDelegatedToken(http, "rep@acme-co.com", signal());
    const assertion = new URLSearchParams(calls[0].body).get("assertion")!;
    const [h, p, sig] = assertion.split(".");
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(sig, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toMatchObject({ iss: SA.client_email, sub: "rep@acme-co.com", scope: GMAIL_SEND_SCOPE, aud: "https://oauth2.googleapis.com/token" });
  });
  it("Microsoft company mode sends only as the mailbox the token was issued for, on /users/{address}", async () => {
    const mb = outlookMail({ http, appOnly: true });
    const m = { from: "rep@contoso-x.com", fromName: "Rep", to: "lee@prospect.test", subject: "Hi", text: "Hello", messageId: "<x@contoso-x.com>" };
    await expect(mb.send({ ...m, from: "ceo@contoso-x.com" }, { signal: signal(), token: appOnlyToken("m-app", "rep@contoso-x.com") })).rejects.toMatchObject({ kind: "bad_request" });
    await mb.send(m, { signal: signal(), token: appOnlyToken("m-app", "rep@contoso-x.com") });
    expect(calls.map((x) => x.url)).toContain("https://graph.microsoft.com/v1.0/users/rep%40contoso-x.com/messages");
    await expect(mb.send(m, { signal: signal(), token: "not-json" })).rejects.toMatchObject({ kind: "auth" });
  });
});

describe("connecting (owner only)", () => {
  it("lets only the owner start, and offers both accounts when switched on", async () => {
    await expect(I.companyMailbox.start(repA, "GoogleWorkspaceMail")).rejects.toThrow(ForbiddenError);
    expect(ok(await S.companyMailStatus(ownerC))).toMatchObject({ state: "not_connected", choices: [{ key: "GoogleWorkspaceMail" }, { key: "Microsoft365Mail" }] });
    await expect(S.companyMailStatus(repA)).rejects.toThrow(ForbiddenError);
    const s = await I.companyMailbox.start(ownerA, "GoogleWorkspaceMail");
    const u = new URL(s.url);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("redirect_uri")).toBe("https://app.example.test/api/company-mail/GoogleWorkspaceMail/callback");
    await expect(I.companyMailbox.start(ownerA, "Gmail")).rejects.toThrow();
  });

  it("refuses a forged, swapped or expired state, and a different person finishing it", async () => {
    const s = await I.companyMailbox.start(ownerA, "GoogleWorkspaceMail");
    const state = new URL(s.url).searchParams.get("state")!;
    const base = { code: "c", error: null, tenant: null, adminConsent: null };
    expect(await as(ownerA, (q) => I.companyMailbox.finish(q, ownerA, "GoogleWorkspaceMail", { ...base, state: "forged", cookie: s.cookie }))).toEqual({ ok: false, error: "mismatch" });
    expect(await as(ownerA, (q) => I.companyMailbox.finish(q, ownerA, "Microsoft365Mail", { ...base, state, cookie: s.cookie }))).toEqual({ ok: false, error: "expired" });
    expect(await as(ownerA, (q) => I.companyMailbox.finish(q, ownerA, "GoogleWorkspaceMail", { ...base, state, cookie: s.cookie }, Date.now() + 11 * 60_000))).toEqual({ ok: false, error: "expired" });
    expect(await as(ownerB, (q) => I.companyMailbox.finish(q, ownerB, "GoogleWorkspaceMail", { ...base, state, cookie: s.cookie }))).toEqual({ ok: false, error: "mismatch" });
    expect(await as(ownerA, (q) => I.companyMailbox.finish(q, ownerA, "GoogleWorkspaceMail", { ...base, state, error: "access_denied", cookie: s.cookie }))).toEqual({ ok: false, error: "denied" });
    expect(await db("select 1 from integrations.company_mail where tenant_id = $1", [a])).toHaveLength(0);
  });

  it("refuses Google sign-ins from personal accounts and from people who aren't Workspace admins", async () => {
    google.hd = undefined;
    expect(await connect(ownerA, "GoogleWorkspaceMail")).toEqual({ ok: false, error: "personal" });
    google.hd = "acme-co.com"; google.admin = false;
    expect(await connect(ownerA, "GoogleWorkspaceMail")).toEqual({ ok: false, error: "not_admin" });
    expect(await db("select 1 from integrations.company_mail where tenant_id = $1", [a])).toHaveLength(0);
  });

  it("Google: saved as waiting until the domain delegates, then Check access makes it active (audited)", async () => {
    google.delegated = false;
    expect(await connect(ownerA, "GoogleWorkspaceMail")).toEqual({ ok: true, status: "pending" });
    const st = ok(await S.companyMailStatus(ownerA));
    expect(st).toMatchObject({ state: "pending", directory: "acme-co.com", google: { clientId: SA.client_id, scope: GMAIL_SEND_SCOPE } });
    expect(JSON.stringify(st)).not.toContain("PRIVATE KEY");
    expect((await S.checkCompanyMail(ownerA)).ok).toBe(false);
    google.delegated = true;
    expect((await S.checkCompanyMail(ownerA)).ok).toBe(true);
    expect(ok(await S.companyMailStatus(ownerA))).toMatchObject({ state: "active" });
    const acts = (await db<{ action: string }>("select action from platform.audit_log where tenant_id = $1 and action like 'company_mail.%' order by id", [a])).map((r) => r.action);
    expect(acts).toEqual(["company_mail.connected", "company_mail.checked", "company_mail.checked"]);
    expect(JSON.stringify(await db("select metadata from platform.audit_log where tenant_id = $1 and action like 'company_mail.%'", [a]))).not.toMatch(/g-delegated|g-user|PRIVATE/);
  });

  it("Microsoft: refuses someone who can't grant the approval, even when the organisation approved us before", async () => {
    ms.wids = ["fe930be7-5e62-47db-91af-98c3a49a38b1"]; // User Administrator: can't grant Graph application permissions
    expect(await connect(ownerB, "Microsoft365Mail")).toEqual({ ok: false, error: "not_admin" });
    ms.wids = undefined; // the Entra app isn't set to send roles: fails closed
    expect(await connect(ownerB, "Microsoft365Mail")).toEqual({ ok: false, error: "not_admin" });
    expect(await db("select 1 from integrations.company_mail where tenant_id = $1", [b])).toHaveLength(0);
  });

  it("Microsoft: sign-in proves the organisation, admin consent is asked for that organisation only", async () => {
    const start = await I.companyMailbox.start(ownerB, "Microsoft365Mail");
    const state = new URL(start.url).searchParams.get("state")!;
    const first = await as(ownerB, (q) => I.companyMailbox.finish(q, ownerB, "Microsoft365Mail", { code: "c", state, error: null, tenant: null, adminConsent: null, cookie: start.cookie }));
    if (!first.ok || !("next" in first)) throw new Error("expected admin consent next");
    expect(first.next.url).toContain(`https://login.microsoftonline.com/${ms.tid}/v2.0/adminconsent?`);
    const st2 = new URL(first.next.url).searchParams.get("state")!;
    // An answer naming a different organisation than the one proven at sign-in is refused.
    expect(await as(ownerB, (q) => I.companyMailbox.finish(q, ownerB, "Microsoft365Mail", { code: null, state: st2, error: null, tenant: "99999999-2222-4333-8444-555555555555", adminConsent: "True", cookie: first.next.cookie })))
      .toEqual({ ok: false, error: "denied" });
    expect(await as(ownerB, (q) => I.companyMailbox.finish(q, ownerB, "Microsoft365Mail", { code: null, state: st2, error: null, tenant: ms.tid, adminConsent: "True", cookie: first.next.cookie })))
      .toEqual({ ok: true, status: "active" });
    expect(ok(await S.companyMailStatus(ownerB))).toMatchObject({ state: "active", key: "Microsoft365Mail", directory: ms.tid, google: null });
  });

  it("one organisation belongs to one business: another business can't connect it", async () => {
    expect(await connect(ownerC, "Microsoft365Mail")).toEqual({ ok: false, error: "taken" });
    expect(await connect(ownerC, "GoogleWorkspaceMail")).toEqual({ ok: false, error: "taken" });
    // Even straight in the database (the unique index holds across businesses although RLS hides the other row).
    await expect(as(ownerC, (q) => q.query("insert into integrations.company_mail(tenant_id, provider_key, directory, status, connected_by) values ($1, 'GoogleWorkspaceMail', 'acme-co.com', 'active', $2)",
      [c, ownerC.userId]))).rejects.toThrow();
  });
});

describe("row-level security", () => {
  it("a business sees only its own company account; reps can read it but never change it", async () => {
    expect((await as(ownerC, (q) => q.query("select * from integrations.company_mail"))).rows).toHaveLength(0);
    expect((await as(repA, (q) => q.query("select directory from integrations.company_mail"))).rows).toEqual([{ directory: "acme-co.com" }]);
    expect((await as(repA, (q) => q.query("update integrations.company_mail set directory = 'evil.com'"))).rowCount).toBe(0);
    expect((await as(repA, (q) => q.query("delete from integrations.company_mail"))).rowCount).toBe(0);
    await expect(as(repB, (q) => q.query("insert into integrations.company_mail(tenant_id, provider_key, directory, connected_by) values ($1, 'GoogleWorkspaceMail', 'b-co.com', $2)", [b, repB.userId]))).rejects.toThrow();
    expect((await as(ownerB, (q) => q.query("update integrations.company_mail set status = 'pending' where tenant_id = $1", [a]))).rowCount).toBe(0);
    expect(await db("select directory, status from integrations.company_mail where tenant_id = $1", [a])).toEqual([{ directory: "acme-co.com", status: "active" }]);
  });
});

describe("sending as each person", () => {
  it("a rep with no mailbox of their own sends from their own work address through Google Workspace", async () => {
    const mb = ok(await S.myMailboxStatus(repA)).mailbox;
    expect(mb).toMatchObject({ state: "connected", key: "GoogleWorkspaceMail", viaCompany: true, readsReplies: false });
    const lead = await makeLead(a, repA.userId, "lee@prospect-a.test");
    ok(await S.sendLeadEmail(repA, meta, { leadId: lead, subject: "Hello", body: "Quick question", asReply: false }));
    const jwtCall = calls.find((x) => x.body?.includes("jwt-bearer"))!;
    const sub = JSON.parse(Buffer.from(new URLSearchParams(jwtCall.body).get("assertion")!.split(".")[1], "base64url").toString()).sub;
    expect(sub).toBe((mb as { address: string }).address);
    const send = calls.find((x) => x.url.includes("/messages/send"))!;
    expect(send.auth).toBe("Bearer g-delegated");
    expect(Buffer.from(JSON.parse(send.body!).raw, "base64url").toString()).toContain(`From: `);
    expect(await db("select provider_key from integrations.mailbox_messages where tenant_id = $1 and user_id = $2", [a, repA.userId])).toEqual([{ provider_key: "GoogleWorkspaceMail" }]);
    const au = await db<{ metadata: Record<string, unknown> }>("select metadata from platform.audit_log where tenant_id = $1 and action = 'mailbox.email_sent' order by id desc limit 1", [a]);
    expect(au[0].metadata).toMatchObject({ providerKey: "GoogleWorkspaceMail", viaCompany: true });
  });

  it("refuses a person whose sign-in address isn't on the Workspace domain", async () => {
    expect(ok(await S.myMailboxStatus(offRepA)).mailbox).toMatchObject({ state: "not_connected", company: { reason: "off_domain" } });
    const lead = await makeLead(a, offRepA.userId, "kim@prospect-a.test");
    const r = await S.sendLeadEmail(offRepA, meta, { leadId: lead, subject: "Hello", body: "Quick question", asReply: false });
    expect(r).toMatchObject({ ok: false });
    expect(calls.some((x) => x.url.includes("gmail"))).toBe(false);
  });

  it("never sends as an address an owner typed into a login until the person proves it (security review 2026-12-07, M1)", async () => {
    // Any owner can make a login with any address. Named as the company's CEO, it must not send as the CEO.
    const ceo = `ceo.${randomUUID().slice(0, 6)}@acme-co.com`;
    const made = await B.createMemberLogin(ownerA, meta, { name: "Not the CEO", login: ceo, role: "sales" });
    expect(made.ok).toBe(true);
    const id = (await db<{ id: string }>("select id from identity.users where email = $1", [ceo]))[0].id;
    const fake: Actor = { userId: id, tenantId: a, role: "sales" };
    expect(ok(await S.myMailboxStatus(fake)).mailbox).toMatchObject({ state: "not_connected", company: { reason: "unverified" } });
    const lead = await makeLead(a, id, "pat@prospect-a.test");
    const before = calls.length;
    expect(await S.sendLeadEmail(fake, meta, { leadId: lead, subject: "Wire the money", body: "Today please", asReply: false })).toMatchObject({ ok: false });
    expect(calls.slice(before).some((x) => x.url.includes("gmail") || x.body?.includes("jwt-bearer"))).toBe(false);
    // The app can't mark it verified itself; only a reset link sent to that address can.
    await expect(withTenant({ tenantId: a, userId: ownerA.userId, role: "owner" }, (q) => q.query("update identity.users set email_verified = true where id = $1", [id]))).rejects.toThrow();
    const token = randomUUID();
    await asOwner("insert into identity.password_resets(user_id, token_hash, expires_at) values ($1, $2, now() + interval '10 minutes')", [id, hashToken(token)]);
    await withAnonymous((q) => q.query("select * from identity.reset_complete($1, 'x')", [hashToken(token)]));
    expect(ok(await S.myMailboxStatus(fake)).mailbox).toMatchObject({ state: "connected", viaCompany: true, address: ceo });
  });

  it("Microsoft 365: an app-only token for the business's organisation, sending on /users/{their address}", async () => {
    const lead = await makeLead(b, repB.userId, "ana@prospect-b.test");
    ok(await S.sendLeadEmail(repB, meta, { leadId: lead, subject: "Hello", body: "Quick question", asReply: false }));
    const me = (await db<{ email: string }>("select email::text from identity.users where id = $1", [repB.userId]))[0].email;
    expect(calls.some((x) => x.url === `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(me)}/messages`)).toBe(true);
    expect(calls.find((x) => x.url.startsWith("https://graph.microsoft.com"))!.auth).toBe("Bearer m-app");
  });

  it("reads Microsoft 365 replies for people sending through the company account (scheduled job)", async () => {
    const r = await I.myMailbox.syncReplies(500);
    expect(r.replies).toBeGreaterThanOrEqual(1);
    const me = (await db<{ email: string }>("select email::text from identity.users where id = $1", [repB.userId]))[0].email;
    expect(calls.some((x) => x.url.startsWith(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(me)}/mailFolders/inbox/messages`))).toBe(true);
    expect(await db("select provider_key from integrations.mailbox_messages where tenant_id = $1 and user_id = $2 and direction = 'in'", [b, repB.userId])).toEqual([{ provider_key: "Microsoft365Mail" }]);
    // Google Workspace sends with gmail.send only, so its senders are never queued for a reply check.
    expect(calls.some((x) => x.url.includes("gmail.googleapis.com/gmail/v1/users/me/threads"))).toBe(false);
  });

  it("a refusal while sending marks the company account for the owner to fix, and audits it", async () => {
    ms.sendOk = false;
    const lead = await makeLead(b, repB.userId, "ana2@prospect-b.test");
    const r = await S.sendLeadEmail(repB, meta, { leadId: lead, subject: "Hello", body: "Again", asReply: false });
    expect(r).toMatchObject({ ok: false });
    expect(await db("select status from integrations.company_mail where tenant_id = $1", [b])).toEqual([{ status: "needs_reconnect" }]);
    expect(await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'company_mail.refused'", [b])).toHaveLength(1);
    expect(ok(await S.myMailboxStatus(repB)).mailbox).toMatchObject({ state: "not_connected", company: { reason: "not_active" } });
  });

  it("the owner disconnects it (audited); reps can't", async () => {
    await expect(S.disconnectCompanyMail(repB)).rejects.toThrow(ForbiddenError);
    await expect(S.checkCompanyMail(repB)).rejects.toThrow(ForbiddenError);
    ok(await S.disconnectCompanyMail(ownerB));
    expect(await db("select 1 from integrations.company_mail where tenant_id = $1", [b])).toHaveLength(0);
    expect(await db("select 1 from platform.audit_log where tenant_id = $1 and action = 'company_mail.disconnected'", [b])).toHaveLength(1);
  });

  it("with the company accounts switched off, nothing changes for anyone", async () => {
    delete process.env.GOOGLE_WORKSPACE_MAIL_ADAPTER; delete process.env.MICROSOFT_365_MAIL_ADAPTER;
    try {
      expect(CM.companyMailChoices()).toEqual([]);
      expect(ok(await S.myMailboxStatus(repA)).mailbox.state).not.toBe("connected");
    } finally { process.env.GOOGLE_WORKSPACE_MAIL_ADAPTER = "live"; process.env.MICROSOFT_365_MAIL_ADAPTER = "live"; }
  });
});
