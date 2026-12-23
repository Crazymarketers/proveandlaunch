import { describe, it, expect } from "vitest";
import { hashPassword, verifyPassword, validateNewPassword } from "@/platform/identity/passwords";
import { checkLock, LOCK } from "@/shared/security/rate-limit";
import { withAnonymous } from "@/shared/db/tenant";
import { randomUUID } from "node:crypto";

describe("Argon2id password hashing", () => {
  it("uses Argon2id with the OWASP parameters", async () => {
    const h = await hashPassword("correct horse battery staple");
    expect(h.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
  });
  it("salts every hash", async () => {
    expect(await hashPassword("same password 123")).not.toBe(await hashPassword("same password 123"));
  });
  it("verifies the right password and rejects the wrong one", async () => {
    const h = await hashPassword("correct horse battery staple");
    expect(await verifyPassword(h, "correct horse battery staple")).toBe(true);
    expect(await verifyPassword(h, "Correct horse battery staple")).toBe(false);
  });
  it("returns false (not an exception) for a malformed hash", async () => {
    expect(await verifyPassword("x", "anything")).toBe(false);
    expect(await verifyPassword("$argon2id$v=19$m=19456,t=2,p=1$bad$bad", "anything")).toBe(false);
    expect(await verifyPassword("$argon2i$v=19$m=19456,t=2,p=1$//V3on0rEQW11dewwhGxag$bSZ6ZJg0kZFk1CU0WGJqFKfzYCTWgBWmeuK9iGvI6vE", "correct horse battery staple")).toBe(false);
  });
  it("still verifies hashes made by the earlier native library", async () => {
    // Made with @node-rs/argon2 (same parameters) before the move to WebAssembly for Cloudflare Workers.
    const old = "$argon2id$v=19$m=19456,t=2,p=1$//V3on0rEQW11dewwhGxag$bSZ6ZJg0kZFk1CU0WGJqFKfzYCTWgBWmeuK9iGvI6vE";
    expect(await verifyPassword(old, "correct horse battery staple")).toBe(true);
    expect(await verifyPassword(old, "correct horse battery stapl")).toBe(false);
  });
  it("refuses stored parameters far outside the expected range", async () => {
    expect(await verifyPassword("$argon2id$v=19$m=99999999,t=2,p=1$//V3on0rEQW11dewwhGxag$bSZ6ZJg0kZFk1CU0WGJqFKfzYCTWgBWmeuK9iGvI6vE", "x")).toBe(false);
  });
});

describe("new password rules", () => {
  it("needs at least 12 characters", async () => {
    expect(await validateNewPassword("short1!", { breachCheck: async () => false })).toContain("Use at least 12 characters");
  });
  it("refuses a breached password", async () => {
    expect(await validateNewPassword("password12345", { breachCheck: async () => true })).toContain(
      "This password has appeared in a data breach. Choose another.",
    );
  });
  it("accepts a long, unbreached password", async () => {
    expect(await validateNewPassword("lime ink off-white anton", { breachCheck: async () => false })).toEqual([]);
  });
  it("still accepts the password if the breach service is down (fails open, logged)", async () => {
    expect(await validateNewPassword("lime ink off-white anton", { breachCheck: async () => { throw new Error("down"); } })).toEqual([]);
  });
});

describe("login lockout", () => {
  const fail = (email: string, ip: string) =>
    withAnonymous((q) => q.query("select identity.record_login_attempt($1, $2, false)", [email, ip]));

  it(`locks an email for the address that failed after ${LOCK.maxPerPair} failures in ${LOCK.windowMinutes} minutes`, async () => {
    const email = `lock-${randomUUID().slice(0, 6)}@example.test`;
    for (let i = 0; i < LOCK.maxPerPair - 1; i++) await fail(email, "10.0.0.1");
    expect((await checkLock(email, "10.0.0.1")).locked).toBe(false);
    await fail(email, "10.0.0.1");
    const s = await checkLock(email, "10.0.0.1");
    expect(s.locked).toBe(true);
    expect(s.until!.getTime()).toBeGreaterThan(Date.now() + 14 * 60_000);
  });

  it("doesn't let wrong passwords from one place lock the real person out elsewhere (ASVS 2.2.1)", async () => {
    const email = `dos-${randomUUID().slice(0, 6)}@example.test`;
    for (let i = 0; i < LOCK.maxPerPair + 3; i++) await fail(email, "10.3.0.1");
    expect((await checkLock(email, "10.3.0.1")).locked).toBe(true);
    expect((await checkLock(email, "10.9.9.9")).locked).toBe(false);
  });

  it(`still locks an email everywhere after ${LOCK.maxPerEmail} failures from many addresses`, async () => {
    const email = `wide-${randomUUID().slice(0, 6)}@example.test`;
    for (let i = 0; i < LOCK.maxPerEmail; i++) await fail(email, `10.4.${Math.floor(i / 200)}.${i % 200}`);
    expect((await checkLock(email, "10.9.9.7")).locked).toBe(true);
  });

  it("treats email case and spaces as the same account", async () => {
    const email = `case-${randomUUID().slice(0, 6)}@example.test`;
    for (let i = 0; i < LOCK.maxPerPair; i++) await fail(i % 2 ? email.toUpperCase() : ` ${email} `, "10.1.0.1");
    expect((await checkLock(email, "10.1.0.1")).locked).toBe(true);
  });

  it(`limits one IP to ${LOCK.maxPerIp} failures across many emails`, async () => {
    const ip = "10.2." + Math.floor(Math.random() * 200) + ".1";
    for (let i = 0; i < LOCK.maxPerIp; i++) await fail(`spray-${i}-${randomUUID().slice(0, 4)}@example.test`, ip);
    expect((await checkLock("someone-new@example.test", ip)).locked).toBe(true);
  });
});
