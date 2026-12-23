/**
 * Microsoft 365 / Outlook calendar behind the calendar contract, for a person's own Microsoft account (Microsoft Graph v1.0,
 * learn.microsoft.com/graph, read 2026-12-04). Least-privilege delegated scopes: openid + email (account label),
 * offline_access (refresh token) and Calendars.ReadWrite (the one permission that covers reading busy times and creating,
 * changing and cancelling the person's own events; no mail, contacts or other people's calendars).
 *  - listBusy     → GET  /me/calendarView (times only: start, end, showAs, isCancelled)
 *  - createEvent  → POST /me/events with isOnlineMeeting (the calendar's own meeting link); Outlook sends the invitation
 *  - updateEvent  → PATCH /me/events/{id} (attendees get the update)
 *  - cancelEvent  → POST /me/events/{id}/cancel (attendees get the cancellation; 404 = already gone)
 *  - getEvent     → GET  /me/events/{id} (isCancelled or 404 = gone)
 *  - watch        → POST /subscriptions (resource me/events, our secret as clientState); stopWatch → DELETE /subscriptions/{id}
 */
import "server-only";
import { z } from "zod";
import { ProviderError } from "../errors";
import type { CalendarEventInput, CalendarEventState, CalendarProvider } from "../ports";
import type { Http } from "./apollo";
import { call, clean, defaultHttp, emailOrNull, idTokenClaims, response, safeUrl, TokenAnswer } from "./calendar-http";
import type { OAuthDeps } from "./google-calendar";

/** Adapter key for a person's own Microsoft 365 calendar. */
export const MICROSOFT_CALENDAR_KEY = "Microsoft365";
/** Env var holding the Microsoft OAuth client id. */
export const MICROSOFT_CLIENT_ID_ENV = "MICROSOFT_CALENDAR_CLIENT_ID";
const GRAPH = "https://graph.microsoft.com/v1.0";
const CAL_SCOPE = "https://graph.microsoft.com/Calendars.ReadWrite";
/** Scopes requested on Microsoft's consent screen. */
export const MICROSOFT_SCOPES = ["openid", "email", "offline_access", CAL_SCOPE];
/** Scopes booking can't work without. */
export const MICROSOFT_REQUIRED = ["Calendars.ReadWrite"];
/**
 * Microsoft's sign-in address. MICROSOFT_CALENDAR_TENANT can narrow it to one organisation; the default accepts any
 * work or school account.
 */
export const microsoftLogin = () => `https://login.microsoftonline.com/${encodeURIComponent(process.env.MICROSOFT_CALENDAR_TENANT || "common")}/oauth2/v2.0`;
const login = microsoftLogin;
const UTC = { Prefer: 'outlook.timezone="UTC"' };
/** Graph returns scopes with or without the resource prefix; compare on the bare name. */
const bare = (s: string) => s.replace(/^https:\/\/graph\.microsoft\.com\//i, "");

/** Microsoft sign-in for a person's own calendar (PKCE): the consent URL, code exchange and token refresh. */
export function microsoftOAuth(d: OAuthDeps) {
  const http = d.http ?? defaultHttp;
  const scopes = d.scopes ?? (() => MICROSOFT_SCOPES);
  const token = async (form: Record<string, string>, signal: AbortSignal) => {
    const { clientId, clientSecret } = await d.client();
    const r = TokenAnswer.safeParse(await call(http, "Microsoft", `${login()}/token`,
      { form: { client_id: clientId, client_secret: clientSecret, scope: scopes().join(" "), ...form } }, signal));
    if (!r.success) throw new ProviderError("server", "Microsoft sent an unreadable token answer");
    return r.data;
  };
  return {
    get requiredScopes() { return d.required ? d.required() : MICROSOFT_REQUIRED; },
    authorizeUrl(p: { state: string; codeChallenge: string; redirectUri: string }): string {
      const u = new URL(`${login()}/authorize`);
      u.search = new URLSearchParams({ client_id: process.env[d.clientIdEnv] ?? "", response_type: "code", redirect_uri: p.redirectUri, response_mode: "query", scope: scopes().join(" "),
        state: p.state, code_challenge: p.codeChallenge, code_challenge_method: "S256", prompt: "select_account" }).toString();
      return u.toString();
    },
    async exchange(p: { code: string; verifier: string; redirectUri: string }, signal: AbortSignal) {
      const t = await token({ grant_type: "authorization_code", code: p.code, code_verifier: p.verifier, redirect_uri: p.redirectUri }, signal);
      const c = idTokenClaims(t.id_token);
      return { accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: new Date(Date.now() + t.expires_in * 1000),
        scopes: t.scope.split(/\s+/).filter(Boolean).map(bare), accountLabel: emailOrNull(c.email) ?? emailOrNull(c.preferred_username) ?? "Microsoft account" };
    },
    async refresh(refreshToken: string, signal: AbortSignal) {
      const t = await token({ grant_type: "refresh_token", refresh_token: refreshToken }, signal);
      return { accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: new Date(Date.now() + t.expires_in * 1000) };
    },
    // Microsoft has no endpoint to revoke one app's delegated token; disconnecting wipes ours and the person can remove the app at myaccount.microsoft.com.
  };
}

/** Graph gives UTC wall-clock times without an offset when asked for UTC. */
const utc = z.object({ dateTime: z.string().max(40), timeZone: z.string().max(64).optional() }).passthrough()
  .transform((w, ctx) => { const t = Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(w.dateTime) ? w.dateTime : `${w.dateTime}Z`); if (!Number.isFinite(t)) { ctx.addIssue({ code: "custom", message: "bad time" }); return z.NEVER; } return new Date(t).toISOString(); });
const MEvent = z.object({
  id: clean(400).pipe(z.string().min(1)), subject: clean(200).nullish().transform((s) => s ?? ""), isCancelled: z.boolean().optional(),
  start: utc, end: utc, onlineMeeting: z.object({ joinUrl: z.unknown() }).passthrough().nullish(), onlineMeetingUrl: z.unknown().optional(),
  attendees: z.array(z.object({ emailAddress: z.object({ address: z.unknown() }).passthrough(), status: z.object({ response: z.unknown() }).passthrough().optional() }).passthrough()).max(200).default([]),
}).passthrough();

/** Reads a Microsoft Graph event into our event state. */
export function toState(raw: unknown): CalendarEventState {
  const r = MEvent.safeParse(raw);
  if (!r.success) throw new ProviderError("server", "The calendar sent an unreadable event");
  const e = r.data;
  return { eventId: e.id, status: e.isCancelled ? "cancelled" : "confirmed", start: e.start, end: e.end, title: e.subject,
    joinUrl: safeUrl(e.onlineMeeting?.joinUrl) ?? safeUrl(e.onlineMeetingUrl),
    attendees: e.attendees.flatMap((a) => { const email = emailOrNull(a.emailAddress.address); return email ? [{ email, response: response(a.status?.response === "none" || a.status?.response === "notResponded" ? "" : a.status?.response) }] : []; }) };
}

const wall = (isoTime: string) => ({ dateTime: new Date(isoTime).toISOString().slice(0, 23), timeZone: "UTC" });
function body(e: Partial<CalendarEventInput>) {
  const b: Record<string, unknown> = {};
  if (e.title !== undefined) b.subject = e.title.slice(0, 200);
  if (e.description !== undefined) b.body = { contentType: "text", content: e.description.slice(0, 4000) };
  if (e.start !== undefined) b.start = wall(e.start);
  if (e.end !== undefined) b.end = wall(e.end);
  if (e.attendees !== undefined) b.attendees = e.attendees.map((address) => ({ emailAddress: { address }, type: "required" }));
  return b;
}
const ev = (id: string) => `${GRAPH}/me/events/${encodeURIComponent(id)}`;
const SELECT = "$select=id,subject,start,end,isCancelled,onlineMeeting,onlineMeetingUrl,attendees";
const need = (t?: string) => { if (!t) throw new ProviderError("auth", "No calendar sign-in"); return t; };

/** The Microsoft 365 calendar adapter: free/busy, create, move and cancel events on a person's own calendar. */
export function microsoftCalendar(d: { http?: Http }): CalendarProvider {
  const http = d.http ?? defaultHttp;
  const g = (url: string, r: Parameters<typeof call>[3], signal: AbortSignal) => call(http, "Microsoft", url, { ...r, headers: { ...UTC, ...(r.headers ?? {}) } }, signal);
  const Page = z.object({ value: z.array(z.object({ start: utc, end: utc, showAs: z.string().optional(), isCancelled: z.boolean().optional() }).passthrough()).max(1000), "@odata.nextLink": z.string().optional() }).passthrough();
  return {
    async listAvailability() { return []; },
    async listBusy(p, o) {
      const out: { start: string; end: string }[] = [];
      let url: string | undefined = `${GRAPH}/me/calendarView?${new URLSearchParams({ startDateTime: p.from, endDateTime: p.to, $select: "start,end,showAs,isCancelled", $top: "250" })}`;
      for (let page = 0; url && page < 4; page++) {
        const r = Page.safeParse(await g(url, { token: need(o.token) }, o.signal));
        if (!r.success) throw new ProviderError("server", "Microsoft sent an unreadable calendar answer");
        for (const x of r.data.value) if (!x.isCancelled && x.showAs !== "free" && x.showAs !== "workingElsewhere") out.push({ start: x.start, end: x.end });
        const next = r.data["@odata.nextLink"];
        url = next && next.startsWith(`${GRAPH}/`) ? next : undefined;
      }
      return out;
    },
    async createEvent(e, o) {
      const s = toState(await g(`${GRAPH}/me/events`, { token: need(o.token), json: { ...body(e), allowNewTimeProposals: true, ...(e.video ? { isOnlineMeeting: true } : {}) } }, o.signal));
      return { eventId: s.eventId, joinUrl: s.joinUrl };
    },
    async updateEvent(id, e, o) {
      await g(ev(id), { method: "PATCH", token: need(o.token), json: body(e) }, o.signal);
    },
    async cancelEvent(id, o) {
      await g(`${ev(id)}/cancel`, { token: need(o.token), json: { comment: "This meeting has been cancelled." }, okMissing: true }, o.signal);
    },
    async getEvent(id, o) {
      const raw = await g(`${ev(id)}?${SELECT}`, { token: need(o.token), okMissing: true }, o.signal);
      return raw === null ? null : toState(raw);
    },
    async watch(p, o) {
      const r = z.object({ id: z.string().max(200), expirationDateTime: z.string() }).passthrough().safeParse(await g(`${GRAPH}/subscriptions`, { token: need(o.token), json: {
        changeType: "updated,deleted", notificationUrl: p.url, resource: "me/events", expirationDateTime: new Date(Date.now() + p.ttlMin * 60_000).toISOString(), clientState: p.secret } }, o.signal));
      if (!r.success) throw new ProviderError("server", "Microsoft sent an unreadable subscription answer");
      return { channelId: r.data.id, resourceId: null, expiresAt: new Date(r.data.expirationDateTime).toISOString() };
    },
    async stopWatch(p, o) {
      await g(`${GRAPH}/subscriptions/${encodeURIComponent(p.channelId)}`, { method: "DELETE", token: need(o.token), okMissing: true }, o.signal);
    },
  };
}
