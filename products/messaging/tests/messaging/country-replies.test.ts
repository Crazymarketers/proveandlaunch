import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/*
 * Replies per country (owner, 13 Dec 2026): networks carry a reply only to a short code or a phone number, never to a
 * sender name, and countries differ. The super admin says per country whether replies work and to which kind of
 * number; reply numbers can be given out only there; the composer asks whether "Reply STOP" will work.
 * Namibia (NA) is used so no other test's settings get in the way.
 */

const meta = { ip: "203.0.113.16", userAgent: "vitest country replies" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

let t: string, owner: Actor, admin: Actor, partner: string;
const option = (sender: string) => M.replyOption(owner, { country: "NA", sender });

beforeAll(async () => {
  t = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  // Its own approved short code, so the composer check (only the business's own senders, S-146) applies.
  for (const sender of ["33221", "44556", "264811234567"])
    await db("insert into messaging.sender_ids(tenant_id, sender, country, status) values ($1, $2, 'NA', 'approved')", [t, sender]);
  partner = randomUUID();
  await db("insert into messaging.partners(id, name, kind, host, port, currency, status) values ($1, $2, 'smpp', 'smsc.example.test', 2775, 'NAD', 'active')", [partner, `NA ${partner.slice(0, 8)}`]);
});

describe("replies per country", () => {
  it("are off until the super admin turns them on, and only they can", async () => {
    expect(await option("33221")).toBe("country");
    expect((await M.saveReplyNumber(admin, meta, { number: "33221", country: "NA", tenantId: t, partnerIds: [partner] })).ok).toBe(false);
    await expect(M.setCountryReplies(owner, meta, { country: "NA", replies: true, shortcode: true, longNumber: false, stopHelp: false })).rejects.toThrow(ForbiddenError);
    await expect(M.countryReplies(owner)).rejects.toThrow(ForbiddenError);
    // Replies need a kind of number, and nothing else can be on while replies are off.
    expect((await M.setCountryReplies(admin, meta, { country: "NA", replies: true, shortcode: false, longNumber: false, stopHelp: false })).ok).toBe(false);
    expect((await M.setCountryReplies(admin, meta, { country: "NA", replies: false, shortcode: false, longNumber: false, stopHelp: true })).ok).toBe(false);
    await expect(asOwner("insert into messaging.country_replies(country, replies) values ('ZZ', true)")).rejects.toThrow();
  });

  it("allow reply numbers only of the kinds the country carries", async () => {
    ok(await M.setCountryReplies(admin, meta, { country: "NA", replies: true, shortcode: true, longNumber: false, stopHelp: true, note: "Short codes only" }));
    expect((await M.countryReplies(admin)).find((c) => c.country === "NA")).toEqual(
      { country: "NA", replies: true, shortcode: true, longNumber: false, stopHelp: true, note: "Short codes only" });
    expect((await db("select 1 from platform.audit_log where action = 'sms.country_replies_set' and target_id = 'NA'")).length).toBe(1);
    expect((await M.saveReplyNumber(admin, meta, { number: "264811234567", country: "NA", tenantId: t, partnerIds: [partner] })).ok).toBe(false);
    ok(await M.saveReplyNumber(admin, meta, { number: "33221", country: "NA", tenantId: t, partnerIds: [partner] }));
    // Turning short codes off would strand the number given out: refused until it is moved.
    expect((await M.setCountryReplies(admin, meta, { country: "NA", replies: true, shortcode: false, longNumber: true, stopHelp: false })).ok).toBe(false);
  });

  it("tell the composer whether a reply can come back, and why not", async () => {
    expect(await option("33221")).toBe("yes");
    expect(await option("ShopNA")).toBe("sender");             // a sender name: networks carry no replies to it
    expect(await option("264811234567")).toBe("sender");       // phone numbers aren't carried here
    expect(await option("44556")).toBe("number");              // a short code the business has no reply number for
    expect(await option("55667")).toBe("sender");              // not one of the business's own numbers (S-146, S-416)
    // A number moved to the business in the last 72 hours shows nobody its replies yet (S-145).
    await asOwner("update messaging.reply_numbers set moved_at = now() where number = '33221'");
    expect(await option("33221")).toBe("number");
    await asOwner("update messaging.reply_numbers set moved_at = null where number = '33221'");
    expect(await M.replyOption(owner, { country: "BW", sender: "33221" })).toBe("country");
  });
});
