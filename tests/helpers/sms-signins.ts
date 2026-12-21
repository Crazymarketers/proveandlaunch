/**
 * Test helpers for SMS credentials after migration 0106: the app can't insert SMS sign-ins or API keys any more (an
 * owner sets a person's SMS password through a definer function), so tests that need a credential for the gateway's
 * functions make one directly as the database owner.
 */
import { asOwner, makeUser } from "./fixtures";

/**
 * Makes an active SMS sign-in for a person of business `t` (a new owner when `userId` is left out) and returns its
 * id. The password hash is a placeholder: these tests call the gw_* functions, which never check it.
 */
export async function smsSignin(t: string, opts: { userId?: string; cidrs?: string[]; status?: string; classes?: string[] } = {}): Promise<string> {
  const userId = opts.userId ?? await makeUser(t, "owner");
  const [r] = await asOwner<{ id: string }>(`insert into messaging.smpp_logins(tenant_id, user_id, system_id, password_hash, allowed_cidrs, status, classes)
    values ($1, $2, 'pl' || substr(md5(random()::text), 1, 10), '$argon2id$v=19$m=19456,t=2,p=1$x$y', $3, $4, $5) returning id`,
    [t, userId, opts.cidrs ?? ["203.0.113.9/32"], opts.status ?? "active", opts.classes ?? ["transactional", "marketing"]]);
  return r.id;
}

/** Makes an old business API key switched on by hand (0106 revoked them all), for the tests that still cover it. */
export async function oldApiKey(t: string, mode: "live" | "test" = "live"): Promise<string> {
  const [r] = await asOwner<{ id: string }>(`insert into messaging.api_keys(tenant_id, prefix, secret_hash, mode, label)
    values ($1, substr(md5(random()::text), 1, 10), repeat('0', 64), $2, 'Old key') returning id`, [t, mode]);
  return r.id;
}
