import { describe, it, expect } from "vitest";
import { cleanPartnerKey, partnerKeyProblem, PartnerKey, MAX_PARTNER_KEY, MIN_PARTNER_KEY } from "@/shared/security/partner-key";

/** The one rule for pasted partner keys: whitespace removed, 16 to 16,384 visible ASCII characters. */
describe("partner key rule", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9." + "a".repeat(3000) + ".sig-_~+/=";
  it("removes spaces, tabs, line breaks, non-breaking spaces and zero-width characters", () => {
    expect(cleanPartnerKey(" ab\tc\r\nd e​f﻿g⁠ ")).toBe("abcdefg");
  });
  it("accepts long tokens, base64 characters and the exact limits", () => {
    expect(partnerKeyProblem(jwt)).toBeNull();
    expect(partnerKeyProblem("x".repeat(MIN_PARTNER_KEY))).toBeNull();
    expect(partnerKeyProblem("x".repeat(MAX_PARTNER_KEY))).toBeNull();
    expect(PartnerKey.parse(`\n${jwt.slice(0, 50)}\n${jwt.slice(50)}\n`)).toBe(jwt);
  });
  it("refuses too short, too long and non-visible characters", () => {
    expect(partnerKeyProblem("x".repeat(MIN_PARTNER_KEY - 1))).toMatch(/full key/);
    expect(partnerKeyProblem("x".repeat(MAX_PARTNER_KEY + 1))).toMatch(/longer than/);
    expect(partnerKeyProblem("x".repeat(20) + "\u0000")).toMatch(/can’t contain/);
    expect(partnerKeyProblem("x".repeat(20) + "é")).toMatch(/can’t contain/);
  });
  it("refuses an enormous paste before cleaning it", () => {
    expect(PartnerKey.safeParse(" ".repeat(MAX_PARTNER_KEY * 4 + 1)).success).toBe(false);
  });
});
