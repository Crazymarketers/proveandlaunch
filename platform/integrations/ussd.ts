/**
 * USSD partners (BetaSMS spec phase 5d). Unlike the other ports, the partner calls us: every step of a dial arrives at
 * /api/ussd/<provider>, and the adapter named in the address checks the request really came from that partner and reads
 * it, then writes our answer in the partner's format. Any number of partners can carry codes at once (owner's rule,
 * 20 Dec 2026), each on its own address.
 *
 * The demo partner ("demo" in the address) answers only outside production, so a live site only ever takes dials from
 * a partner switched on in the console. Provider keys stay on the server: businesses never see which partner carries a
 * code.
 */
import "server-only";
import { listAdapters, mockFor, resolve } from "./catalog";
import type { UssdProvider } from "./ports";

/** The demo partner's address segment. */
export const USSD_DEMO = "demo";

/**
 * The partner behind an address segment: a switched-on adapter with a USSD port (matched case-insensitively), or the
 * demo outside production. Null for anything else, and the route answers 404.
 */
export function ussdPartner(segment: string): { key: string; adapter: UssdProvider } | null {
  if (segment === USSD_DEMO) return process.env.NODE_ENV === "production" ? null : { key: USSD_DEMO, adapter: mockFor("ussd") };
  const def = listAdapters().find((d) => d.ports.ussd && d.key.toLowerCase() === segment.toLowerCase());
  const adapter = def ? resolve("ussd", def.key) : null;
  return def && adapter ? { key: def.key, adapter } : null;
}
