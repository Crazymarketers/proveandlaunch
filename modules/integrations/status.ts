/**
 * One rule for a provider's status, used by every console screen and the header, so they can't disagree.
 *
 *  Paused        the super admin paused it
 *  Errors        the key in use was refused when checked, or it is live and failing (2% or more of today's calls),
 *                or it was marked down
 *  Not connected it needs a key (or an app secret) and has none, or it was never connected
 *  Slow          marked degraded, or live and answering in over two seconds
 *  Healthy       otherwise
 *
 * Demo figures never count: a provider that isn't switched on has no calls, so it can't be "failing".
 */
export type PartnerStatus = "Healthy" | "Slow" | "Paused" | "Errors" | "Not connected";

/** The facts a partner's status is worked out from. */
export type StatusInput = {
  paused: boolean;
  /** integrations.providers.status: connected | degraded | down | disconnected */
  connection: string;
  /** It takes a key or an app secret on the console. */
  needsKey: boolean;
  /** A key that isn't revoked (or is still in its 24-hour grace). */
  hasKey: boolean;
  /** The last check of that key with the provider: true, false, or null when never checked. */
  checkOk: boolean | null;
  /** Switched on by its flag (calls go to the real provider). */
  live: boolean;
  calls24h: number;
  errors24h: number;
  latencyMs: number;
};

/**
 * The one status rule for a partner (Paused, Connected, Not checked yet, Needs attention...), so every console page
 * says the same thing about it.
 */
export function partnerStatus(i: StatusInput): PartnerStatus {
  if (i.paused) return "Paused";
  if (i.needsKey && i.hasKey && i.checkOk === false) return "Errors";
  const rate = i.calls24h ? (i.errors24h / i.calls24h) * 100 : 0;
  if (i.live && i.errors24h > 0 && rate >= 2) return "Errors";
  if (i.connection === "down") return "Errors";
  if (i.needsKey ? !i.hasKey : i.connection === "disconnected") return "Not connected";
  if (i.connection === "degraded" || (i.live && i.latencyMs > 2000)) return "Slow";
  return "Healthy";
}

/** The header's words for the platform: an open incident first, then partners in trouble. */
export function headerHealth(incidentStatus: string | null, failing: string[]): { ok: boolean; label: string } {
  if (incidentStatus && incidentStatus !== "resolved") return { ok: false, label: `1 incident: ${incidentStatus}` };
  if (failing.length === 1) return { ok: false, label: `${failing[0]} needs attention` };
  if (failing.length > 1) return { ok: false, label: `${failing.length} partners need attention` };
  return { ok: true, label: "All systems normal" };
}
