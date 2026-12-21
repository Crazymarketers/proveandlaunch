/**
 * Each person's own calendar (Google or Microsoft 365). Feature code calls these through the facade and never sees a token,
 * an adapter or a provider id: it gets free times, a booking with its video link, and the events' current state.
 * With no live calendar adapter switched on, the demo calendar answers so the app runs with no keys (marked demo).
 */
import "server-only";
import { timingSafeEqual } from "node:crypto";
import type { Queryable } from "@/shared/db/client";
import { decryptConnection, encryptConnection, hashToken, newToken } from "@/shared/security/crypto";
import { getAdapter, isSwitchedOn, listAdapters } from "./catalog";
import { invoke } from "./call";
import { ProviderError } from "./errors";
import { ProviderUnavailable } from "./contract";
import type { Busy, CalendarEventInput, CalendarEventState } from "./ports";
import { freeSlots, isTimeZone, slotWindow, type Slot, type SlotRules } from "./slots";
import { asPlatform } from "./runtime";
import { linkExternal } from "./webhooks";
import { listUserConnections } from "./user-connections";

/** A calendar the person can connect, as the settings screen lists it. */
export type CalendarChoice = { key: string; label: string };
/** The signed-in person's calendar state: demo, connected, needs reconnect or not connected. */
export type MyCalendar =
  | { state: "demo" }
  | { state: "connected"; account: string; label: string; key: string }
  | { state: "needs_reconnect"; account: string; label: string; choices: CalendarChoice[] }
  | { state: "not_connected"; choices: CalendarChoice[] };

/** Notification channels last this long; they are renewed when less than a day is left. */
export const WATCH_TTL_MIN = 4200;
const RENEW_BEFORE_MS = 86_400_000;
/** A person's meetings are re-read at least this often, whatever the notifications say. */
export const RESYNC_MS = 15 * 60_000;

const LABEL: Record<string, string> = { GoogleCalendar: "Google Calendar", Microsoft365: "Microsoft 365" };

/** Calendar adapters a person can connect right now: registered for the calendar contract, signed in per person, switched on, with an app client id. */
export function liveCalendars(): CalendarChoice[] {
  return listAdapters().filter((d) => d.ownership === "user" && d.ports.calendar && isSwitchedOn(d) && !!d.oauth && clientIdSet(d.key))
    .map((d) => ({ key: d.key, label: LABEL[d.key] ?? d.key }));
}
const CLIENT_ID_ENV: Record<string, string> = { GoogleCalendar: "GOOGLE_CALENDAR_CLIENT_ID", Microsoft365: "MICROSOFT_CALENDAR_CLIENT_ID" };
const clientIdSet = (key: string) => !!CLIENT_ID_ENV[key] && !!process.env[CLIENT_ID_ENV[key]];

type Using = { key: string; demo: boolean };
/** Which calendar serves the current person: their connected one, the demo, or none. */
async function using(q: Queryable): Promise<Using | MyCalendar> {
  const choices = liveCalendars();
  if (!choices.length) return { key: "mock", demo: true };
  const mine = (await listUserConnections(q)).filter((c) => choices.some((x) => x.key === c.providerKey) && c.status !== "disconnected");
  const active = mine.find((c) => c.status === "active");
  if (active) return { key: active.providerKey, demo: false };
  const stale = mine[0];
  if (stale) return { state: "needs_reconnect", account: stale.accountLabel, label: LABEL[stale.providerKey] ?? stale.providerKey, choices };
  return { state: "not_connected", choices };
}
const isUsing = (u: Using | MyCalendar): u is Using => "key" in u;

/** Thrown when booking needs a connected calendar that isn't there. */
export class CalendarNotConnected extends Error {
  constructor(public status: MyCalendar) { super(status.state === "needs_reconnect" ? "Your calendar sign-in expired. Connect it again." : "Connect your calendar first."); this.name = "CalendarNotConnected"; }
}
async function need(q: Queryable): Promise<Using> {
  const u = await using(q);
  if (!isUsing(u)) throw new CalendarNotConnected(u);
  return u;
}

/** The signed-in person's calendar state. */
export async function status(q: Queryable): Promise<MyCalendar> {
  const u = await using(q);
  if (!isUsing(u)) return u;
  if (u.demo) return { state: "demo" };
  const c = (await listUserConnections(q)).find((x) => x.providerKey === u.key)!;
  return { state: "connected", account: c.accountLabel, label: LABEL[u.key] ?? u.key, key: u.key };
}

/** The provider and id behind one of our meetings. */
async function eventRef(q: Queryable, meetingId: string) {
  const r = (await q.query<{ provider_key: string; external_id: string }>(`select provider_key, external_id from integrations.external_refs
    where entity = 'event' and our_id = $1 order by created_at desc limit 1`, [meetingId])).rows[0];
  if (!r) throw new Error("That meeting isn't on a calendar");
  return r;
}

async function busy(q: Queryable, u: Using, p: { from: string; to: string }): Promise<Busy[]> {
  return (await invoke(q, "calendar", "listBusy", [p], { only: u.key, payload: { op: "busy" } })).value;
}

/** Free times on the current person's calendar, by the shared slot rules. */
export async function freeTimes(q: Queryable, rules: SlotRules): Promise<Slot[]> {
  if (!isTimeZone(rules.timeZone)) throw new Error("Unknown time zone");
  const u = await need(q);
  return freeSlots(await busy(q, u, slotWindow(rules.days ?? 7)), rules);
}
/** True when nothing on the calendar overlaps the time (checked again just before booking). */
export async function isFree(q: Queryable, p: { start: string; end: string }): Promise<boolean> {
  const u = await need(q);
  return !(await busy(q, u, { from: p.start, to: p.end })).some((b) => b.start < p.end && b.end > p.start);
}

/**
 * Books the meeting on the current person's calendar, with the calendar's own video link, and invites the contact.
 * Links the event to our meeting (and the contact's privacy fingerprint, so erasure removes the link).
 */
export async function book(q: Queryable, p: { meetingId: string; event: CalendarEventInput; contactEmail: string }): Promise<{ joinUrl: string | null; demo: boolean }> {
  const u = await need(q);
  const r = await invoke(q, "calendar", "createEvent", [{ ...p.event, attendees: [p.contactEmail], video: true }], { only: u.key, payload: { meetingId: p.meetingId } });
  await linkExternal(q, { providerKey: u.key, externalId: r.value.eventId, entity: "event", ourId: p.meetingId, subject: { email: p.contactEmail } });
  return { joinUrl: r.value.joinUrl ?? null, demo: u.demo };
}

/** Undoes a booking whose own record couldn't be saved. Best effort: never throws. */
export async function unbook(q: Queryable, meetingId: string): Promise<void> {
  try { await cancel(q, meetingId); } catch { /* the event stays; the rep sees it in their calendar */ }
}

/** Moves a booked meeting's calendar event. */
export async function move(q: Queryable, meetingId: string, p: { start: string; end: string; timeZone?: string }): Promise<void> {
  const ref = await eventRef(q, meetingId);
  await invoke(q, "calendar", "updateEvent", [ref.external_id, p], { only: ref.provider_key, payload: { meetingId } });
}
/** Cancels a booked meeting's calendar event. */
export async function cancel(q: Queryable, meetingId: string): Promise<void> {
  const ref = await eventRef(q, meetingId);
  await invoke(q, "calendar", "cancelEvent", [ref.external_id], { only: ref.provider_key, payload: { meetingId } });
}

/**
 * The current state of each meeting's event on the current person's calendar: the state, or null when the event is gone.
 * A meeting whose calendar couldn't be read is left out (never reported as cancelled).
 */
export async function readEvents(q: Queryable, meetingIds: string[]): Promise<Map<string, CalendarEventState | null>> {
  const out = new Map<string, CalendarEventState | null>();
  if (!meetingIds.length) return out;
  const refs = (await q.query<{ our_id: string; provider_key: string; external_id: string }>(`select distinct on (our_id) our_id, provider_key, external_id from integrations.external_refs
    where entity = 'event' and our_id = any($1::uuid[]) order by our_id, created_at desc`, [meetingIds])).rows;
  for (const r of refs) {
    try { out.set(r.our_id, (await invoke(q, "calendar", "getEvent", [r.external_id], { only: r.provider_key, payload: { meetingId: r.our_id } })).value); }
    catch (e) { if (!(e instanceof ProviderError) && !(e instanceof ProviderUnavailable)) throw e; }
  }
  return out;
}

// ---------- Change notifications (two-way sync) ----------

const notifyAad = (tenantId: string, userId: string, key: string) => `${tenantId}:${userId}:${key}:notify`;
type ChannelRow = { tenant_id: string; user_id: string; provider_key: string; notify_token_hash: string; notify_secret_ct: string; channel_id: string | null; resource_id: string | null; expires_at: Date | null };

/**
 * Makes sure the current person's calendar tells us about changes: a channel with its own secret address, renewed before it
 * expires. Needs an https APP_URL (providers only call https). Returns false when there's nothing to watch.
 */
export async function ensureWatch(q: Queryable): Promise<boolean> {
  const u = await using(q);
  if (!isUsing(u) || u.demo) return false;
  const base = process.env.APP_URL ?? "";
  const me = (await q.query<{ t: string; u: string }>("select app.current_tenant() t, app.current_user_id() u")).rows[0];
  const row = (await q.query<ChannelRow>("select * from integrations.calendar_channels where provider_key = $1 for update", [u.key])).rows[0];
  if (row?.channel_id && row.expires_at && +row.expires_at - Date.now() > RENEW_BEFORE_MS) return true;
  const token = newToken(), secret = newToken();
  if (!base.startsWith("https://")) {
    // No public https address (local dev): no notifications, but the person is still re-read every RESYNC_MS.
    if (!row) await q.query(`insert into integrations.calendar_channels(tenant_id, user_id, provider_key, notify_token_hash, notify_secret_ct, sync_requested_at)
      values ($1,$2,$3,$4,$5, now()) on conflict do nothing`, [me.t, me.u, u.key, hashToken(token), encryptConnection(secret, notifyAad(me.t, me.u, u.key))]);
    return false;
  }
  const url = new URL(`/api/calendar/notify/${u.key}/${token}`, base).toString();
  const w = (await invoke(q, "calendar", "watch", [{ url, secret, ttlMin: WATCH_TTL_MIN }], { only: u.key, payload: { op: "watch" } })).value;
  if (row?.channel_id) {
    const old = row;
    await invoke(q, "calendar", "stopWatch", [{ channelId: old.channel_id!, resourceId: old.resource_id }], { only: u.key, payload: { op: "stopWatch" } }).catch(() => {});
  }
  await q.query(`insert into integrations.calendar_channels(tenant_id, user_id, provider_key, notify_token_hash, notify_secret_ct, channel_id, resource_id, expires_at, sync_requested_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8, now())
    on conflict (tenant_id, user_id, provider_key) do update set notify_token_hash = excluded.notify_token_hash, notify_secret_ct = excluded.notify_secret_ct,
      channel_id = excluded.channel_id, resource_id = excluded.resource_id, expires_at = excluded.expires_at`,
    [me.t, me.u, u.key, hashToken(token), encryptConnection(secret, notifyAad(me.t, me.u, u.key)), w.channelId.slice(0, 200), w.resourceId?.slice(0, 200) ?? null, w.expiresAt]);
  return true;
}

/** Stops the current person's channel for a provider and forgets it (on disconnect). */
export async function stopWatch(q: Queryable, providerKey: string): Promise<void> {
  const row = (await q.query<ChannelRow>("delete from integrations.calendar_channels where provider_key = $1 returning *", [providerKey])).rows[0];
  if (row?.channel_id) await invoke(q, "calendar", "stopWatch", [{ channelId: row.channel_id, resourceId: row.resource_id }], { only: providerKey }).catch(() => {});
}

/** How the calendar webhook handler answers, and whose calendar to sync. */
export type Notified = { status: 200 | 202 | 401 | 404 | 413; body?: string; contentType?: string; sync?: { tenantId: string; userId: string } };

const same = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/**
 * A provider says something changed on someone's calendar. Nothing in the notice is trusted beyond who it is for: the
 * address must be one we issued, the secret must match (constant-time), and the channel must be the current one. The
 * person's meetings are then re-read from their calendar with their own sign-in, so a forged notice can't change anything.
 */
export async function receiveNotification(input: { providerKey: string; address: string; raw: string; headers: Headers; query: URLSearchParams }): Promise<Notified> {
  const { providerKey, address, raw, headers, query } = input;
  if (!(providerKey in LABEL) || !getAdapter(providerKey) || address.length < 20 || address.length > 100) return { status: 404 };
  if (raw.length > 200_000) return { status: 413 };
  const row = await asPlatform(async (pq) => (await pq.query<ChannelRow>("select * from integrations.calendar_channels where notify_token_hash = $1 and provider_key = $2",
    [hashToken(address), providerKey])).rows[0]);
  if (!row) return { status: 404 };
  const secret = decryptConnection(row.notify_secret_ct, notifyAad(row.tenant_id, row.user_id, providerKey));

  if (providerKey === "Microsoft365") {
    // Subscription check: echo the token as plain text (never HTML) within 10 seconds.
    const v = query.get("validationToken");
    if (v !== null) return v.length <= 1024 ? { status: 200, body: v, contentType: "text/plain; charset=utf-8" } : { status: 401 };
    let items: { clientState?: unknown; subscriptionId?: unknown }[];
    try { const j = JSON.parse(raw) as { value?: unknown }; items = Array.isArray(j.value) ? j.value.slice(0, 100) : []; } catch { return { status: 401 }; }
    if (!items.length || !items.every((i) => typeof i.clientState === "string" && same(i.clientState, secret) && i.subscriptionId === row.channel_id)) return refused(providerKey);
  } else {
    const tok = headers.get("x-goog-channel-token") ?? "", ch = headers.get("x-goog-channel-id") ?? "";
    if (!same(tok, secret) || ch !== row.channel_id) return refused(providerKey);
    if (headers.get("x-goog-resource-state") === "sync") return { status: 200 };
  }
  // Providers resend notices and send several for one change. Only the first in a minute starts a re-read now; the rest
  // are acknowledged and left to it (or to the scheduler, which picks up any request still pending), so a duplicate does nothing.
  await asPlatform((pq) => pq.query("update integrations.calendar_channels set sync_requested_at = now() where notify_token_hash = $1", [row.notify_token_hash]));
  const fresh = (await asPlatform((pq) => pq.query(`update integrations.calendar_channels set notified_at = now() where notify_token_hash = $1
    and (notified_at is null or notified_at < now() - interval '60 seconds') returning 1`, [row.notify_token_hash]))).rowCount;
  if (!fresh) return { status: 202 };
  return { status: 202, sync: { tenantId: row.tenant_id, userId: row.user_id } };
}
const refused = (providerKey: string): Notified => {
  console.warn(JSON.stringify({ level: "warn", msg: "calendar notification refused", provider: providerKey.slice(0, 60) }));
  return { status: 401 };
};

/** People whose meetings are due a re-read: a notice arrived, or the last read is older than RESYNC_MS. Platform work. */
export async function dueForSync(limit = 50): Promise<{ tenantId: string; userId: string }[]> {
  return asPlatform(async (pq) => (await pq.query<{ tenant_id: string; user_id: string }>(`select tenant_id, user_id from integrations.calendar_channels
    where sync_requested_at is not null or last_synced_at is null or last_synced_at < now() - make_interval(secs => $1) or expires_at < now() + interval '1 day'
    order by sync_requested_at nulls last, last_synced_at nulls first limit $2`, [RESYNC_MS / 1000, limit])).rows.map((r) => ({ tenantId: r.tenant_id, userId: r.user_id })));
}
/** Records that the current person's meetings were just re-read. */
export async function markSynced(q: Queryable): Promise<void> {
  await q.query("update integrations.calendar_channels set sync_requested_at = null, last_synced_at = now() where user_id = app.current_user_id()");
}
