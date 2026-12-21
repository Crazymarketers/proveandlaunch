/**
 * Google Calendar behind the calendar contract, for a person's own Google account (developers.google.com/workspace/calendar, read 2026-12-04).
 * Least-privilege scopes: openid + email (to label the account), calendar.freebusy (free/busy only, no event details)
 * and calendar.events.owned (events on calendars the person owns; not their other calendars, settings or sharing).
 *  - listBusy     → POST /freeBusy (primary calendar)
 *  - createEvent  → POST /calendars/primary/events?conferenceDataVersion=1&sendUpdates=all (Meet link, invites the contact)
 *  - updateEvent  → PATCH  …/events/{id}?sendUpdates=all
 *  - cancelEvent  → DELETE …/events/{id}?sendUpdates=all (404/410 = already gone)
 *  - getEvent     → GET    …/events/{id} (status "cancelled" or 404/410 = gone)
 *  - watch        → POST …/events/watch (web_hook channel, our secret as the channel token); stopWatch → POST /channels/stop
 */
import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ProviderError } from "../errors";
import type { CalendarEventInput, CalendarEventState, CalendarProvider } from "../ports";
import type { Http } from "./apollo";
import { call, clean, defaultHttp, emailOrNull, idTokenClaims, iso, response, safeUrl, TokenAnswer } from "./calendar-http";

/** Adapter key for a person's own Google Calendar. */
export const GOOGLE_CALENDAR_KEY = "GoogleCalendar";
/** Scopes requested on Google's consent screen: identity, free/busy and events the app creates. */
export const GOOGLE_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/calendar.freebusy", "https://www.googleapis.com/auth/calendar.events.owned"];
/** The scopes without which booking can't work. Google lets people untick scopes on the consent screen. */
export const GOOGLE_REQUIRED = GOOGLE_SCOPES.slice(2);
const AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
/** Google's token endpoint, used to swap and refresh calendar sign-ins. */
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const TOKEN = GOOGLE_TOKEN_URL;
const REVOKE = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/calendar/v3";
const ev = (id: string) => `${API}/calendars/primary/events/${encodeURIComponent(id)}`;

/** clientIdEnv names the env var with the app's (public) client id; client() also reads the secret from the vault (oauthClient in catalog.ts). */
export type OAuthDeps = { clientIdEnv: string; client: () => Promise<{ clientId: string; clientSecret: string }>; http?: Http;
  /** Another feature on the same OAuth app (the mailbox) asks for its own scopes; read per sign-in so a setting can add one. Default: calendar. */
  scopes?: () => string[]; required?: () => string[] };
/** Env var holding the Google OAuth client id. */
export const GOOGLE_CLIENT_ID_ENV = "GOOGLE_CALENDAR_CLIENT_ID";

/** Google sign-in for a person's own calendar (PKCE): the consent URL, code exchange and token refresh. */
export function googleOAuth(d: OAuthDeps) {
  const http = d.http ?? defaultHttp;
  const token = async (form: Record<string, string>, signal: AbortSignal) => {
    const { clientId, clientSecret } = await d.client();
    const r = TokenAnswer.safeParse(await call(http, "Google", TOKEN, { form: { client_id: clientId, client_secret: clientSecret, ...form } }, signal));
    if (!r.success) throw new ProviderError("server", "Google sent an unreadable token answer");
    return r.data;
  };
  const scopes = d.scopes ?? (() => GOOGLE_SCOPES);
  return {
    get requiredScopes() { return d.required ? d.required() : GOOGLE_REQUIRED; },
    authorizeUrl(p: { state: string; codeChallenge: string; redirectUri: string }): string {
      const u = new URL(AUTH);
      u.search = new URLSearchParams({ client_id: process.env[d.clientIdEnv] ?? "", redirect_uri: p.redirectUri, response_type: "code", scope: scopes().join(" "), access_type: "offline",
        prompt: "consent", include_granted_scopes: "false", state: p.state, code_challenge: p.codeChallenge, code_challenge_method: "S256" }).toString();
      return u.toString();
    },
    async exchange(p: { code: string; verifier: string; redirectUri: string }, signal: AbortSignal) {
      const t = await token({ grant_type: "authorization_code", code: p.code, code_verifier: p.verifier, redirect_uri: p.redirectUri }, signal);
      const claims = idTokenClaims(t.id_token);
      return { accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: new Date(Date.now() + t.expires_in * 1000),
        scopes: t.scope.split(/\s+/).filter(Boolean), accountLabel: emailOrNull(claims.email) ?? "Google account" };
    },
    async refresh(refreshToken: string, signal: AbortSignal) {
      const t = await token({ grant_type: "refresh_token", refresh_token: refreshToken }, signal);
      return { accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: new Date(Date.now() + t.expires_in * 1000) };
    },
    async revoke(tokenValue: string, signal: AbortSignal) {
      await call(http, "Google", REVOKE, { form: { token: tokenValue }, okMissing: true }, signal).catch(() => {});
    },
  };
}

const When = z.object({ dateTime: iso.optional(), date: z.string().optional() }).passthrough();
const GEvent = z.object({
  id: clean(200).pipe(z.string().min(1)), status: z.string().default("confirmed"), summary: clean(200).default(""),
  start: When, end: When, hangoutLink: z.unknown().optional(),
  conferenceData: z.object({ entryPoints: z.array(z.object({ entryPointType: z.string(), uri: z.unknown() }).passthrough()).max(20).default([]) }).passthrough().optional(),
  attendees: z.array(z.object({ email: z.unknown(), responseStatus: z.unknown(), self: z.boolean().optional() }).passthrough()).max(200).default([]),
}).passthrough();

const allDay = (w: z.infer<typeof When>) => (w.dateTime ?? (w.date && /^\d{4}-\d{2}-\d{2}$/.test(w.date) ? new Date(`${w.date}T00:00:00Z`).toISOString() : null));

/** Reads a Google event into our event state, or a removed/unknown state when it doesn't parse. */
export function toState(raw: unknown): CalendarEventState {
  const r = GEvent.safeParse(raw);
  if (!r.success) throw new ProviderError("server", "The calendar sent an unreadable event");
  const e = r.data;
  const start = allDay(e.start), end = allDay(e.end);
  if (!start || !end) throw new ProviderError("server", "Google event has no time");
  const video = e.conferenceData?.entryPoints.find((p) => p.entryPointType === "video")?.uri;
  return { eventId: e.id, status: e.status === "cancelled" ? "cancelled" : "confirmed", start, end, title: e.summary, joinUrl: safeUrl(e.hangoutLink) ?? safeUrl(video),
    attendees: e.attendees.filter((a) => !a.self).flatMap((a) => { const email = emailOrNull(a.email); return email ? [{ email, response: response(a.responseStatus === "needsAction" ? "" : a.responseStatus) }] : []; }) };
}

function body(e: Partial<CalendarEventInput>) {
  const b: Record<string, unknown> = {};
  if (e.title !== undefined) b.summary = e.title.slice(0, 200);
  if (e.description !== undefined) b.description = e.description.slice(0, 4000);
  if (e.start !== undefined) b.start = { dateTime: e.start, ...(e.timeZone ? { timeZone: e.timeZone } : {}) };
  if (e.end !== undefined) b.end = { dateTime: e.end, ...(e.timeZone ? { timeZone: e.timeZone } : {}) };
  if (e.attendees !== undefined) b.attendees = e.attendees.map((email) => ({ email }));
  return b;
}

const need = (t?: string) => { if (!t) throw new ProviderError("auth", "No calendar sign-in"); return t; };

/** The Google Calendar adapter: free/busy, create, move and cancel events on a person's own calendar. */
export function googleCalendar(d: { http?: Http }): CalendarProvider {
  const http = d.http ?? defaultHttp;
  const g = (url: string, r: Parameters<typeof call>[3], signal: AbortSignal) => call(http, "Google", url, r, signal);
  const busy = async (p: { from: string; to: string }, o: { signal: AbortSignal; token?: string }) => {
    const r = z.object({ calendars: z.record(z.string(), z.object({ busy: z.array(z.object({ start: iso, end: iso })).max(2000).default([]), errors: z.array(z.unknown()).optional() }).passthrough()) })
      .safeParse(await g(`${API}/freeBusy`, { token: need(o.token), json: { timeMin: p.from, timeMax: p.to, items: [{ id: "primary" }] } }, o.signal));
    if (!r.success) throw new ProviderError("server", "Google sent an unreadable free/busy answer");
    const cal = r.data.calendars.primary;
    if (!cal || cal.errors?.length) throw new ProviderError("server", "Google couldn't read the calendar");
    return cal.busy;
  };
  return {
    async listAvailability() { return []; },
    listBusy: busy,
    async createEvent(e, o) {
      const b = { ...body(e), reminders: { useDefault: true },
        ...(e.video ? { conferenceData: { createRequest: { requestId: randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {}) };
      const s = toState(await g(`${API}/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all`, { token: need(o.token), json: b }, o.signal));
      return { eventId: s.eventId, joinUrl: s.joinUrl };
    },
    async updateEvent(id, e, o) {
      await g(`${ev(id)}?sendUpdates=all`, { method: "PATCH", token: need(o.token), json: body(e) }, o.signal);
    },
    async cancelEvent(id, o) {
      await g(`${ev(id)}?sendUpdates=all`, { method: "DELETE", token: need(o.token), okMissing: true }, o.signal);
    },
    async getEvent(id, o) {
      const raw = await g(ev(id), { token: need(o.token), okMissing: true }, o.signal);
      return raw === null ? null : toState(raw);
    },
    async watch(p, o) {
      const r = z.object({ id: z.string().max(200), resourceId: z.string().max(200), expiration: z.coerce.number().optional() }).passthrough().safeParse(
        await g(`${API}/calendars/primary/events/watch`, { token: need(o.token), json: { id: randomUUID(), type: "web_hook", address: p.url, token: p.secret, params: { ttl: String(p.ttlMin * 60) } } }, o.signal));
      if (!r.success) throw new ProviderError("server", "Google sent an unreadable watch answer");
      return { channelId: r.data.id, resourceId: r.data.resourceId, expiresAt: new Date(r.data.expiration ?? Date.now() + p.ttlMin * 60_000).toISOString() };
    },
    async stopWatch(p, o) {
      await g(`${API}/channels/stop`, { token: need(o.token), json: { id: p.channelId, resourceId: p.resourceId }, okMissing: true }, o.signal).catch((e) => {
        if (!(e instanceof ProviderError) || e.kind !== "bad_request") throw e;
      });
    },
  };
}
