/**
 * Provider webhooks. One endpoint per provider: /api/webhooks/<provider> for our own (platform) accounts and
 * /api/webhooks/<provider>/<address> for an account a business connected. The signature is checked on the raw body
 * before anything is parsed; each provider event is claimed once (a repeat gets 200 "duplicate"); events are matched to
 * our records through external_refs inside the business's own context and published internally. Nothing from the
 * body is echoed back or logged.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { withSystem } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { decryptConnection, decryptVault, encryptConnection, encryptVault, hashToken, newToken } from "@/shared/security/crypto";
import { publish } from "@/shared/events/outbox";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { hashSubject, recordOptOut } from "@/modules/privacy";
import { getAdapter, type NormalizedWebhook } from "./catalog";
import { asPlatform } from "./runtime";
import { userWebhookTarget } from "./user-connections";
import { userWebhookHandler } from "./user-webhooks";
import { invoke } from "./call";
import { onCallEvent, recordCallEvent } from "./telephony";
import { onTextEvent } from "./texting";
import { onMailEvents } from "./mail";
import { countLentEmail } from "./outreach-usage";
import { parseResend } from "./adapters/resend";
import { cleanPartnerKey, KEY_TOO_LONG, MAX_PARTNER_KEY, partnerKeyProblem } from "@/shared/security/partner-key";

/** Largest webhook body accepted (1 MB), checked before parsing. */
export const MAX_BODY = 1_000_000;
/** How the webhook route answers: status, what happened and any headers to send back. */
export type WebhookResult = { status: 200 | 400 | 401 | 404 | 413; outcome?: "published" | "ignored" | "duplicate" | "processed" | "validated";
  /** Headers to send back (a provider's address check, e.g. RingCentral's Validation-Token). Never anything from the body. */
  headers?: Record<string, string> };


const platformRef = (providerKey: string) => `vault://webhook/${providerKey}`;
const webhookAad = (tenantId: string, providerKey: string) => `${tenantId}:${providerKey}:webhook`;

/** Super admin: the signing secret for a provider's platform-level webhooks. Stored only encrypted; audited. */
export async function setWebhookSecret(q: Queryable, actor: Actor, providerKey: string, pasted: string): Promise<void> {
  assertCan(actor, "integrations.manage");
  if (!getAdapter(providerKey)?.webhook) throw new Error("That provider has no webhooks");
  // The partner-key rule: spaces and line breaks removed, then 16 to 16,384 visible characters.
  if (typeof pasted !== "string" || pasted.length > MAX_PARTNER_KEY * 4) throw new Error(KEY_TOO_LONG);
  const secret = cleanPartnerKey(pasted);
  const problem = partnerKeyProblem(secret);
  if (problem) throw new Error(problem);
  await q.query("delete from integrations.vault_secrets where ref = $1", [platformRef(providerKey)]);
  await q.query("insert into integrations.vault_secrets(ref, ciphertext) values ($1, $2)", [platformRef(providerKey), encryptVault(secret)]);
  await audit(q, { action: "integration.webhook_secret_set", targetType: "provider", targetId: providerKey, metadata: { last4: secret.slice(-4) } });
}

/** Whether a provider's platform webhook secret (or public key) has been stored. Never returns it. */
export async function hasWebhookSecret(q: Queryable, providerKey: string): Promise<boolean> {
  return ((await q.query("select 1 from integrations.vault_secrets where ref = $1", [platformRef(providerKey)])).rowCount ?? 0) > 0;
}

/**
 * Owner: gives the business's connected account its own webhook address and signing secret, to register with the
 * provider. Both are shown once; only a hash of the address and the encrypted secret are kept.
 */
export async function setupWebhook(q: Queryable, actor: Actor, providerKey: string, providedSecret?: string): Promise<{ path: string; secret: string }> {
  assertCan(actor, "integrations.connect", { tenantId: actor.tenantId });
  const def = getAdapter(providerKey);
  if (!def?.webhook || def.ownership !== "tenant") throw new Error("That provider has no webhooks for a business's own account");
  const token = newToken();
  const secret = providedSecret ?? newToken();
  const r = await q.query<{ id: string }>(`update integrations.tenant_connections set webhook_token_hash = $2, webhook_secret_ct = $3
    where provider_key = $1 and status = 'active' returning id`, [providerKey, hashToken(token), encryptConnection(secret, webhookAad(actor.tenantId!, providerKey))]);
  if (!r.rows[0]) throw new Error("Connect the account first");
  await audit(q, { action: "integration.webhook_set_up", targetType: "connection", targetId: r.rows[0].id, metadata: { providerKey } });
  return { path: `/api/webhooks/${providerKey}/${token}`, secret };
}

/**
 * Records which of our records a provider id stands for, so its webhooks can find it. In the business's transaction.
 * `subject` is the person it's about: only their privacy fingerprints are kept, so erasure removes the link and later
 * sends can check the opt-out list.
 */
export async function linkExternal(q: Queryable, r: { providerKey: string; externalId: string; entity: "lead" | "call" | "event" | "number" | "text"; ourId: string;
  subject?: { email?: string | null; phone?: string | null } }): Promise<void> {
  const hashes = [r.subject?.email ? hashSubject("email", r.subject.email) : null, r.subject?.phone ? hashSubject("phone", r.subject.phone) : null].filter((h): h is string => !!h);
  await q.query(`insert into integrations.external_refs(tenant_id, provider_key, external_id, entity, our_id, subject_hashes) values (app.current_tenant(), $1, $2, $3, $4, $5)
    on conflict (tenant_id, provider_key, external_id) do update set entity = excluded.entity, our_id = excluded.our_id, subject_hashes = excluded.subject_hashes`,
    [r.providerKey, r.externalId.slice(0, 200), r.entity, r.ourId, hashes]);
}

const refused = (providerKey: string, why: string): WebhookResult => {
  console.warn(JSON.stringify({ level: "warn", msg: "webhook refused", provider: providerKey.slice(0, 60), why }));
  return { status: 401 };
};

/** Events about a lead's sequence emails: only published when the lead is known and the record isn't shared. */
const LEAD_EVENTS = new Set(["email.sent", "email.opened", "email.clicked", "email.replied", "sequence.outcome_changed", "sequence.finished"]);
/** Where an event leaves the person's place in the sequence. */
const ENDS: Partial<Record<NormalizedWebhook["kind"], string>> = { "email.replied": "replied", "email.bounced": "bounced", "prospect.unsubscribed": "unsubscribed", "sequence.finished": "finished" };

/**
 * Runs as the business: looks the event up in that business's links only, claims it once, then publishes. `shared` is set
 * when several businesses hold the same provider record on our own account: a reply, open or call result can't be told
 * apart then, so it is only recorded, while an unsubscribe or a bounce (true of the address for everyone) still reaches
 * every one of them. `via` says whether it came by webhook or by the polling fallback.
 */
export async function processEvent(q: Queryable, providerKey: string, tenantId: string, e: NormalizedWebhook, claimKey = e.eventId, shared = false,
  via: "webhook" | "poll" = "webhook"): Promise<"published" | "ignored" | "duplicate"> {
  const ref = (await q.query<{ entity: string; our_id: string }>("select entity, our_id from integrations.external_refs where provider_key = $1 and external_id = $2",
    [providerKey, e.externalId])).rows[0];
  const leadId = ref?.entity === "lead" ? ref.our_id : null;
  // A call carried by another provider is found by its id in our calls table (recordExternalCall wrote it).
  const callId = e.kind === "call.completed"
    ? (await q.query<{ id: string }>("select id from integrations.calls where provider_key = $1 and external_id = $2", [providerKey, e.externalId])).rows[0]?.id ?? null : null;
  // An unsubscribe is honoured even for someone we can't match: the opt-out list is what keeps them from being contacted.
  const publishable = e.kind === "prospect.unsubscribed" || e.kind === "email.bounced"
    || (!shared && ((LEAD_EVENTS.has(e.kind) && !!leadId) || (e.kind === "call.completed" && !!callId)));
  const outcome = publishable ? "published" : "ignored";
  const claimed = (await q.query<{ ok: boolean }>("select integrations.claim_webhook($1, $2, $3, $4, $5) ok", [providerKey, claimKey, tenantId, e.kind, outcome])).rows[0].ok;
  if (!claimed) return "duplicate";
  // Emails sent on the platform's lent sequence account are charged to the business (each event counted once, after its claim).
  // An event matched to several businesses (shared) can't say which one sent it, so none is charged for it.
  if (e.kind === "email.sent" && !shared) await countLentEmail(q, providerKey, tenantId);
  if (via === "webhook" && getAdapter(providerKey)?.ownership === "tenant")
    await q.query("update integrations.tenant_connections set webhook_last_event_at = now(), webhook_ok = true where provider_key = $1 and status = 'active'", [providerKey]);
  if (!publishable) return "ignored";
  if (leadId && !shared) {
    const end = ENDS[e.kind];
    await q.query(`update integrations.outreach_enrolments set last_event_at = greatest(coalesce(last_event_at, $3::timestamptz), $3::timestamptz), updated_at = now(),
      status = case when $4::text is null or status in ('removed','bounced','unsubscribed') then status else $4 end
      where lead_id = $1 and provider_key = $2`, [leadId, providerKey, e.at, end ?? null]);
  } else if (e.kind === "email.bounced" || e.kind === "prospect.unsubscribed") {
    // A shared record: the address itself bounced or opted out, so every enrolment of it here stops too.
    if (leadId) await q.query("update integrations.outreach_enrolments set status = $3, updated_at = now() where lead_id = $1 and provider_key = $2 and status not in ('removed','bounced','unsubscribed')",
      [leadId, providerKey, ENDS[e.kind]]);
  }
  const L = leadId!;
  switch (e.kind) {
    case "email.replied": await publish(q, { type: "email.replied", payload: { leadId: L, threadId: (e.detail.threadId ?? e.eventId).slice(0, 200) } }); break;
    case "email.sent": await publish(q, { type: "email.sent", payload: { leadId: L, step: e.detail.step ?? null } }); break;
    case "email.opened": await publish(q, { type: "email.opened", payload: { leadId: L } }); break;
    case "email.clicked": await publish(q, { type: "email.clicked", payload: { leadId: L } }); break;
    case "sequence.finished": await publish(q, { type: "sequence.finished", payload: { leadId: L } }); break;
    case "sequence.outcome_changed": await publish(q, { type: "sequence.outcome_changed", payload: { leadId: L, outcome: (e.detail.outcome ?? "Unknown").slice(0, 40) } }); break;
    case "email.bounced": await publish(q, { type: "email.bounced", payload: { leadId } }); break;
    case "call.completed":
      // Ends our row once and publishes call.completed with our own call id and its lead.
      await recordCallEvent(q, { providerKey, externalId: e.externalId, kind: "completed", at: e.at, durationSec: e.detail.durationSec ?? 0,
        hangupCause: e.detail.outcome === "connected" ? undefined : e.detail.outcome });
      break;
    case "prospect.unsubscribed":
      if (e.detail.email || e.detail.phone)
        await recordOptOut(q, { email: e.detail.email, phone: e.detail.phone, note: e.detail.channel === "email" || !e.detail.channel ? "Unsubscribed via an email sequence" : `Opted out by ${e.detail.channel}` });
      await publish(q, { type: "prospect.unsubscribed", payload: { leadId, channel: e.detail.channel ?? "email" } });
      break;
  }
  return "published";
}

/** After a bounce, the address goes on the sequencer's own do-not-contact list too, so sequences started there skip it. Best effort. */
async function blockAtProvider(providerKey: string, tenantId: string, e: NormalizedWebhook): Promise<void> {
  if (e.kind !== "email.bounced" || !e.detail.email || !getAdapter(providerKey)?.ports.outreach) return;
  try { await withSystem(tenantId, (q) => invoke(q, "outreach", "blockAddress", [e.detail.email!], { only: providerKey, payload: { reason: "bounce" } })); }
  catch (err) { console.warn(JSON.stringify({ level: "warn", msg: "couldn't add a bounced address to the sequencer's do-not-contact list", provider: providerKey.slice(0, 60), error: (err as Error).message.slice(0, 120) })); }
}

const TELEPHONY = new Set<NormalizedWebhook["kind"]>(["call.initiated", "call.answered", "call.hangup", "call.speak_ended", "call.recording_saved", "call.transcribed",
  "text.received", "text.finalized"]);

async function telephonyEvent(providerKey: string, e: NormalizedWebhook): Promise<"published" | "ignored" | "duplicate"> {
  if (e.kind === "text.received" || e.kind === "text.finalized") return onTextEvent(providerKey, e);
  const s = e.detail.state;
  const known = s ? await asPlatform(async (q) => (await q.query("select 1 from integrations.calls where id = $1 and tenant_id = $2", [s.call, s.tenant])).rowCount) : 0;
  if (s && known) return withSystem(s.tenant, (q) => onCallEvent(q, s.tenant, providerKey, e));
  // A call we didn't place (someone calling a business number): not taken here, so it's ended at once.
  const claimed = await asPlatform(async (q) => (await q.query<{ ok: boolean }>("select integrations.claim_webhook($1, $2, null, $3, 'ignored') ok", [providerKey, e.eventId, e.kind])).rows[0].ok);
  if (!claimed) return "duplicate";
  if (e.kind === "call.initiated" && e.detail.direction === "inbound" && e.detail.legId && e.detail.to) {
    const owner = await asPlatform(async (q) => (await q.query<{ tenant_id: string }>("select tenant_id from integrations.phone_numbers where e164 = $1 and status in ('active','suspended') limit 1", [e.detail.to])).rows[0]);
    if (owner) await withSystem(owner.tenant_id, (q) => invoke(q, "calling", "hangup", [e.detail.legId!], { only: providerKey, payload: { step: "inbound_not_taken" } })).catch(() => undefined);
  }
  return "ignored";
}

/**
 * Verifies, de-duplicates and handles one provider webhook. Unverified or oversized bodies are refused before
 * parsing.
 */
export async function receiveWebhook(input: { providerKey: string; connectionToken?: string; raw: string; headers: Headers }): Promise<WebhookResult> {
  const { providerKey, raw, headers } = input;
  const def = getAdapter(providerKey);
  if (!def?.webhook) return { status: 404 };
  if (raw.length > MAX_BODY) return { status: 413 };
  const spec = def.webhook;

  // A person's own account: the address names the connection; the provider's own handler takes the verified events.
  if (input.connectionToken && def.ownership === "user") {
    const t = await userWebhookTarget(providerKey, input.connectionToken);
    if (!t) return { status: 404 };
    const echo = spec.handshake?.(headers);
    if (echo) return { status: 200, outcome: "validated", headers: echo };
    if (!spec.verify(raw, headers, t.secret)) return refused(providerKey, "bad verification token");
    const h = userWebhookHandler(providerKey);
    if (!h) return { status: 404 };
    try { return { status: 200, outcome: await h(t, raw) }; }
    catch (e) { if (e instanceof SyntaxError || (e as Error).name === "ZodError" || /Not a telephony event/.test((e as Error).message)) return { status: 400 }; throw e; }
  }

  // Whose secret signs this address.
  let tenantId: string | null = null;
  let secret: string | null;
  if (input.connectionToken) {
    if (def.ownership !== "tenant") return { status: 404 };
    const c = await asPlatform(async (q) => (await q.query<{ tenant_id: string; webhook_secret_ct: string | null; status: string }>(
      "select tenant_id, webhook_secret_ct, status from integrations.tenant_connections where webhook_token_hash = $1 and provider_key = $2",
      [hashToken(input.connectionToken!), providerKey])).rows[0]);
    if (!c || c.status !== "active" || !c.webhook_secret_ct) return { status: 404 };
    tenantId = c.tenant_id;
    secret = decryptConnection(c.webhook_secret_ct, webhookAad(c.tenant_id, providerKey));
  } else {
    const ct = await asPlatform(async (q) => (await q.query<{ ciphertext: string }>("select ciphertext from integrations.vault_secrets where ref = $1", [platformRef(providerKey)])).rows[0]?.ciphertext);
    if (!ct) return refused(providerKey, "no signing secret set");
    secret = decryptVault(ct);
  }
  if (!spec.verify(raw, headers, secret)) return refused(providerKey, "bad signature");

  // Platform email delivery events go to the delivery log, never the lead pipeline. Only our own account sends them.
  if (def.mail) {
    if (tenantId) return { status: 404 };
    let mail;
    try { mail = parseResend(raw, headers); } catch { return { status: 400 }; }
    return onMailEvents(providerKey, mail);
  }

  let events: NormalizedWebhook[];
  try { events = spec.parse(raw); } catch { return { status: 400 }; }

  const outcomes: string[] = [];
  for (const e of events) {
    // Call control and texts on our own voice account: the leg's state says which business and call it is.
    if (!tenantId && TELEPHONY.has(e.kind)) { outcomes.push(await telephonyEvent(providerKey, e)); continue; }
    if (tenantId) {
      const o = await withSystem(tenantId, (q) => processEvent(q, providerKey, tenantId!, e));
      if (o === "published") await blockAtProvider(providerKey, tenantId, e);
      outcomes.push(o);
      continue;
    }
    // Our own account serves many businesses, and several may hold the same provider record: each is told separately,
    // with its own claim, so one business's event never lands in another's records.
    const tenants = await asPlatform(async (q) => (await q.query<{ tenant_id: string }>("select distinct tenant_id from integrations.external_refs where provider_key = $1 and external_id = $2",
      [providerKey, e.externalId])).rows.map((r) => r.tenant_id));
    if (!tenants.length) {
      const ok = await asPlatform(async (q) => (await q.query<{ ok: boolean }>("select integrations.claim_webhook($1, $2, null, $3, 'ignored') ok", [providerKey, e.eventId, e.kind])).rows[0].ok);
      outcomes.push(ok ? "ignored" : "duplicate");
      continue;
    }
    const each: string[] = [];
    for (const t of tenants) each.push(await withSystem(t, (q) => processEvent(q, providerKey, t, e, tenants.length > 1 ? `${e.eventId.slice(0, 160)}:${t}` : e.eventId, tenants.length > 1)));
    if (each.includes("published")) await blockAtProvider(providerKey, tenants[0], e);
    outcomes.push(each.includes("published") ? "published" : each.every((o) => o === "duplicate") ? "duplicate" : "ignored");
  }
  return { status: 200, outcome: (outcomes.length === 1 ? outcomes[0] : "processed") as WebhookResult["outcome"] };
}
