import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as B from "@/modules/business/commands";
import { getLogo, hasLogo, sniffImage } from "@/modules/business/settings";
import { dashboard } from "@/modules/business/overview";
import { ForbiddenError } from "@/modules/identity/errors";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../helpers/fixtures";
import type { Actor } from "@/modules/identity/permissions";

/**
 * The business's logo on Settings → Branding (migration 0078): owner only, checked by its bytes, audited, kept to the
 * business (RLS), refused by the database too, and it ticks the dashboard's "Add your logo and colour" step.
 */

const meta = { ip: "203.0.113.31", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const audit = async (t: string) => (await db("select * from platform.audit_log where tenant_id = $1 and action = 'settings.logo_changed' order by id desc limit 1", [t]))[0];

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

let tenant: string, other: string, owner: Actor, sales: Actor, marketing: Actor, otherOwner: Actor;
const as = <T>(a: Actor, f: Parameters<typeof withTenant<T>>[1]) => withTenant({ tenantId: a.tenantId!, userId: a.userId, role: a.role as "owner" }, f);

beforeAll(async () => {
  tenant = await makeTenant("Logo Co " + randomUUID().slice(0, 4));
  other = await makeTenant("Other Logo " + randomUUID().slice(0, 4));
  owner = { userId: await makeUser(tenant, "owner"), tenantId: tenant, role: "owner" };
  sales = { userId: await makeUser(tenant, "sales"), tenantId: tenant, role: "sales" };
  marketing = { userId: await makeUser(tenant, "marketing_lead"), tenantId: tenant, role: "marketing_lead" };
  otherOwner = { userId: await makeUser(other, "owner"), tenantId: other, role: "owner" };
});

describe("the business's logo", () => {
  it("knows PNG, JPEG and WebP by their first bytes, and nothing else", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(JPEG)).toBe("image/jpeg");
    expect(sniffImage(WEBP)).toBe("image/webp");
    expect(sniffImage(SVG)).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });

  it("the owner uploads one, audited; it shows as a data URL and ticks the dashboard step", async () => {
    const step = () => as(owner, async (q) => (await dashboard(q, tenant, owner.userId)).hasLogo);
    expect(await step()).toBe(false);
    for (const f of [JPEG, WEBP, PNG]) expect(await B.uploadLogo(owner, meta, { bytes: f, size: f.length })).toMatchObject({ ok: true });
    expect(await as(owner, (q) => getLogo(q, tenant))).toMatch(/^data:image\/png;base64,/);
    expect(await step()).toBe(true);
    expect((await audit(tenant)).metadata).toMatchObject({ field: "Logo", label: "Logo uploaded" });
  });

  it("refuses SVG, unknown files, empty files and anything over 100 KB", async () => {
    expect(await B.uploadLogo(owner, meta, { bytes: SVG, size: SVG.length })).toMatchObject({ ok: false, field: "logoFile" });
    expect(await B.uploadLogo(owner, meta, { bytes: new Uint8Array(), size: 0 })).toMatchObject({ ok: false, field: "logoFile" });
    const big = new Uint8Array(102_401); big.set(PNG);
    expect(await B.uploadLogo(owner, meta, { bytes: big, size: big.length })).toMatchObject({ ok: false, field: "logoFile" });
  });

  it("only the owner can change it: not sales, not marketing", async () => {
    await expect(B.uploadLogo(sales, meta, { bytes: PNG, size: PNG.length })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(B.uploadLogo(marketing, meta, { bytes: PNG, size: PNG.length })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(B.removeLogo(sales, meta)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("stays inside its own business (RLS)", async () => {
    expect(await as(otherOwner, (q) => hasLogo(q, tenant))).toBe(false);
    expect(await as(otherOwner, (q) => getLogo(q, tenant))).toBeNull();
    expect(await as(otherOwner, (q) => q.query("update business.settings set logo = null, logo_mime = null where tenant_id = $1", [tenant]).then((r) => r.rowCount))).toBe(0);
    expect(await as(owner, (q) => hasLogo(q, tenant))).toBe(true);
  });

  it("the database refuses a file type or size the app wouldn't, or a logo without its type", async () => {
    await expect(as(owner, (q) => q.query("update business.settings set logo_mime = 'image/svg+xml' where tenant_id = $1", [tenant]))).rejects.toThrow();
    await expect(as(owner, (q) => q.query("update business.settings set logo = $2 where tenant_id = $1", [tenant, Buffer.alloc(102_401)]))).rejects.toThrow();
    await expect(as(owner, (q) => q.query("update business.settings set logo_mime = null where tenant_id = $1", [tenant]))).rejects.toThrow();
  });

  it("removing it is audited and unticks the dashboard step", async () => {
    expect(await B.removeLogo(owner, meta)).toMatchObject({ ok: true });
    expect(await as(owner, (q) => getLogo(q, tenant))).toBeNull();
    expect(await as(owner, async (q) => (await dashboard(q, tenant, owner.userId)).hasLogo)).toBe(false);
    expect((await audit(tenant)).metadata).toMatchObject({ label: "Logo removed" });
  });
});
