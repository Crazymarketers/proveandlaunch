/**
 * Page `/console/integrations/[key]`. Design: flow-sa-11-partner. Console only: names the provider and shows the masked key.
 * Permission checked on the server: `integrations.manage`.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireActor } from "@/shared/security/request-context";
import { withPlatform } from "@/shared/db/tenant";
import { partners } from "@/platform/admin/console";
import { assistantInfo, assistantTool } from "@/platform/integrations/live";
import { getResearchModelSettings, hasWebhookSecret, RESEARCH_MODEL_DEFAULTS, RESEARCH_MODEL_KEY } from "@/platform/integrations";
import { ago, money, num } from "@/shared/format";
import { PartnerView, type PartnerProps } from "./PartnerView";

const SIGN_IN_ERRORS = ["denied", "expired", "mismatch", "scopes", "failed", "unavailable"];

export const metadata: Metadata = { title: "Integration" };

export default async function Partner({ params, searchParams }: PageProps<"/console/integrations/[key]">) {
  const { key: raw } = await params;
  // After "Sign in with <partner>": the callback sends back ?signed_in=1 or ?sign_in_error=<reason> (a fixed word list).
  const sp = await searchParams;
  const signInResult = sp.signed_in === "1" ? "ok" : typeof sp.sign_in_error === "string" && SIGN_IN_ERRORS.includes(sp.sign_in_error) ? sp.sign_in_error : null;
  let key = raw;
  try { key = decodeURIComponent(raw); } catch { notFound(); }
  const actor = await requireActor("integrations.manage");
  const props = await withPlatform({ userId: actor.userId }, async (q): Promise<PartnerProps | null> => {
    const all = await partners(q);
    const p = all.find((x) => x.key === key);
    if (!p) return null;
    const h = p.health, bal = h.balance;
    const low = bal.amount != null && bal.lowBelow != null && bal.amount < bal.lowBelow;
    const totalUsed = p.businesses.reduce((a, b) => a + b.used, 0) || 1;
    return {
      p: { key: p.key, name: p.name, pillar: p.pillar, usedFor: p.usedFor, seenAs: p.seenAs, paused: p.paused, backup: p.backup, status: p.status,
        platformKey: p.keyType === "Platform key", liveAdapter: p.liveAdapter, appSecret: p.appSecret, live: p.live, hasKey: p.serverSecret ? p.serverSecret.set : !p.revoked && p.mask.includes("••••"), capDollars: p.capCents ? Math.round(p.capCents / 100) : null, cost: p.cost,
        keyCheck: p.keyCheck ? { ok: p.keyCheck.ok, note: p.keyCheck.note, when: `checked ${ago(p.keyCheck.at).toLowerCase()}` } : null },
      options: all.map((x) => ({ key: x.key, name: x.name })),
      kpis: [
        ["Balance", bal.amount != null ? bal.label.replace(/ .*/, "") : "—", bal.amount != null ? (low ? "low, top up soon" : "credit with the provider") : bal.label],
        ["Last sync", p.paused ? "Paused" : h.lastSync, p.paused ? "nothing is moving" : p.live && h.lastSync === "Never" ? "use Sync now" : p.live && p.status === "Errors" ? "last call failed" : "on time"],
        ["Errors, 24 h", String(h.errors24h), `${h.errorRatePct}% of calls`],
        ["Cost", p.cost ? money(p.cost) : "—", "this month"],
      ],
      errors: h.recentErrors,
      businesses: p.businesses.map((b) => ({ id: b.id, name: b.name, role: b.role, used: num(b.used), share: p.cost ? money((p.cost * b.used) / totalUsed) : "—" })),
      mailHook: p.key === "Resend" ? { saved: await hasWebhookSecret(q, "Resend") } : null,
      researchModel: p.key === RESEARCH_MODEL_KEY ? await (async () => {
        const s = await getResearchModelSettings(q);
        return s ? { baseUrl: s.baseUrl, chatModel: s.chatModel, embeddingModel: s.embeddingModel, saved: true } : { ...RESEARCH_MODEL_DEFAULTS, saved: false };
      })() : null,
      // A server secret (Stripe, the assistant's model): set or not, masked, and where it lives. Never the key itself.
      // "Sign in with <partner>": our app's setup and the sign-in's state. Never a token.
      signIn: p.signIn ? { ready: p.signIn.ready, clientIdEnv: p.signIn.clientIdEnv, clientSecretEnv: p.signIn.clientSecretEnv, callback: p.signIn.callback, setup: p.signIn.setup,
        state: p.signIn.state ? { status: p.signIn.state.status === "active" ? "active" : "needs_reconnect", since: ago(p.signIn.state.connectedAt).toLowerCase(),
          scopes: p.signIn.state.scopes.join(" ") || "Set by the app" } : null, result: signInResult } : null,
      appClient: p.appClient,
      // The personal assistant's tools: what stands between the tool and real use, shown instead of the demo-data line.
      assistantNext: assistantTool(p.key)?.next ?? null,
      serverSecret: p.serverSecret ? { envName: p.serverSecret.envName, where: p.serverSecret.where, switchedOn: p.serverSecret.switchedOn, switchLabel: p.serverSecret.switchLabel } : null,
      keyInfo: p.serverSecret ? [
        ["Key", p.mask], ["Kept in", `Worker secret ${p.serverSecret.envName}`],
        ...(p.serverSecret.mode ? [["Mode", p.serverSecret.mode === "Test" ? "Test (no real charges)" : "Live"] as const] : []),
        ...p.serverSecret.extras.map((x) => [x.label, x.set ? "Set" : "Not set"] as const),
        ...(p.serverSecret.switchLabel ? [["Switched on", p.serverSecret.switchedOn ? "Yes" : "No, demo writer in use"] as const] : []),
      ] : [
        ...(p.signIn?.state ? [["Connected by", `Signing in with ${p.name}`] as const, ["Pasted key", p.revoked || !p.mask.includes("••••") ? "None" : `${p.mask} (used if you sign out)`] as const]
          : [["Key", p.revoked ? "Revoked" : p.mask] as const, ["Rotates", p.rotates] as const]),
        ...(assistantInfo(p.key) ?? [["Backup", p.backup] as const, ["Rate limit in use", h.rateLimitPct ? `${h.rateLimitPct}%` : "Not limited"] as const])],
    };
  });
  if (!props) notFound();
  return <PartnerView {...props} />;
}
