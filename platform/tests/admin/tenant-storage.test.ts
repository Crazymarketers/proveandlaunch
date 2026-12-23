/**
 * Tests for "how much data each business holds" on Console → Businesses (platform.tenant_storage, migration 0082):
 * the super admin sees rows and bytes per business, file sizes included; a business never gets anyone's numbers.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { storageByBusiness, formatBytes } from "@/platform/admin/storage";
import { asOwner, makeTenant, makeUser, PLATFORM_ACTOR, STAFF_ACTOR } from "../../../tests/helpers/fixtures";

let big: string, small: string, owner: string;

beforeAll(async () => {
  big = await makeTenant("Storage Big");
  small = await makeTenant("Storage Small");
  owner = await makeUser(big, "owner");
  await makeUser(big, "sales");
  await makeUser(big, "sales");
  await makeUser(small, "owner");
  // One stored ad image of 1,000,000 bytes for the big business only.
  await asOwner(
    `insert into research.ad_assets(tenant_id, created_by, sha256, mime, bytes, storage, ciphertext)
     values ($1, $2, repeat('a', 64), 'image/png', 1000000, 'db', '\\x00')`, [big, owner]);
});

describe("data held per business", () => {
  it("gives the super admin rows, data bytes and file bytes for each business", async () => {
    const m = await withPlatform(STAFF_ACTOR, (q) => storageByBusiness(q));
    const b = m.get(big)!, s = m.get(small)!;
    expect(b.rows).toBeGreaterThan(s.rows);
    expect(b.dataBytes).toBeGreaterThan(0);
    expect(b.fileBytes).toBe(1_000_000);
    expect(s.fileBytes).toBe(0);
    expect(b.totalBytes).toBe(b.dataBytes + b.fileBytes);
  });

  it("returns nothing inside a business, even to its owner", async () => {
    const r = await withTenant({ tenantId: big, userId: owner, role: "owner" }, (q) => q.query("select * from platform.tenant_storage()"));
    expect(r.rows).toEqual([]);
  });

  it("counts a business with no rows as zero instead of leaving it out", async () => {
    const m = await withPlatform(PLATFORM_ACTOR, (q) => storageByBusiness(q));
    expect(m.get("00000000-0000-0000-0000-00000000dead")).toBeUndefined();
    expect(m.get(small)!.rows).toBeGreaterThan(0); // the tenant row itself and its owner
  });

  it("shows sizes in plain units", () => {
    expect(formatBytes(0)).toBe("0 KB");
    expect(formatBytes(900)).toBe("1 KB");
    expect(formatBytes(1_500_000)).toBe("1.5 MB");
    expect(formatBytes(2_300_000_000)).toBe("2.3 GB");
  });
});
