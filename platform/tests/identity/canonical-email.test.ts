/**
 * One person, one account: a sign-up, invitation or new login can't get a second account by writing the same mailbox
 * another way (name+trial@gmail.com, n.a.m.e@gmail.com, NAME@googlemail.com). Those all reach one inbox, so without
 * this check one person could collect free trials and credits again and again, or come back after being removed.
 * Rules live in identity.canonical_email (migration 0088); these tests prove every place an account is made uses them.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { startSignup, verifySignupCode } from "@/platform/identity/signup";
import { completeSignup } from "@/platform/business/signup";
import { lookupInvitation, acceptInvitation } from "@/platform/identity/invitations";
import * as B from "@/platform/business/commands";
import { lastMailTo } from "@/shared/mail/mailer";
import { withPlatform } from "@/shared/db/tenant";
import type { Actor } from "@/platform/identity/permissions";
import type { Queryable } from "@/shared/db/client";
import { requestPasswordReset } from "@/platform/identity/password-reset";
import { insertLogin } from "@/platform/identity/staff-logins";
import { createTenantWithOwner } from "@/platform/identity/directory";
import { AccountExists } from "@/platform/identity/errors";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";

const meta = { ip: "198.51.100.61", userAgent: "vitest" };
/** A platform query, or a function run in a platform transaction. */
function db<T = Record<string, unknown>>(sql: string, args?: unknown[]): Promise<T[]>;
function db<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
function db(a: string | ((q: Queryable) => Promise<unknown>), args: unknown[] = []) {
  return withPlatform(PLATFORM_ACTOR, async (q) => typeof a === "string" ? (await q.query(a, args)).rows : a(q));
}
const canonical = async (e: string) => (await db<{ c: string }>("select identity.canonical_email($1) c", [e]))[0].c;
const local = () => `ngozi${randomUUID().slice(0, 8).replace(/-/g, "")}`;
const codeFrom = (to: string) => /\b(\d{6})\b/.exec(lastMailTo(to)!.text)![1];
const ip = () => `10.88.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

async function verified(addr: string) {
  const s = await startSignup({ name: "Ngozi Bello", email: addr, password: "a long sentence for a password", ip: ip() });
  if (s.status !== "code_sent") throw new Error("expected code_sent, got " + s.status);
  return s.token;
}

let owner: Actor;
beforeAll(async () => {
  await seedPriceBook();
  const t = await makeTenant();
  await db("update identity.tenants set plan_key = 'starter', seats = 50 where id = $1", [t]);
  owner = { userId: await makeUser(t, "owner", `${local()}@team.test`), tenantId: t, role: "owner" };
});

describe("the canonical form of an email address", () => {
  it("drops a +tag and the dots in a Gmail address, and treats googlemail.com as gmail.com", async () => {
    expect(await canonical("Name+trial@gmail.com")).toBe("name@gmail.com");
    expect(await canonical("n.a.m.e@gmail.com")).toBe("name@gmail.com");
    expect(await canonical(" N.A.ME+x+y@GoogleMail.com ")).toBe("name@gmail.com");
  });

  it("drops a +tag on every domain, because Outlook, iCloud, Proton, Fastmail and most company mail deliver it to the same inbox", async () => {
    for (const d of ["outlook.com", "hotmail.com", "live.com", "icloud.com", "proton.me", "fastmail.com", "harbourfoods.co.uk"]) {
      expect(await canonical(`ama+second@${d}`)).toBe(`ama@${d}`);
    }
  });

  it("keeps dots everywhere except Gmail, where they are real and different people", async () => {
    expect(await canonical("ama.mensah@outlook.com")).toBe("ama.mensah@outlook.com");
    expect(await canonical("ama.mensah@harbourfoods.co.uk")).toBe("ama.mensah@harbourfoods.co.uk");
  });

  it("drops a Yahoo disposable -keyword", async () => {
    expect(await canonical("kofi-shopping@yahoo.com")).toBe("kofi@yahoo.com");
    expect(await canonical("kofi-news@yahoo.co.uk")).toBe("kofi@yahoo.co.uk");
    expect(await canonical("kofi-news@ymail.com")).toBe("kofi@ymail.com");
  });

  it("treats one provider's sister domains as one mailbox (iCloud, Proton)", async () => {
    expect(await canonical("ama+x@me.com")).toBe("ama@icloud.com");
    expect(await canonical("ama@mac.com")).toBe("ama@icloud.com");
    expect(await canonical("ama@protonmail.com")).toBe("ama@proton.me");
    expect(await canonical("ama+y@pm.me")).toBe("ama@proton.me");
    expect(await canonical("ama@protonmail.ch")).toBe("ama@proton.me");
  });

  it("leaves internal no-email logins and odd shapes alone", async () => {
    expect(await canonical("front.desk+1@no-email.invalid")).toBe("front.desk+1@no-email.invalid");
    expect(await canonical("+only@gmail.com")).toBe("+only@gmail.com");
  });
});

describe("sign-up", () => {
  it("treats a +tag or dotted copy of an existing account as that account, without saying so (no enumeration)", async () => {
    const l = local();
    await makeUser((await makeTenant()), "owner", `${l}@gmail.com`);
    for (const variant of [`${l}+trial2@gmail.com`, `${l.slice(0, 3)}.${l.slice(3)}@gmail.com`, `${l}@googlemail.com`]) {
      const s = await startSignup({ name: "Someone", email: variant, password: "a long sentence for a password", ip: ip() });
      expect(s.status).toBe("code_sent");
      // The address as typed gets "you already have an account", never a code, so no second business can be made.
      expect(lastMailTo(variant)!.template).toBe("account_exists");
      if (s.status !== "code_sent") throw new Error();
      expect(await verifySignupCode(s.token, "123456")).toBe("wrong");
    }
  });

  it("lets only the first of two sign-ups for the same mailbox create a business", async () => {
    const l = local();
    const a = `${l}+one@gmail.com`, b = `${l}+two@gmail.com`;
    const ta = await verified(a);
    const tb = await verified(b);
    expect(await verifySignupCode(ta, codeFrom(a))).toBe("ok");
    expect(await verifySignupCode(tb, codeFrom(b))).toBe("ok");
    const first = await completeSignup(ta, { business: "First Co " + randomUUID().slice(0, 4), industry: "Retail", teamSize: "Just me", inviteEmail: null }, meta);
    expect(first.status).toBe("ok");
    expect(await completeSignup(tb, { business: "Second Co " + randomUUID().slice(0, 4), industry: "Retail", teamSize: "Just me", inviteEmail: null }, meta))
      .toEqual({ status: "email_taken" });
  });

  it("still signs up a genuinely new address", async () => {
    const addr = `${local()}+work@gmail.com`;
    await verified(addr);
    expect(lastMailTo(addr)!.template).toBe("signup_code");
  });
});

describe("team invitations and logins", () => {
  it("refuses to invite a +tag copy of someone who already has an account", async () => {
    const l = local();
    await makeUser((await makeTenant()), "sales", `${l}@outlook.com`);
    expect(await B.inviteMember(owner, meta, { name: "Kofi", email: `${l}+again@outlook.com`, role: "sales" }))
      .toMatchObject({ ok: false, field: "email" });
  });

  it("refuses to create a login for a dotted copy of someone who already has an account", async () => {
    const l = local();
    await makeUser((await makeTenant()), "sales", `${l}@gmail.com`);
    expect(await B.createMemberLogin(owner, meta, { name: "Kofi", login: `${l.slice(0, 2)}.${l.slice(2)}@gmail.com`, role: "sales" }))
      .toMatchObject({ ok: false, field: "login" });
  });

  it("won't join someone through an invitation once the same mailbox has an account another way", async () => {
    const l = local();
    const invited = `${l}+team@gmail.com`;
    expect(await B.inviteMember(owner, meta, { name: "Kofi", email: invited, role: "sales" })).toMatchObject({ ok: true });
    const link = /\/invite\/([\w-]+)/.exec(lastMailTo(invited)!.text)![1];
    expect(await lookupInvitation(link)).toMatchObject({ state: "open" });
    await makeUser((await makeTenant()), "sales", `${l}@gmail.com`);
    expect(await acceptInvitation(link, { name: "Kofi", password: "another long sentence here" }, meta)).toEqual({ status: "email_taken" });
  });
});

describe("the database itself", () => {
  it("refuses a second account for the same mailbox, whatever path inserts it", async () => {
    const l = local();
    const t = await makeTenant();
    await makeUser(t, "sales", `${l}@gmail.com`);
    await expect(makeUser(t, "sales", `${l.slice(0, 1)}.${l.slice(1)}+x@googlemail.com`)).rejects.toMatchObject({ code: "23505" });
    await expect(asOwner("insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1,$2,'X','sales','!','active')",
      [t, `${l}+y@gmail.com`])).rejects.toMatchObject({ code: "23505" });
  });

  it("refuses changing an email to a copy of someone else's mailbox, and allows other updates", async () => {
    const l = local();
    const t = await makeTenant();
    await makeUser(t, "sales", `${l}@gmail.com`);
    const other = await makeUser(t, "sales", `${local()}@gmail.com`);
    await expect(db("update identity.users set email = $2 where id = $1", [other, `${l}+z@gmail.com`])).rejects.toMatchObject({ code: "23505" });
    await db("update identity.users set name = 'Renamed' where id = $1", [other]);
  });

  it("stores the canonical form so the check uses an index", async () => {
    const l = local();
    const id = await makeUser((await makeTenant()), "sales", `${l.slice(0, 2)}.${l.slice(2)}+promo@gmail.com`);
    expect((await db<{ email_canonical: string }>("select email_canonical from identity.users where id = $1", [id]))[0].email_canonical).toBe(`${l}@gmail.com`);
    expect(await db("select 1 from pg_indexes where schemaname = 'identity' and tablename = 'users' and indexname = 'users_email_canonical'")).toHaveLength(1);
  });
});

describe("follow-ups from the review (S-202, S-204)", () => {
  it("sends a reset link to the account's own address when someone asks with a +tag or dotted copy of it (S-202)", async () => {
    const l = local();
    const real = `${l}@gmail.com`;
    await makeUser((await makeTenant()), "sales", real);
    await requestPasswordReset(`${l.slice(0, 2)}.${l.slice(2)}+forgot@gmail.com`);
    expect(lastMailTo(real)?.template).toBe("password_reset");
    // Nothing goes to the address as typed: the link only ever reaches the inbox on the account.
    expect(lastMailTo(`${l.slice(0, 2)}.${l.slice(2)}+forgot@gmail.com`)).toBeUndefined();
  });

  it("still sends nothing for an address with no account", async () => {
    const nobody = `${local()}+x@gmail.com`;
    await requestPasswordReset(nobody);
    expect(lastMailTo(nobody)).toBeUndefined();
    expect(lastMailTo(nobody.replace("+x", ""))).toBeUndefined();
  });

  it("turns a login that loses a race for the same mailbox into AccountExists, not a database error (S-204)", async () => {
    const l = local();
    const t = await makeTenant();
    await makeUser(t, "sales", `${l}@gmail.com`);
    await expect(db((q) => insertLogin(q, { tenantId: t, role: "sales", name: "Late", login: { kind: "email", value: `${l}+late@gmail.com` }, hash: "!" })))
      .rejects.toBeInstanceOf(AccountExists);
  });

  it("does the same when the console creates a business whose owner's mailbox was just taken (S-204)", async () => {
    const l = local();
    await makeUser((await makeTenant()), "sales", `${l}@gmail.com`);
    const pb = (await db<{ id: string }>("select id from admin.plans limit 1"))[0];
    await expect(db((q) => createTenantWithOwner(q, { name: "Race Co " + randomUUID().slice(0, 4), slug: "race-" + randomUUID().slice(0, 6), website: null, country: "GB",
      industry: null, planKey: "starter", planId: pb.id, seats: 5, products: { prove: false, launch: true, run: false, sms: false },
      owner: { name: "Late", email: `${l}+owner@gmail.com` }, inviteTokenHash: randomUUID(), invitedBy: PLATFORM_ACTOR.userId }))).rejects.toBeInstanceOf(AccountExists);
  });
});
