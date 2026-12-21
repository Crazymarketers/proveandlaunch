/**
 * RingCentral for businesses that already use it. Each rep connects their own RingCentral user; ProveAndLaunch then
 *  - places click-to-calls with RingOut, ringing the rep's own RingCentral number (desk phone and app) first;
 *  - subscribes to the rep's telephony sessions, so calls they dial from RingCentral itself, and calls they receive,
 *    reach the lead too, matched by phone number;
 *  - after each call, reads the call log (duration, result, recording) and, where the business has RingSense, the
 *    transcript and summary; recordings and transcripts are only taken in once the owner confirms that RingCentral's
 *    automatic recording announcement is on (Rulebook 3: disclosure on every recorded or transcribed call).
 * What happens to the call afterwards (timeline entry, AI summary, outcome tag) is shared with every calling provider
 * and lives behind call-ledger.ts. Pages see "Call", never the provider's name, except on the rep's own connect card.
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";
import { withSystem } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { hashSubject, isOptedOut } from "@/modules/privacy";
import { getAdapter, isSwitchedOn, rcDeps } from "./catalog";
import { RC_KEY, parseRcEvent, ringcentralCalling, ringcentralSubscriptions, type RcCallEvent } from "./adapters/ringcentral";
import { ProviderError } from "./errors";
import { asPlatform, enqueue, runProviderJob, type Handler } from "./runtime";
import { connectionAccessToken, disconnectUserConnection, myConnection, setupUserWebhook, setupUserWebhookFor, userAccessToken, type UserConnectionSummary } from "./user-connections";
import { linkExternal, type WebhookResult } from "./webhooks";
import { callLedger, type CallLedger } from "./call-ledger";
import { callBlock } from "./telephony";

/** How long after a click-to-call a call-log entry is matched to it. */
export const DIAL_MATCH_MS = 10 * 60_000;
/** Renew a webhook subscription this long before it expires. */
export const RENEW_BEFORE_MS = 7 * 86400_000;
/** Wait after hang-up before reading the call log (it lags a little). */
export const CALL_LOG_DELAY_MS = 90_000;      // RingCentral's call log lags the hang-up a little
/** Wait after the recording before asking for call insights. */
export const INSIGHTS_DELAY_MS = 10 * 60_000; // RingSense needs a few minutes after the recording is ready
/** How many times to ask for call insights. */
export const INSIGHTS_TRIES = 6;

const calling = () => ringcentralCalling(rcDeps());
const subs = () => ringcentralSubscriptions(rcDeps());
const live = () => { const d = getAdapter(RC_KEY); return !!d && isSwitchedOn(d); };
const appUrl = () => (process.env.APP_URL ?? "").replace(/\/$/, "");

/** RingCentral calls made outside a provider job still go through the job runtime: rate limit, timeout, retries, breaker. */
function job<T>(ctx: { tenantId: string; userId: string }, op: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return runProviderJob(RC_KEY, ctx, op, {}, fn);
}

// ---------- The rep's line ----------

/** A rep's own RingCentral line: connected or not, which number rings, and whether calls are being listened for. */
export type MyLine = { connected: false; available: boolean } | { connected: true; available: boolean; status: UserConnectionSummary["status"]; accountLabel: string;
  ringFrom: string | null; ringOptions: string[]; listening: boolean; setupError: string | null };

/** The signed-in rep's RingCentral line, for their settings and the lead page. No token, no provider ids. */
export async function myLine(q: Queryable): Promise<MyLine> {
  const c = await myConnection(q, RC_KEY);
  const available = live() && await enabledHere(q);
  if (!c || c.status === "disconnected") return { connected: false, available };
  const l = (await q.query<{ ring_from: string | null; own_numbers: string[]; subscription_id: string | null; subscription_expires_at: Date | null; setup_error: string | null }>(
    "select ring_from, own_numbers, subscription_id, subscription_expires_at, setup_error from integrations.ringcentral_lines where connection_id = $1", [c.id])).rows[0];
  return { connected: true, available, status: c.status, accountLabel: c.accountLabel, ringFrom: l?.ring_from ?? null, ringOptions: l?.own_numbers ?? [],
    listening: !!l?.subscription_id && !!l.subscription_expires_at && +l.subscription_expires_at > Date.now(), setupError: l?.setup_error ?? null };
}

/** Which of the rep's own RingCentral numbers rings first on a click-to-call. Only their own numbers are accepted. */
export async function setRingFrom(q: Queryable, actor: Actor, number: string): Promise<void> {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  const c = await myConnection(q, RC_KEY);
  if (!c) throw new Error("Connect your RingCentral first");
  const r = await q.query("update integrations.ringcentral_lines set ring_from = $2, updated_at = now() where connection_id = $1 and $2 = any(own_numbers)", [c.id, number]);
  if (!r.rowCount) throw new Error("Pick one of your own RingCentral numbers");
  await audit(q, { action: "integration.ring_number_set", targetType: "user_connection", targetId: c.id, metadata: { providerKey: RC_KEY } });
}

/**
 * Right after a rep connects: reads which of their numbers can ring them, then subscribes to their calls. The webhook
 * address is saved in its own transaction first, because RingCentral checks the address while we subscribe.
 */
export async function afterConnect(actor: Actor, run: <T>(fn: (q: Queryable) => Promise<T>) => Promise<T>): Promise<"ok" | "pending"> {
  const ctx = { tenantId: actor.tenantId!, userId: actor.userId };
  const numbers = await run(async (q) => {
    const c = await myConnection(q, RC_KEY);
    if (!c) throw new Error("Not connected");
    const token = await userAccessToken(q, RC_KEY);
    const nums = await job(ctx, "calling.ringNumbers", (signal) => calling().ringNumbers({ signal, token }));
    await q.query(`insert into integrations.ringcentral_lines(connection_id, tenant_id, user_id, ring_from, own_numbers) values ($1,$2,$3,$4,$5)
      on conflict (connection_id) do update set own_numbers = excluded.own_numbers,
        ring_from = case when integrations.ringcentral_lines.ring_from = any(excluded.own_numbers) then integrations.ringcentral_lines.ring_from else excluded.ring_from end,
        setup_error = null, updated_at = now()`, [c.id, ctx.tenantId, ctx.userId, nums[0] ?? null, nums]);
    return nums;
  });
  if (!/^https:\/\//.test(appUrl())) {
    await run((q) => q.query("update integrations.ringcentral_lines set setup_error = 'Call events need the app on an https address' where user_id = app.current_user_id()"));
    return "pending";
  }
  const hook = await run((q) => setupUserWebhook(q, RC_KEY));
  try {
    const sub = await run(async (q) => {
      const token = await userAccessToken(q, RC_KEY);
      return job(ctx, "calling.subscribe", (signal) => subs().create({ address: appUrl() + hook.path, verificationToken: hook.secret }, { signal, token }));
    });
    await run((q) => q.query(`update integrations.ringcentral_lines set subscription_id = $1, subscription_expires_at = $2, setup_error = null, updated_at = now()
      where user_id = app.current_user_id()`, [sub.id, sub.expiresAt]));
  } catch (e) {
    await run((q) => q.query("update integrations.ringcentral_lines set setup_error = $1, updated_at = now() where user_id = app.current_user_id()",
      [e instanceof ProviderError ? "RingCentral didn't accept the call events subscription yet. We'll retry." : "Couldn't subscribe to call events yet. We'll retry."]));
    return "pending";
  }
  return numbers.length ? "ok" : "pending";
}

/** Disconnects the rep's RingCentral: stops the call events subscription (best effort), then ends the sign-in and wipes it. */
export async function disconnectLine(q: Queryable, actor: Actor): Promise<void> {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  const c = await myConnection(q, RC_KEY);
  if (!c) return;
  const l = (await q.query<{ subscription_id: string | null }>("select subscription_id from integrations.ringcentral_lines where connection_id = $1", [c.id])).rows[0];
  if (l?.subscription_id && c.status === "active") {
    try { const token = await userAccessToken(q, RC_KEY); const ac = new AbortController(); setTimeout(() => ac.abort(), 5000); await subs().remove(l.subscription_id, { signal: ac.signal, token }); }
    catch { /* the subscription stops on its own once the sign-in is revoked */ }
  }
  await q.query("update integrations.ringcentral_lines set subscription_id = null, subscription_expires_at = null, updated_at = now() where connection_id = $1", [c.id]);
  await disconnectUserConnection(q, actor, RC_KEY);
}

/** Scheduled: renews call-event subscriptions a week before they lapse, and re-creates ones that failed or were dropped. */
export async function renewSubscriptions(limit = 50): Promise<{ renewed: number; failed: number }> {
  if (!live() || !/^https:\/\//.test(appUrl())) return { renewed: 0, failed: 0 };
  const due = await asPlatform(async (pq) => (await pq.query<{ connection_id: string; subscription_id: string | null; tenant_id: string; user_id: string }>(
    `select l.connection_id, l.subscription_id, l.tenant_id, l.user_id from integrations.ringcentral_lines l join integrations.user_connections c on c.id = l.connection_id
     where c.status = 'active' and (l.subscription_id is null or l.subscription_expires_at is null or l.subscription_expires_at < now() + make_interval(secs => $1))
     order by l.subscription_expires_at nulls first limit $2`, [RENEW_BEFORE_MS / 1000, limit])).rows);
  let renewed = 0, failed = 0;
  for (const d of due) {
    try {
      const { token } = await connectionAccessToken(d.connection_id);
      const ctx = { tenantId: d.tenant_id, userId: d.user_id };
      let sub = d.subscription_id ? await job(ctx, "calling.renewSubscription", (signal) => subs().renew(d.subscription_id!, { signal, token })).catch((e) => {
        if (e instanceof ProviderError && e.kind === "bad_request") return null; throw e; }) : null;
      if (!sub) {
        const hook = await setupUserWebhookFor(d.connection_id);
        if (!hook) continue;
        sub = await job(ctx, "calling.subscribe", (signal) => subs().create({ address: appUrl() + hook.path, verificationToken: hook.secret }, { signal, token }));
      }
      await asPlatform((pq) => pq.query("update integrations.ringcentral_lines set subscription_id = $2, subscription_expires_at = $3, setup_error = null, updated_at = now() where connection_id = $1",
        [d.connection_id, sub!.id, sub!.expiresAt]));
      renewed++;
    } catch {
      failed++;
      await asPlatform((pq) => pq.query("update integrations.ringcentral_lines set setup_error = 'Call events subscription lapsed. Retrying.', updated_at = now() where connection_id = $1", [d.connection_id]));
    }
  }
  await asPlatform((pq) => pq.query("delete from integrations.ringcentral_dials where created_at < now() - interval '15 minutes'"));
  return { renewed, failed };
}

// ---------- Recording announcement (Rulebook 3) ----------

/** Whether RingCentral is on for the business and the recording announcement confirmed. */
export type AnnouncementStatus = { available: boolean; enabled: boolean; confirmedAt: Date | null };
/** The business's RingCentral settings: whether the owner turned it on, and whether they confirmed the recording announcement. */
export async function announcementStatus(q: Queryable): Promise<AnnouncementStatus> {
  const r = (await q.query<{ enabled_at: Date | null; announcement_confirmed_at: Date | null }>(
    "select enabled_at, announcement_confirmed_at from integrations.ringcentral_settings where tenant_id = app.current_tenant()")).rows[0];
  return { available: live(), enabled: !!r?.enabled_at, confirmedAt: r?.announcement_confirmed_at ?? null };
}
const enabledHere = async (q: Queryable) => !!(await q.query("select 1 from integrations.ringcentral_settings where tenant_id = app.current_tenant() and enabled_at is not null")).rowCount;

/** Owner: says the business uses RingCentral, so reps can connect their own accounts. Turning it off stops click-to-call. Audited. */
export async function setBusinessUsesRingCentral(q: Queryable, actor: Actor, on: boolean): Promise<void> {
  assertCan(actor, "business.settings", { tenantId: actor.tenantId });
  if (on && !live()) throw new Error("Calling through RingCentral isn’t available yet");
  await q.query(`insert into integrations.ringcentral_settings(tenant_id, enabled_at, enabled_by) values ($1, $2, $3)
    on conflict (tenant_id) do update set enabled_at = excluded.enabled_at, enabled_by = excluded.enabled_by, updated_at = now()`,
    [actor.tenantId, on ? new Date() : null, on ? actor.userId : null]);
  await audit(q, { action: on ? "calling.ringcentral_enabled" : "calling.ringcentral_disabled", targetType: "provider", targetId: RC_KEY });
}

/**
 * Owner: confirms that automatic call recording is on in the business's RingCentral, with its announcement. Until this is
 * confirmed (or after it's withdrawn) no RingCentral recording or transcript is brought into ProveAndLaunch. Audited.
 */
export async function setAnnouncementConfirmed(q: Queryable, actor: Actor, confirmed: boolean): Promise<void> {
  assertCan(actor, "business.settings", { tenantId: actor.tenantId });
  await q.query(`insert into integrations.ringcentral_settings(tenant_id, announcement_confirmed_at, announcement_confirmed_by) values ($1, $2, $3)
    on conflict (tenant_id) do update set announcement_confirmed_at = excluded.announcement_confirmed_at, announcement_confirmed_by = excluded.announcement_confirmed_by, updated_at = now()`,
    [actor.tenantId, confirmed ? new Date() : null, confirmed ? actor.userId : null]);
  await audit(q, { action: confirmed ? "calling.recording_announcement_confirmed" : "calling.recording_announcement_withdrawn", targetType: "provider", targetId: RC_KEY });
}

// ---------- Click-to-call ----------

/**
 * Places a click-to-call through the rep's own RingCentral and remembers it, so RingCentral's first call event for that
 * number (which carries a different id) is attached to this lead. Applies the same checks as every calling provider
 * first: the opt-out list, the national Do Not Call registry and calling hours in the lead's time zone. Returns our call id.
 */
export async function placeCall(q: Queryable, actor: Actor, p: { leadId: string; to: string; ledger?: CallLedger }): Promise<{ callRef: string | null }> {
  assertCan(actor, "sales.workspace", { tenantId: actor.tenantId });
  // Placing a call is the Calls service, which the owner can switch off per person (migration 0090).
  assertCan(actor, "calls.make", { tenantId: actor.tenantId });
  const ledger = p.ledger ?? callLedger();
  if (await isOptedOut(q, { phone: p.to })) throw new OptedOutError();
  const line = await myLine(q);
  if (!line.available) throw new ProviderError("bad_request", "Your owner hasn’t turned on RingCentral calling");
  if (!line.connected || line.status !== "active") throw new ProviderError("auth", "Connect your RingCentral first");
  const block = await callBlock(q, p.to, { live: true });
  if (block) throw block.code === "opted_out" ? new OptedOutError() : new CallBlockedError(block.message);
  const r = await ledger.startCall(q, { leadId: p.leadId, to: p.to, from: line.ringFrom ?? "", providerKey: RC_KEY, userId: actor.userId });
  // Audited like a browser-phone call, so the owner's Activity and Team → person count every call. The label never
  // names the provider (businesses don't see provider names).
  await audit(q, { action: "call.started", targetType: "lead", targetId: p.leadId, metadata: { label: "Called a lead from their own phone line" } });
  if (r.externalId.startsWith("ro:"))
    await q.query("insert into integrations.ringcentral_dials(tenant_id, user_id, lead_id, call_id, ringout_id, to_hash) values (app.current_tenant(), $1, $2, $3, $4, $5)",
      [actor.userId, p.leadId, r.callId, r.externalId.slice(0, 100), hashSubject("phone", p.to)]);
  return { callRef: r.callId };
}

/** The person asked not to be contacted; no call was placed. */
export class OptedOutError extends Error {
  constructor() { super("This person has asked not to be contacted."); this.name = "OptedOut"; }
}
/** Do Not Call registry or calling hours: the message is written for the rep. */
export class CallBlockedError extends Error {
  constructor(message: string) { super(message); this.name = "CallBlocked"; }
}

// ---------- Call events (webhooks) ----------

type Target = { connectionId: string; tenantId: string; userId: string; externalUserId: string | null };

/**
 * One verified RingCentral event for one rep. Claimed once by its event id. A call is matched to a lead by a recent
 * click-to-call to the same number, otherwise by the lead's phone number (the rep's own leads first). Runs in the rep's
 * business; nothing from the body is logged.
 */
export async function receiveRcEvent(target: Target, raw: string, ledger: CallLedger = callLedger()): Promise<WebhookResult["outcome"]> {
  const own = await asPlatform(async (pq) => (await pq.query<{ own_numbers: string[] }>("select own_numbers from integrations.ringcentral_lines where connection_id = $1", [target.connectionId])).rows[0]?.own_numbers ?? []);
  const e = parseRcEvent(raw, target.externalUserId, own);
  return withSystem(target.tenantId, async (q) => {
    const kind = e.stage === "ended" ? "call.completed" : e.stage === "other" ? "other" : `call.${e.stage}`;
    const claimed = (await q.query<{ ok: boolean }>("select integrations.claim_webhook($1, $2, $3, $4, $5) ok", [RC_KEY, `${e.eventId}`, target.tenantId, kind.slice(0, 40), "published"])).rows[0].ok;
    if (!claimed) return "duplicate";
    await asPlatform((pq) => pq.query("update integrations.ringcentral_lines set last_event_at = now() where connection_id = $1", [target.connectionId]));
    if (e.stage === "other") return "ignored";
    if (!(await enabledHere(q))) return "ignored"; // the owner turned RingCentral calling off
    const callRef = await callFor(q, target, e, ledger);
    if (!callRef) return "ignored";
    if (e.stage === "answered") await ledger.recordCallEvent(q, { providerKey: RC_KEY, externalId: e.telephonySessionId, callRef, kind: "answered", at: e.at });
    if (e.stage === "ended") {
      await ledger.recordCallEvent(q, { providerKey: RC_KEY, externalId: e.telephonySessionId, callRef, kind: "completed", at: e.at, hangupCause: e.missed ? "no_answer" : e.reason ?? undefined,
        consent: (await announcementStatus(q)).confirmedAt ? "provider_announcement" : undefined });
      await asPlatform((pq) => enqueue(pq, { providerKey: RC_KEY, operation: "ringcentral.callLog", runAfter: new Date(Date.now() + CALL_LOG_DELAY_MS), maxAttempts: 4,
        payload: { connectionId: target.connectionId, tenantId: target.tenantId, session: e.telephonySessionId, callRef } }));
    }
    return "published";
  });
}

/** Our call for this telephony session: already linked, or a recent click-to-call to the same number, or a lead with that number. */
async function callFor(q: Queryable, t: Target, e: RcCallEvent, ledger: CallLedger): Promise<string | null> {
  const linked = (await q.query<{ our_id: string }>("select our_id from integrations.external_refs where provider_key = $1 and external_id = $2", [RC_KEY, e.telephonySessionId])).rows[0];
  if (linked) return linked.our_id;
  if (!e.otherNumber) return null;
  const dial = e.viaRingOut || e.direction === "outbound" ? (await q.query<{ id: string; lead_id: string; call_id: string | null }>(`update integrations.ringcentral_dials set claimed_at = now()
      where id = (select id from integrations.ringcentral_dials where user_id = $1 and to_hash = $2 and claimed_at is null and created_at > now() - make_interval(secs => $3)
        order by created_at desc limit 1) returning id, lead_id, call_id`, [t.userId, hashSubject("phone", e.otherNumber), DIAL_MATCH_MS / 1000])).rows[0] : undefined;
  let leadId = dial?.lead_id ?? null;
  if (!leadId) {
    const { findLeadByPhone } = await import("@/modules/sales");
    leadId = (await findLeadByPhone(q, e.otherNumber, t.userId))?.leadId ?? null;
  }
  const callRef = await ledger.recordExternalCall(q, { providerKey: RC_KEY, externalId: e.telephonySessionId, direction: e.direction ?? "outbound", leadId, userId: t.userId,
    startedAt: e.at, callId: dial?.call_id ?? undefined, phone: e.otherNumber });
  if (!callRef) return null;
  await linkExternal(q, { providerKey: RC_KEY, externalId: e.telephonySessionId, entity: "call", ourId: callRef, subject: { phone: e.otherNumber } });
  return callRef;
}

// ---------- After the call: call log, recording, RingSense ----------

async function announced(tenantId: string): Promise<boolean> {
  return withSystem(tenantId, async (q) => !!(await announcementStatus(q)).confirmedAt);
}

type FollowUp = { connectionId: string; tenantId: string; session: string; callRef: string; tries?: number };

/** Background jobs RingCentral needs. Registered with the scheduler in live.ts. */
export function rcJobHandlers(ledger: () => CallLedger = callLedger): Record<string, Handler> {
  return {
    "ringcentral.callLog": async (j) => {
      const p = j.payload as FollowUp;
      const { token, userId } = await connectionAccessToken(p.connectionId);
      const entries = await job({ tenantId: p.tenantId, userId }, "calling.callLog", (signal) => calling().callLog(p.session, { signal, token }));
      if (!entries.length) throw new Error("Call log not ready yet");
      const durationSec = entries.reduce((m, x) => Math.max(m, x.durationSec), 0);
      const rec = entries.find((x) => x.recording)?.recording ?? null;
      const ok = await announced(p.tenantId);
      await withSystem(p.tenantId, async (q) => {
        const start = entries[0].startedAt ? +new Date(entries[0].startedAt) : Date.now() - durationSec * 1000;
        // Usually the call already ended on its webhook; this fills in RingCentral's own length and the consent if it didn't.
        await ledger().recordCallEvent(q, { providerKey: RC_KEY, externalId: p.session, callRef: p.callRef, kind: "completed", at: new Date(start + durationSec * 1000).toISOString(), durationSec,
          consent: ok ? "provider_announcement" : undefined });
        // Recordings (and transcripts, below) are only taken in once the owner has confirmed RingCentral's announcement.
        if (rec && ok) await ledger().saveRecording(q, { callRef: p.callRef, providerRef: `${RC_KEY}:${p.connectionId}:${rec.id}`, consentSource: "provider_announcement" });
      });
      if (rec && ok) await asPlatform((pq) => enqueue(pq, { providerKey: RC_KEY, operation: "ringcentral.insights", runAfter: new Date(Date.now() + INSIGHTS_DELAY_MS), maxAttempts: 2, payload: { ...p, tries: 0 } }));
    },
    "ringcentral.insights": async (j) => {
      const p = j.payload as FollowUp;
      if (!(await announced(p.tenantId))) return;
      const { token, userId } = await connectionAccessToken(p.connectionId);
      const i = await job({ tenantId: p.tenantId, userId }, "calling.getTranscript", (signal) => calling().insights(p.session, { signal, token }));
      if (!i) {
        // No RingSense licence, or not processed yet: look again later, a few times, then stop quietly.
        if ((p.tries ?? 0) + 1 < INSIGHTS_TRIES)
          await asPlatform((pq) => enqueue(pq, { providerKey: RC_KEY, operation: "ringcentral.insights", runAfter: new Date(Date.now() + INSIGHTS_DELAY_MS * 2 ** (p.tries ?? 0)), maxAttempts: 2, payload: { ...p, tries: (p.tries ?? 0) + 1 } }));
        return;
      }
      await withSystem(p.tenantId, (q) => ledger().saveTranscript(q, { callRef: p.callRef, text: i.transcript, providerSummary: i.summary, nextSteps: i.nextSteps }));
    },
  };
}

/**
 * Streams a RingCentral recording for playback, server-side, with the token of the rep who made the call (the person
 * listening may be the owner, whose own RingCentral user may not see it). `providerRef` is "RingCentral:<connection>:<recording>".
 * The caller has already checked the listener may hear this call; the connection must be in the caller's own business.
 */
export async function fetchRcRecording(q: Queryable, providerRef: string): Promise<{ body: ArrayBuffer; contentType: string } | null> {
  const m = /^RingCentral:([0-9a-f-]{36}):(\d{1,30})$/.exec(providerRef);
  if (!m) return null;
  const tenant = (await q.query<{ t: string | null }>("select app.current_tenant() t")).rows[0]?.t;
  const { token, tenantId } = await connectionAccessToken(m[1]);
  if (!tenant || tenantId !== tenant) return null;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20_000);
  try { return await calling().streamRecording(m[2], { signal: ac.signal, token }); } finally { clearTimeout(timer); }
}
