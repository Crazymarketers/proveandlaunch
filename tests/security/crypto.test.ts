import { describe, it, expect } from "vitest";
import { encryptSecret, decryptSecret, hashToken, newToken } from "@/shared/security/crypto";
import { totpAt, verifyTotp, base32Encode, base32Decode } from "@/platform/identity/totp";

describe("crypto", () => {
  it("round-trips an encrypted secret and never stores plaintext", () => {
    const enc = encryptSecret("JBSWY3DPEHPK3PXP");
    expect(enc).not.toContain("JBSWY3DPEHPK3PXP");
    expect(decryptSecret(enc)).toBe("JBSWY3DPEHPK3PXP");
  });
  it("refuses a tampered ciphertext", () => {
    const enc = encryptSecret("secret");
    const parts = enc.split(".");
    parts[2] = Buffer.from("tampered!!").toString("base64url");
    expect(() => decryptSecret(parts.join("."))).toThrow();
  });
  it("makes 256-bit random tokens and hashes them with SHA-256", () => {
    const t = newToken();
    expect(Buffer.from(t, "base64url").length).toBe(32);
    expect(hashToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken(t)).not.toBe(t);
  });
});

describe("totp (RFC 6238)", () => {
  // RFC 6238 test vector, SHA1, secret "12345678901234567890"
  const secret = base32Encode(Buffer.from("12345678901234567890"));
  it("matches the RFC vectors", () => {
    expect(totpAt(secret, 59_000)).toBe("287082");
    expect(totpAt(secret, 1111111109_000)).toBe("081804");
    expect(totpAt(secret, 1234567890_000)).toBe("005924");
  });
  it("base32 round-trips", () => {
    expect(base32Decode(secret).toString()).toBe("12345678901234567890");
  });
  it("accepts the current and adjacent step, refuses others", () => {
    const now = 1234567890_000;
    expect(verifyTotp(secret, totpAt(secret, now), now)).not.toBeNull();
    expect(verifyTotp(secret, totpAt(secret, now - 30_000), now)).not.toBeNull();
    expect(verifyTotp(secret, totpAt(secret, now - 90_000), now)).toBeNull();
    expect(verifyTotp(secret, "12345", now)).toBeNull();
  });
  it("refuses a code from a step already used (no replay)", () => {
    const now = 1234567890_000;
    const step = verifyTotp(secret, totpAt(secret, now), now)!;
    expect(verifyTotp(secret, totpAt(secret, now), now, step)).toBeNull();
  });
});
