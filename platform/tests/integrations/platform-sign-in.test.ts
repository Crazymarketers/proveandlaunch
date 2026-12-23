import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createHash } from "node:crypto";
import * as P from "@/platform/integrations/platform-oauth";
import { PLATFORM_SIGN_IN, authorizeUrl, exchangeCode } from "@/platform/integrations/adapters/platform-sign-in";
import { apolloAdapter, type Http } from "@/platform/integrations/adapters/apollo";
import { resolveMail, setCatalogHttp } from "@/platform/integrations/catalog";
import { ProviderError } from "@/platform/integrations/errors";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { decryptVaultBound } from "@/shared/security/crypto";
import { partners } from "@/platform/admin/console";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../tests/helpers/fixtures";

/**
 * "Sign in with <partner>" on the console: only the super admin, state and PKCE bound to them, tokens encrypted and never
 * shown, refreshed once under a lock, a refusal needs a new sign-in, every step audited. Partner calls use a fake network.
 */
const meta = { ip: "203.0.113.9", userAgent: "vitest" };
type Seen = { url: string; init: Parameters<Http>[1] };
let seen: Seen[] = [];
let tokenAnswer: (form: URLSearchParams, init: Parameters<Http>[1]) => { status: number; body: unknown } = () => ({ status: 200, body: {} });
const respond = (status: number, body: unknown) => ({ status, headers: { get: () => null }, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
const http: Http = async (url, init) => {
  seen.push({ url, init });
  if (url.endsWith("/oauth/revoke")) return respond(200, {});
  if (url.endsWith("/oauth/token")) { await new Promise((r) => setTimeout(r, 30)); const a = tokenAnswer(new URLSearchParams(init.body ?? ""), init); return respond(a.status, a.body); }
  if (url.endsWith("/emails")) return respond(200, { id: "em_1" });
  return respond(404, {});
};
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ENV = { RESEND_OAUTH_CLIENT_ID: "re-client-1", RESEND_OAUTH_CLIENT_SECRET: "re-secret-1", TELNYX_OAUTH_CLIENT_ID: "tx-client-1", TELNYX_OAUTH_CLIENT_SECRET: "tx-secret-1" };
let admin: Actor, admin2: Actor, owner: Actor;

/** Runs the sign-in to the end with the partner answering `answer`; returns the result. */
async function signIn(key = "Resend", answer = { access_token: "access-AAAA1111", refresh_token: "refresh-BBBB2222", expires_in: 900, scope: "emails:send" }, who: Actor = admin) {
  tokenAnswer = () => ({ status: 200, body: answer });
  const { url, cookie } = P.startPlatformSignIn(who, key, "Connect platform email");
  const state = new URL(url).searchParams.get("state");
  return P.finishPlatformSignIn(who, meta, key, { code: "code-123", state, error: null, cookie });
}

beforeAll(async () => {
  Object.assign(process.env, ENV, { APP_URL: "https://app.example.test" });
  setCatalogHttp(http);
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  admin2 = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  const t = await makeTenant();
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
});
afterAll(() => { setCatalogHttp(undefined); for (const k of Object.keys(ENV)) delete process.env[k]; delete process.env.RESEND_ADAPTER; });
beforeEach(async () => {
  seen = [];
  await asOwner("delete from integrations.platform_connections");
});

describe("who can sign the platform in", () => {
  it("only the super admin can start, finish, check or sign out; a business owner is refused on the server", async () => {
    expect(() => P.startPlatformSignIn(owner, "Resend", "x")).toThrow(ForbiddenError);
    await expect(P.finishPlatformSignIn(owner, meta, "Resend", { code: "c", state: "s", error: null, cookie: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(P.signOutPlatform(owner, meta, "Resend", "x")).rejects.toBeInstanceOf(ForbiddenError);
    await expect(P.checkPlatformSignIn(owner, meta, "Resend")).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("keeps the table from every business: a tenant can't read or write it, even with raw SQL", async () => {
    expect((await signIn()).ok).toBe(true);
    const ctx = { tenantId: owner.tenantId!, userId: owner.userId, role: "owner" as const };
    expect(await withTenant(ctx, async (q) => (await q.query("select count(*)::int n from integrations.platform_connections")).rows[0].n)).toBe(0);
    await expect(withTenant(ctx, (q) => q.query("insert into integrations.platform_connections(provider_key, access_ct) values ('Telnyx', 'x')"))).rejects.toThrow(/row-level security/);
  });

  it("needs a reason, our app's id and secret, an https APP_URL, and a partner that offers sign-in", () => {
    expect(() => P.startPlatformSignIn(admin, "Resend", "  ")).toThrow();
    expect(() => P.startPlatformSignIn(admin, "Lusha", "why")).toThrow(ProviderError);
    expect(() => P.startPlatformSignIn(admin, "Stripe", "why")).toThrow(ProviderError);
    delete process.env.RESEND_OAUTH_CLIENT_SECRET;
    expect(() => P.startPlatformSignIn(admin, "Resend", "why")).toThrow(/RESEND_OAUTH_CLIENT_SECRET/);
    process.env.RESEND_OAUTH_CLIENT_SECRET = ENV.RESEND_OAUTH_CLIENT_SECRET;
    process.env.APP_URL = "http://app.example.test";
    expect(() => P.startPlatformSignIn(admin, "Resend", "why")).toThrow(/https/);
    process.env.APP_URL = "https://app.example.test";
  });
});

describe("the sign-in address and the state cookie", () => {
  it("asks for the narrowest scope with PKCE S256 and our callback, and never puts the secret in the address", () => {
    const { url, cookie } = P.startPlatformSignIn(admin, "Resend", "why");
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://api.resend.com/oauth/authorize");
    expect(u.searchParams.get("client_id")).toBe("re-client-1");
    expect(u.searchParams.get("scope")).toBe("emails:send");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("redirect_uri")).toBe("https://app.example.test/api/console/oauth/Resend/callback");
    expect(url).not.toContain("re-secret-1");
    const st = P.readSignInState(cookie, "Resend")!;
    expect(u.searchParams.get("code_challenge")).toBe(createHash("sha256").update(st.v).digest("base64url"));
    expect(cookie).not.toContain(st.v);
  });

  it("puts Apollo's query after its # route and sends no PKCE (Apollo documents none)", () => {
    const url = authorizeUrl(PLATFORM_SIGN_IN.Apollo, { clientId: "ap", state: "st", codeChallenge: "ch", redirectUri: "https://app.example.test/cb" });
    expect(url.startsWith("https://app.apollo.io/#/oauth/authorize?")).toBe(true);
    expect(url).toContain("state=st");
    expect(url).not.toContain("code_challenge");
  });

  it("refuses a callback with the wrong state, from another super admin, for another partner, tampered or expired", async () => {
    tokenAnswer = () => ({ status: 200, body: { access_token: "access-AAAA1111", expires_in: 900, scope: "emails:send" } });
    const { url, cookie } = P.startPlatformSignIn(admin, "Resend", "why");
    const state = new URL(url).searchParams.get("state");
    expect(await P.finishPlatformSignIn(admin, meta, "Resend", { code: "c", state: "forged", error: null, cookie })).toEqual({ ok: false, error: "mismatch" });
    expect(await P.finishPlatformSignIn(admin2, meta, "Resend", { code: "c", state, error: null, cookie })).toEqual({ ok: false, error: "mismatch" });
    expect(await P.finishPlatformSignIn(admin, meta, "Telnyx", { code: "c", state, error: null, cookie })).toEqual({ ok: false, error: "expired" });
    expect(await P.finishPlatformSignIn(admin, meta, "Resend", { code: "c", state, error: null, cookie: cookie.slice(0, -4) + "AAAA" })).toEqual({ ok: false, error: "expired" });
    expect(await P.finishPlatformSignIn(admin, meta, "Resend", { code: "c", state, error: null, cookie }, Date.now() + P.SIGN_IN_TTL_MS + 1)).toEqual({ ok: false, error: "expired" });
    expect(await P.finishPlatformSignIn(admin, meta, "Resend", { code: null, state, error: "access_denied", cookie })).toEqual({ ok: false, error: "denied" });
    expect(seen.filter((s) => s.url.endsWith("/oauth/token"))).toHaveLength(0);
    expect(await db("select 1 from integrations.platform_connections")).toHaveLength(0);
  });
});

describe("finishing a sign-in", () => {
  it("swaps the code with the verifier and secret, stores the tokens encrypted and bound to the partner, and audits it without them", async () => {
    expect(await signIn()).toEqual({ ok: true, name: "Resend" });
    const tok = seen.find((s) => s.url === "https://api.resend.com/oauth/token")!;
    const form = new URLSearchParams(tok.init.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(form.get("client_secret")).toBe("re-secret-1"); // Resend: client_secret_post
    const [row] = await db<{ id: string; access_ct: string; refresh_ct: string; status: string; scopes: string[]; check_ok: boolean }>("select * from integrations.platform_connections where provider_key = 'Resend'");
    expect(row).toMatchObject({ status: "active", scopes: ["emails:send"], check_ok: true });
    expect(row.access_ct).not.toContain("access-AAAA1111");
    expect(decryptVaultBound(row.access_ct, "platform-sign-in:Resend:access")).toBe("access-AAAA1111");
    expect(() => decryptVaultBound(row.access_ct, "platform-sign-in:Telnyx:access")).toThrow();
    expect(() => decryptVaultBound(row.refresh_ct, "platform-sign-in:Resend:access")).toThrow();
    const audits = await db<{ action: string; reason: string; ip: string; metadata: unknown }>("select action, reason, ip, metadata from platform.audit_log where target_id = $1", [row.id]);
    expect(audits).toEqual([expect.objectContaining({ action: "partner.signed_in", reason: "Connect platform email", ip: "203.0.113.9" })]);
    expect(JSON.stringify(audits)).not.toMatch(/AAAA1111|BBBB2222|re-secret/);
    expect(await db("select 1 from platform.events_outbox where type = 'integration.connected' and payload->>'providerKey' = 'Resend'")).not.toHaveLength(0);
  });

  it("refuses a sign-in that didn't grant the sending scope, keeps nothing and ends the grant", async () => {
    expect(await signIn("Resend", { access_token: "access-XXXX0000", refresh_token: "refresh-XXXX0000", expires_in: 900, scope: "domains:read" })).toEqual({ ok: false, error: "scopes" });
    expect(await db("select 1 from integrations.platform_connections")).toHaveLength(0);
    expect(seen.some((s) => s.url.endsWith("/oauth/revoke"))).toBe(true);
  });

  it("reports a refused code as a failed sign-in and stores nothing", async () => {
    tokenAnswer = () => ({ status: 400, body: { error: "invalid_grant" } });
    const { url, cookie } = P.startPlatformSignIn(admin, "Resend", "why");
    expect(await P.finishPlatformSignIn(admin, meta, "Resend", { code: "bad", state: new URL(url).searchParams.get("state"), error: null, cookie })).toEqual({ ok: false, error: "failed" });
    expect(await db("select 1 from integrations.platform_connections")).toHaveLength(0);
  });

  it("sends Telnyx's client credentials with HTTP Basic, not in the body", async () => {
    expect((await signIn("Telnyx", { access_token: "tx-access-1111", refresh_token: "tx-refresh-2222", expires_in: 3600, scope: "admin" })).ok).toBe(true);
    const tok = seen.find((s) => s.url === "https://api.telnyx.com/v2/oauth/token")!;
    expect(tok.init.headers.authorization).toBe(`Basic ${Buffer.from("tx-client-1:tx-secret-1").toString("base64")}`);
    expect(new URLSearchParams(tok.init.body).get("client_secret")).toBeNull();
  });
});

describe("using and renewing the sign-in", () => {
  it("is what platform email sends with, ahead of a pasted key", async () => {
    process.env.RESEND_ADAPTER = "live";
    await signIn();
    const mailer = resolveMail("Resend")!;
    await mailer.send({ from: "a@mail.example.test", to: "b@example.test", subject: "s", html: "h", text: "t", template: "invite", idempotencyKey: "k1" }, new AbortController().signal);
    expect(seen.find((s) => s.url.endsWith("/emails"))!.init.headers.authorization).toBe("Bearer access-AAAA1111");
  });

  it("refreshes an expiring token once when calls arrive together, and keeps the rotated refresh token", async () => {
    await signIn("Resend", { access_token: "access-AAAA1111", refresh_token: "refresh-BBBB2222", expires_in: 60, scope: "emails:send" });
    let n = 0;
    tokenAnswer = (form) => { n++; expect(form.get("refresh_token")).toBe("refresh-BBBB2222"); return { status: 200, body: { access_token: "access-NEW-3333", refresh_token: "refresh-NEW-4444", expires_in: 900 } }; };
    const got = await Promise.all([P.platformToken("Resend"), P.platformToken("Resend"), P.platformToken("Resend")]);
    expect(got).toEqual(["access-NEW-3333", "access-NEW-3333", "access-NEW-3333"]);
    expect(n).toBe(1);
    const [row] = await db<{ refresh_ct: string }>("select refresh_ct from integrations.platform_connections where provider_key = 'Resend'");
    expect(decryptVaultBound(row.refresh_ct, "platform-sign-in:Resend:refresh")).toBe("refresh-NEW-4444");
  });

  it("marks a refused refresh 'sign in again', audits it, raises the event, then lets a pasted key take over", async () => {
    await signIn("Resend", { access_token: "access-AAAA1111", refresh_token: "refresh-BBBB2222", expires_in: 60, scope: "emails:send" });
    tokenAnswer = () => ({ status: 400, body: { error: "invalid_grant" } });
    await expect(P.platformToken("Resend")).rejects.toMatchObject({ kind: "auth" });
    const [row] = await db<{ id: string; status: string; check_ok: boolean }>("select id, status, check_ok from integrations.platform_connections where provider_key = 'Resend'");
    expect(row).toMatchObject({ status: "needs_reconnect", check_ok: false });
    expect(await db("select 1 from platform.audit_log where action = 'partner.sign_in_expired' and target_id = $1", [row.id])).toHaveLength(1);
    expect(await db("select 1 from platform.events_outbox where type = 'integration.connection_expired' and payload->>'providerKey' = 'Resend'")).not.toHaveLength(0);
    expect(await P.platformToken("Resend")).toBeNull();
  });

  it("keeps the sign-in through a partner outage and fails only that call, retryably", async () => {
    await signIn("Resend", { access_token: "access-AAAA1111", refresh_token: "refresh-BBBB2222", expires_in: 60, scope: "emails:send" });
    tokenAnswer = () => ({ status: 503, body: "down" });
    await expect(P.platformToken("Resend")).rejects.toMatchObject({ kind: "server" });
    expect((await db<{ status: string }>("select status from integrations.platform_connections where provider_key = 'Resend'"))[0].status).toBe("active");
  });

  it("renews a sign-in nobody used for a week, so a sliding refresh token never lapses", async () => {
    await signIn();
    await asOwner("update integrations.platform_connections set refreshed_at = now() - interval '8 days'");
    tokenAnswer = () => ({ status: 200, body: { access_token: "access-KEEP-5555", refresh_token: "refresh-KEEP-6666", expires_in: 900 } });
    expect(await P.renewPlatformSignIns()).toEqual({ renewed: 1, failed: 0 });
    expect(await P.renewPlatformSignIns()).toEqual({ renewed: 0, failed: 0 });
  });

  it("checks the sign-in on request (a renewal) and audits the check", async () => {
    await signIn();
    tokenAnswer = () => ({ status: 200, body: { access_token: "access-CHK-7777", expires_in: 900 } });
    expect(await P.checkPlatformSignIn(admin, meta, "Resend")).toEqual({ ok: true, message: "Resend sign-in works." });
    expect(await db("select 1 from platform.audit_log where action = 'key.checked' and metadata->>'field' = 'Resend'")).not.toHaveLength(0);
  });
});

describe("signing out", () => {
  it("ends the grant at the partner, wipes the tokens, keeps the row as a record and audits it", async () => {
    await signIn();
    expect(await P.signOutPlatform(admin, meta, "Resend", "Moving to a pasted key")).toEqual({ ok: true, message: "Signed out of Resend" });
    const revoke = seen.find((s) => s.url === "https://api.resend.com/oauth/revoke")!;
    expect(new URLSearchParams(revoke.init.body).get("token")).toBe("refresh-BBBB2222");
    const [row] = await db<{ id: string; status: string; access_ct: string; refresh_ct: string | null }>("select id, status, access_ct, refresh_ct from integrations.platform_connections");
    expect(row).toMatchObject({ status: "signed_out", access_ct: "", refresh_ct: null });
    expect(await db("select 1 from platform.audit_log where action = 'partner.signed_out' and reason = 'Moving to a pasted key' and target_id = $1", [row.id])).toHaveLength(1);
    expect(await P.platformToken("Resend")).toBeNull();
    await expect(asOwner("update integrations.platform_connections set access_ct = 'x' where id = $1", [row.id])).rejects.toThrow(/signed_out_empty/);
  });

  it("won't let the app delete the record", async () => {
    await signIn();
    await expect(db("delete from integrations.platform_connections")).rejects.toThrow(/permission denied/);
  });
});

describe("the console", () => {
  it("shows whether sign-in is set up and its state, never a token", async () => {
    await signIn();
    const list = await withPlatform({ userId: admin.userId }, (q) => partners(q));
    const resend = list.find((p) => p.key === "Resend")!;
    expect(resend.signIn).toMatchObject({ ready: true, clientIdEnv: "RESEND_OAUTH_CLIENT_ID", callback: "https://app.example.test/api/console/oauth/Resend/callback", state: { status: "active" } });
    expect(resend.keyCheck?.ok).toBe(true);
    expect(list.find((p) => p.key === "Lusha")?.signIn ?? null).toBeNull();
    expect(JSON.stringify(list)).not.toMatch(/AAAA1111|BBBB2222|re-secret-1/);
  });
});

describe("Apollo with a sign-in", () => {
  it("sends an access token as Bearer and a pasted key as x-api-key", async () => {
    const calls: Parameters<Http>[1][] = [];
    const fake: Http = async (_u, init) => { calls.push(init); return respond(200, { organizations: [], pagination: { total_entries: 0 } }); };
    const filters = { industry: "Dental clinics", sizes: [], regions: [], revenue: null, signals: [] } as never;
    await apolloAdapter({ apiKey: async () => "unused", credential: async () => ({ kind: "bearer", secret: "ap-token" }), http: fake }).findCompanies(filters, { signal: new AbortController().signal }).catch(() => undefined);
    await apolloAdapter({ apiKey: async () => "ap-master-key", http: fake }).findCompanies(filters, { signal: new AbortController().signal }).catch(() => undefined);
    expect(calls[0].headers.authorization).toBe("Bearer ap-token");
    expect(calls[0].headers["x-api-key"]).toBeUndefined();
    expect(calls[1].headers["x-api-key"]).toBe("ap-master-key");
  });

  it("reads a partner's token answer strictly: no access token is a server problem", async () => {
    const fake: Http = async () => respond(200, { token_type: "Bearer" });
    await expect(exchangeCode(PLATFORM_SIGN_IN.Apollo, fake, { clientId: "a", clientSecret: "b" }, { code: "c", verifier: "v", redirectUri: "https://x" }, new AbortController().signal))
      .rejects.toMatchObject({ kind: "server" });
  });
});

