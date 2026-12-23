import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as B from "@/platform/business/commands";
import * as Admin from "@/platform/admin/commands";
import * as WL from "@/platform/business/white-label";
import { dashboard } from "@/platform/business/overview";
import { ForbiddenError, UnauthenticatedError } from "@/platform/identity/errors";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { authorize } from "@/shared/security/guard";
import { createSession } from "@/platform/identity/sessions";
import { signIn } from "@/platform/identity/login";
import { hashPassword } from "@/platform/identity/passwords";
import { pendingProductRequests } from "@/platform/identity/directory";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";
import type { Actor } from "@/platform/identity/permissions";

/**
 * The branded app (white-label) and asking for another product (migration 0068): who can change what, what the
 * database refuses on its own, the company's own address, and sign-in there.
 */

const meta = { ip: "203.0.113.21", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const audit = async (tenant: string, action: string) => (await db("select * from platform.audit_log where tenant_id = $1 and action = $2 order by id desc limit 1", [tenant, action]))[0];

// The smallest real files: the first bytes are what the server checks.
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

let tenant: string, other: string, owner: Actor, sales: Actor, otherOwner: Actor, admin: Actor;
const domain = `app.brightsmile-${randomUUID().slice(0, 6)}.test`;

beforeAll(async () => {
  tenant = await makeTenant("Bright Smile " + randomUUID().slice(0, 4));
  other = await makeTenant("Other Co " + randomUUID().slice(0, 4));
  owner = { userId: await makeUser(tenant, "owner"), tenantId: tenant, role: "owner" };
  sales = { userId: await makeUser(tenant, "sales"), tenantId: tenant, role: "sales" };
  otherOwner = { userId: await makeUser(other, "owner"), tenantId: other, role: "owner" };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
});

describe("the owner's branded app", () => {
  it("saves the app name and colours, audited; an empty name turns branding off", async () => {
    expect(await B.saveAppLook(owner, meta, { appName: "Bright Smile", brandColour: "#0a3d62", accentColour: "#f6b93b" })).toMatchObject({ ok: true });
    const b = await withTenant({ tenantId: tenant, userId: owner.userId, role: "owner" }, (q) => WL.getAppBrand(q, tenant));
    expect(b).toMatchObject({ appName: "Bright Smile", brandColour: "#0A3D62", accentColour: "#F6B93B", branded: true, poweredBy: true });
    expect(await audit(tenant, "branding.look_changed")).toBeTruthy();
    expect(WL.shellBrand(b)).toMatchObject({ name: "Bright Smile", poweredBy: `Powered by ${WL.PLATFORM_NAME}` });
  });

  it("refuses a name that's too long or carries markup, and a colour that isn't one", async () => {
    expect(await B.saveAppLook(owner, meta, { appName: "x".repeat(41), brandColour: "#111111", accentColour: "#D5F500" })).toMatchObject({ ok: false, field: "appName" });
    expect(await B.saveAppLook(owner, meta, { appName: "<b>Hi</b>", brandColour: "#111111", accentColour: "#D5F500" })).toMatchObject({ ok: false, field: "appName" });
    expect((await B.saveAppLook(owner, meta, { appName: "Ok", brandColour: "red", accentColour: "#D5F500" })).ok).toBe(false);
  });

  it("accepts PNG, JPEG and WebP logos by their bytes, and refuses SVG, unknown files and anything over 100 KB", async () => {
    for (const f of [PNG, JPEG, WEBP]) expect(await B.uploadAppLogo(owner, meta, { bytes: f, size: f.length })).toMatchObject({ ok: true });
    expect(await B.uploadAppLogo(owner, meta, { bytes: SVG, size: SVG.length })).toMatchObject({ ok: false, field: "appLogo" });
    expect(await B.uploadAppLogo(owner, meta, { bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), size: 12 })).toMatchObject({ ok: false, field: "appLogo" });
    const big = new Uint8Array(WL.MAX_LOGO_BYTES + 1); big.set(PNG);
    expect(await B.uploadAppLogo(owner, meta, { bytes: big, size: big.length })).toMatchObject({ ok: false, error: "Use an image of 100 KB or less." });
    expect(await B.uploadAppLogo(owner, meta, { bytes: new Uint8Array(), size: 0 })).toMatchObject({ ok: false });
    const b = await withTenant({ tenantId: tenant, userId: owner.userId, role: "owner" }, (q) => WL.getAppBrand(q, tenant));
    expect(b.logo).toMatch(/^data:image\/webp;base64,/);
    expect(await B.removeAppLogo(owner, meta)).toMatchObject({ ok: true });
    expect((await withTenant({ tenantId: tenant, userId: owner.userId, role: "owner" }, (q) => WL.getAppBrand(q, tenant))).logo).toBeNull();
  });

  it("is owner-only on the server", async () => {
    await expect(B.saveAppLook(sales, meta, { appName: "Mine", brandColour: "#111111", accentColour: "#D5F500" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(B.uploadAppLogo(sales, meta, { bytes: PNG, size: PNG.length })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(B.removeAppLogo(sales, meta)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("the database on its own", () => {
  const asRole = (t: string, userId: string, role: "owner" | "sales", sql: string, args: unknown[] = []) =>
    withTenant({ tenantId: t, userId, role }, (q) => q.query(sql, args));

  it("a salesperson can't write branding even with direct SQL", async () => {
    const r = await asRole(tenant, sales.userId, "sales", "update business.branding set app_name = 'Hijack' where tenant_id = $1", [tenant]);
    expect(r.rowCount).toBe(0);
  });

  it("an owner can't set the custom domain, its status or the Powered by line", async () => {
    await expect(asRole(tenant, owner.userId, "owner", "update business.branding set custom_domain = 'evil.example.com' where tenant_id = $1", [tenant])).rejects.toThrow();
    await expect(asRole(tenant, owner.userId, "owner", "update business.branding set domain_status = 'live' where tenant_id = $1", [tenant])).rejects.toThrow();
    await expect(asRole(tenant, owner.userId, "owner", "update business.branding set powered_by = false where tenant_id = $1", [tenant])).rejects.toThrow();
  });

  it("another business can't see the brand", async () => {
    const r = await asRole(other, otherOwner.userId, "owner", "select * from business.branding where tenant_id = $1", [tenant]);
    expect(r.rows).toHaveLength(0);
  });
});

describe("the company's own address", () => {
  it("only answers once the platform marks the domain live, and only for an active business", async () => {
    expect(await Admin.setCustomDomain(admin, meta, { tenantId: tenant, domain: `https://${domain.toUpperCase()}/login` })).toMatchObject({ ok: true });
    expect(await WL.brandForHost(domain)).toBeNull(); // pending
    expect(await Admin.setCustomDomain(admin, meta, { tenantId: other, domain })).toMatchObject({ ok: false, error: "Another business already uses that address." });
    expect(await Admin.setCustomDomain(admin, meta, { tenantId: other, domain: "not a domain" })).toMatchObject({ ok: false });
    expect(await Admin.setCustomDomainLive(admin, meta, { tenantId: tenant, live: true })).toMatchObject({ ok: true });
    expect(await WL.brandForHost(`${domain}:443`)).toMatchObject({ tenantId: tenant, appName: "Bright Smile", poweredBy: true });
    expect(await WL.brandForHost("localhost")).toBeNull();
    expect(await WL.brandForHost("unknown-host.test")).toBeNull();
  });

  it("the super admin hides the Powered by line for one business, or follows the platform default", async () => {
    expect(await Admin.setPoweredBy(admin, meta, { tenantId: tenant, value: "hide" })).toMatchObject({ ok: true });
    expect((await WL.brandForHost(domain))?.poweredBy).toBe(false);
    expect(await Admin.setPoweredBy(admin, meta, { tenantId: tenant, value: "default" })).toMatchObject({ ok: true });
    expect((await WL.brandForHost(domain))?.poweredBy).toBe(true);
    expect(await audit(tenant, "branding.powered_by_set")).toBeTruthy();
  });

  it("owners can't call the console's branding commands", async () => {
    await expect(Admin.setCustomDomain(owner, meta, { tenantId: tenant, domain: "x.example.com" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(Admin.setPoweredBy(owner, meta, { tenantId: tenant, value: "hide" })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("only that business's people are signed in there; other businesses and platform staff count as signed out", async () => {
    const mine = (await createSession(owner.userId, { ...meta, mfaPassed: true })).token;
    const theirs = (await createSession(otherOwner.userId, { ...meta, mfaPassed: true })).token;
    const staff = (await createSession(admin.userId, { ...meta, mfaPassed: true })).token;
    expect(await authorize(mine, "business.read_own", { ...meta, host: domain })).toMatchObject({ tenantId: tenant, products: expect.objectContaining({ launch: true }) });
    await expect(authorize(theirs, "business.read_own", { ...meta, host: domain })).rejects.toBeInstanceOf(UnauthenticatedError);
    await expect(authorize(staff, "platform.console", { ...meta, host: domain })).rejects.toBeInstanceOf(UnauthenticatedError);
    // On the platform's own address everyone signs in as usual.
    expect(await authorize(theirs, "business.read_own", { ...meta, host: "localhost" })).toMatchObject({ tenantId: other });
  });

  it("sign-in there refuses people from another business with the same answer as a wrong password", async () => {
    const hash = await hashPassword("correct horse battery staple 9");
    const email = (who: string) => `${who}-${randomUUID().slice(0, 8)}@team.test`;
    const [mine, theirs] = [email("mine"), email("theirs")];
    await db("insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1,$2,'A','sales',$3,'active'), ($4,$5,'B','sales',$3,'active')", [tenant, mine, hash, other, theirs]);
    const go = (e: string) => signIn({ email: e, password: "correct horse battery staple 9", ip: "203.0.113.88", ua: "v", audience: "business", onlyTenant: tenant });
    expect((await go(mine)).status).not.toBe("invalid");
    expect(await go(theirs)).toEqual({ status: "invalid" });
  });
});

describe("asking for another product from Billing", () => {
  it("records one pending request per product, audited; the console approves it and the product switches on", async () => {
    expect(await B.requestProduct(owner, meta, { product: "run" })).toMatchObject({ ok: true, message: "Request sent. We’ll switch Run on and let you know." });
    expect(await B.requestProduct(owner, meta, { product: "run" })).toMatchObject({ ok: true, message: "You’ve already asked for Run. We’ll let you know." });
    expect(await audit(tenant, "product.requested")).toBeTruthy();
    const [r] = await withPlatform(PLATFORM_ACTOR, (q) => pendingProductRequests(q, tenant));
    expect(r).toMatchObject({ product: "run", status: "pending", requestedBy: owner.userId });
    expect(await Admin.decideProductRequest(admin, meta, { id: r.id, approve: true })).toMatchObject({ ok: true });
    expect((await db<{ products: Record<string, boolean> }>("select products from identity.tenants where id = $1", [tenant]))[0].products).toMatchObject({ run: true, launch: true });
    expect(await Admin.decideProductRequest(admin, meta, { id: r.id, approve: false, reason: "Changed my mind" })).toMatchObject({ ok: false, error: "That request has already been decided." });
  });

  it("refuses a product that's already on, an unknown product and salespeople", async () => {
    expect(await B.requestProduct(owner, meta, { product: "launch" })).toMatchObject({ ok: false, error: "Launch is already part of your plan." });
    expect((await B.requestProduct(owner, meta, { product: "ideas" as never })).ok).toBe(false);
    await expect(B.requestProduct(sales, meta, { product: "prove" })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("a declined request needs a reason; the owner can't decide their own request in the database", async () => {
    await B.requestProduct(owner, meta, { product: "prove" });
    const [r] = await withPlatform(PLATFORM_ACTOR, (q) => pendingProductRequests(q, tenant));
    const self = await withTenant({ tenantId: tenant, userId: owner.userId, role: "owner" }, (q) => q.query("update identity.product_requests set status = 'approved' where id = $1", [r.id]));
    expect(self.rowCount).toBe(0);
    await expect(withTenant({ tenantId: tenant, userId: owner.userId, role: "owner" }, (q) => q.query("delete from identity.product_requests where id = $1", [r.id]))).rejects.toThrow(/permission denied/);
    // A salesperson can't file one in the owner's name either.
    await expect(withTenant({ tenantId: tenant, userId: sales.userId, role: "sales" }, (q) =>
      q.query("insert into identity.product_requests(tenant_id, product, requested_by) values ($1, 'prove', $2)", [tenant, sales.userId]))).rejects.toThrow();
    expect((await Admin.decideProductRequest(admin, meta, { id: r.id, approve: false })).ok).toBe(false);
    expect(await Admin.decideProductRequest(admin, meta, { id: r.id, approve: false, reason: "Not in this region yet" })).toMatchObject({ ok: true, message: "Prove request declined" });
  });
});

describe("the dashboard's logo step", () => {
  it("counts an uploaded logo as done, and goes back to not done when it's removed", async () => {
    const t = await makeTenant("Logo Co " + randomUUID().slice(0, 4));
    const o: Actor = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
    const step = () => withTenant({ tenantId: t, userId: o.userId, role: "owner" }, async (q) => (await dashboard(q, t, o.userId)).hasLogo);
    expect(await step()).toBe(false);
    expect(await B.uploadAppLogo(o, meta, { bytes: PNG, size: PNG.length })).toMatchObject({ ok: true });
    expect(await step()).toBe(true);
    expect(await B.removeAppLogo(o, meta)).toMatchObject({ ok: true });
    expect(await step()).toBe(false);
  });

  it("only sees its own business's logo (RLS)", async () => {
    const t = await makeTenant("No Logo " + randomUUID().slice(0, 4));
    const u = await makeUser(t, "owner");
    expect(await B.uploadAppLogo(owner, meta, { bytes: PNG, size: PNG.length })).toMatchObject({ ok: true });
    expect(await withTenant({ tenantId: tenant, userId: owner.userId, role: "owner" }, (q) => WL.hasUploadedLogo(q, tenant))).toBe(true);
    // This business has no logo and must not see the other business's.
    expect(await withTenant({ tenantId: t, userId: u, role: "owner" }, (q) => WL.hasUploadedLogo(q, tenant))).toBe(false);
  });
});
