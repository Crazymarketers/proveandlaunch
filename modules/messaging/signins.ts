/**
 * SMS sign-ins: one platform SMS API (HTTP and SMPP), signed into by each person (owner, 21 Dec 2026: "Nobody can
 * create API. The admin has a universal API that is given to people ... with the username and password of the
 * business owner or their team members ... Based on the rules set by the owner of the business."; decision card the
 * same day: a separate SMS password, never the person's sign-in password).
 *
 * Only the owner sets, resets or switches off a person's SMS password (sms.allocate, owner only). The password is
 * made here, 8 characters because SMPP allows no more, shown once and kept only as an Argon2id hash. The database
 * functions messaging.set_sms_signin / set_sms_signin_state do the write and its audit entry in the same transaction,
 * and check again that the caller is the owner (migration 0106), because the app role can't write sign-ins itself.
 * Every send through a sign-in is recorded as that person, so their allowance and the owner's rules apply (S-221).
 */
import "server-only";
import { z } from "zod";
import type { Actor } from "@/modules/identity/permissions";
import { hashPassword } from "@/modules/identity/passwords";
import { listPeople, smsNameSource } from "@/modules/identity/directory";
import type { Queryable } from "@/shared/db/client";
import { asBusiness } from "./access";
import { normaliseCidr } from "./cidr";
import { newSmppPassword } from "./secrets";

type Done<T> = { ok: true; message: string; data: T };
type Failed = { ok: false; error: string; field?: string };
type Meta = { ip: string; userAgent: string };

/** One person's SMS sign-in as the owner (or the person) sees it. Never the password or its hash. */
export type SmsSignin = {
  userId: string; name: string; role: string;
  /** Null until the owner sets this person's first SMS password. */
  username: string | null;
  on: boolean;
  /** Addresses the sign-in may be used from (SMPP and HTTP). Empty means nobody, unless [anyAddress] is on. */
  addresses: string[];
  /** The owner chose to let the HTTP API take this sign-in from any address (S-340). SMPP always needs a listed one. */
  anyAddress: boolean;
  /** The super admin locked this sign-in (abuse); only the super admin lifts it, and the owner's switch can't (S-341). */
  lockedByPlatform: boolean;
  setAt: Date | null; lastUsedAt: Date | null;
};

type Row = { user_id: string; system_id: string; status: string; allowed_cidrs: string[]; password_changed_at: Date; last_used_at: Date | null;
  http_any: boolean; platform_locked: boolean };
const COLS = "user_id::text, system_id, status, allowed_cidrs, password_changed_at, last_used_at, http_any, platform_locked";
const toView = (p: { id: string; name: string; role: string }, r: Row | undefined): SmsSignin => ({
  userId: p.id, name: p.name, role: p.role, username: r?.system_id ?? null, on: r?.status === "active",
  addresses: r?.allowed_cidrs ?? [], anyAddress: r?.http_any ?? false, lockedByPlatform: r?.platform_locked ?? false, setAt: r?.password_changed_at ?? null, lastUsedAt: r?.last_used_at ?? null,
});

/** Everyone in the business with their SMS sign-in, for the owner's screen. */
export function smsSignins(actor: Actor): Promise<SmsSignin[]> {
  return asBusiness(actor, "sms.allocate", async (q, tenantId) => {
    const people = (await listPeople(q, tenantId)).filter((p) => p.status !== "disabled");
    const rows = new Map((await q.query<Row>(`select ${COLS} from messaging.smpp_logins where tenant_id = $1 and user_id is not null`, [tenantId]))
      .rows.map((r) => [r.user_id, r]));
    return people.map((p) => toView(p, rows.get(p.id)));
  });
}

/** The signed-in person's own SMS sign-in (username and state, never the password), for the Developers page. */
export function mySmsSignin(actor: Actor): Promise<SmsSignin> {
  return asBusiness(actor, "sms.send", async (q, tenantId) => {
    const r = (await q.query<Row>(`select ${COLS} from messaging.smpp_logins where tenant_id = $1 and user_id = $2`, [tenantId, actor.userId])).rows[0];
    return toView({ id: actor.userId, name: "", role: actor.role }, r);
  });
}

/**
 * The SMS username to try for a person: their platform username, else their email before the @, cut to SMPP's 15
 * characters and to the letters SMPP clients accept. Exported for its tests.
 */
export function smsUsernameBase(src: { username: string | null; email: string }): string {
  const raw = (src.username ?? src.email.split("@")[0] ?? "").toLowerCase().replace(/[^a-z0-9._-]/g, "").replace(/^[._-]+/, "");
  const base = raw.slice(0, 15);
  return base.length >= 4 ? base : (base + "sms0").slice(0, Math.max(4, base.length));
}

/** Tries each candidate username in turn: usernames are unique across every business, and the first may be taken. */
async function setWithFreeName(q: Queryable, userId: string, base: string, hash: string): Promise<string | null> {
  for (let i = 0; i < 20; i++) {
    const suffix = i === 0 ? "" : String(i + 1);
    const name = base.slice(0, 15 - suffix.length) + suffix;
    // A savepoint, so a taken name rolls back only this try and not the owner's whole transaction.
    await q.query("savepoint sms_name");
    try {
      const r = (await q.query<{ name: string }>("select messaging.set_sms_signin($1, $2, $3) name", [userId, name, hash])).rows[0];
      await q.query("release savepoint sms_name");
      return r.name;
    } catch (e) {
      await q.query("rollback to savepoint sms_name");
      if ((e as { code?: string }).code !== "23505") throw e;
    }
  }
  return null;
}

/**
 * Sets (or resets) one person's SMS password, making their sign-in the first time. Owner only. The new password is
 * returned once with the username; the old one stops working at once (connections already bound keep going until
 * they reconnect, and every batch still checks the person is allowed to send).
 */
export function setSmsPassword(actor: Actor, meta: Meta, input: unknown): Promise<Done<{ username: string; password: string }> | Failed> {
  void meta; // the database function writes the audit entry with the session's own actor
  return asBusiness(actor, "sms.allocate", async (q, tenantId) => {
    const p = z.object({ userId: z.string().uuid() }).strict().safeParse(input);
    if (!p.success) return { ok: false, error: "That person wasn't found." };
    const src = await smsNameSource(q, tenantId, p.data.userId);
    if (!src) return { ok: false, error: "That person wasn't found." };
    const password = newSmppPassword();
    const hash = await hashPassword(password);
    try {
      const username = await setWithFreeName(q, p.data.userId, smsUsernameBase(src), hash);
      if (!username) return { ok: false, error: "We couldn't find a free SMS username just now. Try again." };
      return { ok: true, message: "SMS password set. Copy it now: it won't be shown again.", data: { username, password } };
    } catch (e) {
      if ((e as { code?: string }).code === "42501") return { ok: false, error: "This person can't send texts. Give them the SMS service on Team first." };
      throw e;
    }
  });
}

const SetState = z.object({
  userId: z.string().uuid(),
  on: z.boolean(),
  addresses: z.array(z.string().max(60)).max(20).optional(),
  anyAddress: z.boolean().optional(),
}).strict();

/**
 * Switches a person's SMS sign-in on or off and sets the addresses it may be used from, and whether the HTTP API may
 * take it from any address (an explicit, audited choice: an 8-character password from anywhere is weak, S-340).
 * Owner only. Never lifts a super admin lock.
 */
export function setSmsSigninState(actor: Actor, meta: Meta, input: unknown): Promise<Done<undefined> | Failed> {
  void meta;
  return asBusiness(actor, "sms.allocate", async (q) => {
    const p = SetState.safeParse(input);
    if (!p.success) return { ok: false, error: p.error.issues[0]?.message ?? "Check the details and try again." };
    let cidrs: string[] | null = null;
    if (p.data.addresses) {
      cidrs = [];
      for (const a of p.data.addresses.map((x) => x.trim()).filter(Boolean)) {
        const n = normaliseCidr(a);
        if (!n) return { ok: false, error: `"${a}" isn't an address we can allow. Use an address like 203.0.113.7 or a range no wider than /8 (IPv4) or /16 (IPv6).`, field: "addresses" };
        if (!cidrs.includes(n)) cidrs.push(n);
      }
    }
    try {
      const r = (await q.query<{ ok: boolean }>("select messaging.set_sms_signin_state($1, $2, $3, $4) ok",
        [p.data.userId, p.data.on ? "active" : "disabled", cidrs, p.data.anyAddress ?? null])).rows[0];
      if (!r.ok) return { ok: false, error: "Set this person's SMS password first." };
    } catch (e) {
      if ((e as { code?: string }).code === "42501") return { ok: false, error: "This person can't send texts. Give them the SMS service on Team first." };
      throw e;
    }
    return { ok: true, message: p.data.on ? "SMS sign-in saved." : "SMS sign-in switched off. Sends with it are refused from now on.", data: undefined };
  });
}
