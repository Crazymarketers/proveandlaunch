/**
 * IP range checks for SMPP logins and API keys. The gateway enforces the ranges (sms/gateway auth/IpAllowList.kt);
 * this file refuses bad ones when they are saved, with the same limits, so a range the gateway would reject never
 * gets stored and an over-wide range (the whole internet) can't be set by mistake.
 */
import { isIPv4, isIPv6 } from "node:net";

/** The widest prefix we accept: /8 for IPv4, /16 for IPv6 (the gateway's limits, finding S-018). */
export const MIN_PREFIX = { v4: 8, v6: 16 } as const;

/**
 * Normalises one range: a bare address becomes a single-host range (/32 or /128). Returns null when it isn't a valid
 * address, the prefix is out of range, or the range is wider than MIN_PREFIX allows.
 */
export function normaliseCidr(input: string): string | null {
  const raw = input.trim();
  const [addr, bits, extra] = raw.split("/");
  if (extra !== undefined || !addr) return null;
  const v4 = isIPv4(addr);
  if (!v4 && !isIPv6(addr)) return null;
  const max = v4 ? 32 : 128;
  if (bits !== undefined && !/^\d{1,3}$/.test(bits)) return null;
  const prefix = bits === undefined ? max : Number(bits);
  if (prefix > max || prefix < (v4 ? MIN_PREFIX.v4 : MIN_PREFIX.v6)) return null;
  return `${addr.toLowerCase()}/${prefix}`;
}
