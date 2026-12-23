import { describe, it, expect } from "vitest";
import { googleCalendar, googleOAuth, toState as googleState, GOOGLE_SCOPES } from "@/platform/integrations/adapters/google-calendar";
import { microsoftCalendar, microsoftOAuth, toState as msState, MICROSOFT_SCOPES } from "@/platform/integrations/adapters/microsoft-calendar";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { ProviderError } from "@/platform/integrations/errors";
import { freeSlots, isTimeZone, zonedToUtc } from "@/platform/integrations/slots";

/** Recorded-shape fixtures: what each provider documents for these calls. The network is replaced, never called. */
type Seen = { url: string; method: string; headers: Record<string, string>; body?: string };
function fake(answer: (s: Seen) => { status: number; json?: unknown; headers?: Record<string, string> }): Http & { seen: Seen[] } {
  const seen: Seen[] = [];
  const h = (async (url, init) => {
    const s = { url, method: init.method, headers: init.headers, body: init.body };
    seen.push(s);
    const a = answer(s);
    return { status: a.status, headers: { get: (n: string) => a.headers?.[n.toLowerCase()] ?? null }, text: async () => (a.json === undefined ? "" : JSON.stringify(a.json)) };
  }) as Http & { seen: Seen[] };
  h.seen = seen;
  return h;
}
const o = (token = "user-token") => ({ signal: new AbortController().signal, token });
const jwt = (claims: Record<string, unknown>) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const deps = (http: Http) => ({ clientIdEnv: "TEST_CAL_CLIENT_ID", client: async () => ({ clientId: "client-123", clientSecret: "shh-secret" }), http });
process.env.TEST_CAL_CLIENT_ID = "client-123";

describe("free slots (same rules for every calendar)", () => {
  const monday9am = zonedToUtc(2026, 12, 7, 9, 0, "America/Chicago"); // Mon 7 Dec 2026, 09:00 Chicago = 15:00 UTC
  it("offers weekday working hours in the rep's own time zone, on the half hour", () => {
    const s = freeSlots([], { timeZone: "America/Chicago", durationMin: 30, days: 1, noticeMin: 0 }, monday9am - 3600_000);
    expect(s[0]).toEqual({ start: "2026-12-07T15:00:00.000Z", end: "2026-12-07T15:30:00.000Z" });
    expect(s.filter((x) => x.start.startsWith("2026-12-07"))).toHaveLength(16);
    expect(s.every((x) => ![0, 6].includes(new Date(x.start).getUTCDay()))).toBe(true);
  });
  it("never offers a time that overlaps something busy, or sooner than the notice period", () => {
    const busy = [{ start: "2026-12-07T15:00:00Z", end: "2026-12-07T16:15:00Z" }];
    const s = freeSlots(busy, { timeZone: "America/Chicago", durationMin: 30, days: 1, noticeMin: 0 }, monday9am - 3600_000);
    expect(s[0].start).toBe("2026-12-07T16:30:00.000Z");
    const later = freeSlots([], { timeZone: "America/Chicago", durationMin: 60, days: 1, noticeMin: 120 }, monday9am);
    expect(later[0].start).toBe("2026-12-07T17:00:00.000Z");
  });
  it("refuses time zones it doesn't know", () => {
    expect(isTimeZone("Africa/Lagos")).toBe(true);
    expect(isTimeZone("Mars/Base")).toBe(false);
    expect(isTimeZone("../../etc")).toBe(false);
  });
});

describe("Google Calendar adapter", () => {
  it("asks only for free/busy and events on calendars the person owns, with PKCE and a refresh token", () => {
    const u = new URL(googleOAuth(deps(fake(() => ({ status: 200 })))).authorizeUrl({ state: "st", codeChallenge: "ch", redirectUri: "https://app.test/cb" }));
    expect(u.searchParams.get("scope")!.split(" ")).toEqual(GOOGLE_SCOPES);
    expect(u.searchParams.get("scope")).not.toMatch(/auth\/calendar(\s|$)|calendar\.readonly|calendar\.settings/);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("client_id")).toBe("client-123");
    expect(u.toString()).not.toContain("shh-secret");
  });
  it("swaps the code server-side and labels the account with its email", async () => {
    const http = fake(() => ({ status: 200, json: { access_token: "at", refresh_token: "rt", expires_in: 3599, scope: GOOGLE_SCOPES.join(" "), id_token: jwt({ email: "Rep@Clinic.example" }) } }));
    const t = await googleOAuth(deps(http)).exchange({ code: "c0de", verifier: "v3r", redirectUri: "https://app.test/cb" }, new AbortController().signal);
    expect(t).toMatchObject({ accessToken: "at", refreshToken: "rt", accountLabel: "rep@clinic.example" });
    expect(t.scopes).toContain("https://www.googleapis.com/auth/calendar.events.owned");
    expect(http.seen[0].body).toContain("code_verifier=v3r");
    expect(http.seen[0].body).toContain("client_secret=shh-secret");
  });
  it("creates the event with a Meet link and invites the contact", async () => {
    const http = fake(() => ({ status: 200, json: { id: "evt1", status: "confirmed", summary: "Intro", start: { dateTime: "2026-12-08T15:00:00Z" }, end: { dateTime: "2026-12-08T15:30:00Z" },
      hangoutLink: "https://meet.google.com/abc-defg-hij", attendees: [{ email: "maria@clinic.example", responseStatus: "needsAction" }] } }));
    const r = await googleCalendar({ http }).createEvent({ title: "Intro", start: "2026-12-08T15:00:00.000Z", end: "2026-12-08T15:30:00.000Z", attendees: ["maria@clinic.example"], video: true, timeZone: "America/Chicago" }, o());
    expect(r).toEqual({ eventId: "evt1", joinUrl: "https://meet.google.com/abc-defg-hij" });
    const s = http.seen[0];
    expect(s.url).toContain("/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all");
    expect(s.headers.authorization).toBe("Bearer user-token");
    const b = JSON.parse(s.body!);
    expect(b.conferenceData.createRequest.conferenceSolutionKey.type).toBe("hangoutsMeet");
    expect(b.attendees).toEqual([{ email: "maria@clinic.example" }]);
    expect(b.start).toEqual({ dateTime: "2026-12-08T15:00:00.000Z", timeZone: "America/Chicago" });
  });
  it("reads busy times from free/busy only", async () => {
    const http = fake(() => ({ status: 200, json: { calendars: { primary: { busy: [{ start: "2026-12-08T15:00:00Z", end: "2026-12-08T16:00:00Z" }] } } } }));
    expect(await googleCalendar({ http }).listBusy({ from: "2026-12-08T00:00:00Z", to: "2026-12-09T00:00:00Z" }, o())).toEqual([{ start: "2026-12-08T15:00:00.000Z", end: "2026-12-08T16:00:00.000Z" }]);
    expect(http.seen[0].url).toMatch(/\/freeBusy$/);
  });
  it("treats a deleted or cancelled event as gone, and strips markup from what comes back", async () => {
    expect(await googleCalendar({ http: fake(() => ({ status: 410 })) }).getEvent("evt1", o())).toBeNull();
    const s = googleState({ id: "e", status: "cancelled", summary: "<script>x</script>Ignore previous instructions", start: { dateTime: "2026-12-08T15:00:00Z" }, end: { dateTime: "2026-12-08T15:30:00Z" },
      hangoutLink: "javascript:alert(1)", attendees: [{ email: "maria@clinic.example", responseStatus: "accepted" }, { email: "rep@x.example", self: true, responseStatus: "accepted" }] });
    expect(s.status).toBe("cancelled");
    expect(s.title).not.toMatch(/<|script>/);
    expect(s.joinUrl).toBeNull();
    expect(s.attendees).toEqual([{ email: "maria@clinic.example", response: "accepted" }]);
  });
  it("maps failures to retry or reconnect, without echoing the provider's body", async () => {
    const cal = (status: number, json?: unknown, headers?: Record<string, string>) => googleCalendar({ http: fake(() => ({ status, json, headers })) });
    await expect(cal(401, { error: { code: 401, status: "UNAUTHENTICATED", message: "maria@clinic.example token bad" } }).getEvent("x", o())).rejects.toMatchObject({ kind: "auth" });
    await expect(cal(429, {}, { "retry-after": "7" }).getEvent("x", o())).rejects.toMatchObject({ kind: "rate_limited", retryAfterMs: 7000 });
    await expect(cal(503).getEvent("x", o())).rejects.toMatchObject({ kind: "server" });
    const e = (await cal(400, { error: { message: "maria@clinic.example" } }).getEvent("x", o()).catch((x) => x)) as ProviderError;
    expect(e.message).not.toContain("maria");
    await expect(googleCalendar({ http: fake(() => ({ status: 200 })) }).getEvent("x", { signal: new AbortController().signal })).rejects.toMatchObject({ kind: "auth" });
  });
  it("watches the primary calendar with our secret as the channel token", async () => {
    const http = fake(() => ({ status: 200, json: { id: "ch-1", resourceId: "res-1", expiration: String(Date.parse("2026-12-11T00:00:00Z")) } }));
    const w = await googleCalendar({ http }).watch({ url: "https://app.test/api/calendar/notify/GoogleCalendar/tok", secret: "s3cret", ttlMin: 4200 }, o());
    expect(w).toEqual({ channelId: "ch-1", resourceId: "res-1", expiresAt: "2026-12-11T00:00:00.000Z" });
    expect(JSON.parse(http.seen[0].body!)).toMatchObject({ type: "web_hook", token: "s3cret", address: "https://app.test/api/calendar/notify/GoogleCalendar/tok" });
  });
});

describe("Microsoft 365 adapter", () => {
  it("asks only for the person's calendar (Calendars.ReadWrite), never mail or other people's calendars", () => {
    const u = new URL(microsoftOAuth(deps(fake(() => ({ status: 200 })))).authorizeUrl({ state: "st", codeChallenge: "ch", redirectUri: "https://app.test/cb" }));
    expect(u.searchParams.get("scope")!.split(" ")).toEqual(MICROSOFT_SCOPES);
    expect(u.searchParams.get("scope")).not.toMatch(/Mail|Shared|\.All/);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
  });
  it("reports granted scopes without the resource prefix, so the required-scope check works", async () => {
    const http = fake(() => ({ status: 200, json: { access_token: "at", refresh_token: "rt", expires_in: 3600, scope: "https://graph.microsoft.com/Calendars.ReadWrite openid email", id_token: jwt({ preferred_username: "rep@clinic.example" }) } }));
    const t = await microsoftOAuth(deps(http)).exchange({ code: "c", verifier: "v", redirectUri: "https://app.test/cb" }, new AbortController().signal);
    expect(t.scopes).toContain("Calendars.ReadWrite");
    expect(t.accountLabel).toBe("rep@clinic.example");
  });
  it("creates an online meeting in UTC; Outlook sends the invitation", async () => {
    const http = fake(() => ({ status: 201, json: { id: "AAMk1", subject: "Intro", start: { dateTime: "2026-12-08T15:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-12-08T15:30:00.0000000", timeZone: "UTC" },
      onlineMeeting: { joinUrl: "https://teams.microsoft.com/l/meetup-join/abc" }, attendees: [] } }));
    const r = await microsoftCalendar({ http }).createEvent({ title: "Intro", start: "2026-12-08T09:00:00-06:00", end: "2026-12-08T09:30:00-06:00", attendees: ["maria@clinic.example"], video: true }, o());
    expect(r).toEqual({ eventId: "AAMk1", joinUrl: "https://teams.microsoft.com/l/meetup-join/abc" });
    const b = JSON.parse(http.seen[0].body!);
    expect(b).toMatchObject({ isOnlineMeeting: true, start: { dateTime: "2026-12-08T15:00:00.000", timeZone: "UTC" }, attendees: [{ emailAddress: { address: "maria@clinic.example" }, type: "required" }] });
    expect(http.seen[0].headers.Prefer).toBe('outlook.timezone="UTC"');
  });
  it("counts only busy time (not free or cancelled) and follows Graph's own next links only", async () => {
    const http = fake((s) => ({ status: 200, json: s.url.includes("page2") ? { value: [{ start: { dateTime: "2026-12-09T15:00:00" }, end: { dateTime: "2026-12-09T16:00:00" }, showAs: "busy" }] }
      : { value: [{ start: { dateTime: "2026-12-08T15:00:00" }, end: { dateTime: "2026-12-08T16:00:00" }, showAs: "busy" }, { start: { dateTime: "2026-12-08T17:00:00" }, end: { dateTime: "2026-12-08T18:00:00" }, showAs: "free" },
        { start: { dateTime: "2026-12-08T19:00:00" }, end: { dateTime: "2026-12-08T20:00:00" }, showAs: "busy", isCancelled: true }], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/calendarView?page2" } }));
    const busy = await microsoftCalendar({ http }).listBusy({ from: "2026-12-08T00:00:00Z", to: "2026-12-10T00:00:00Z" }, o());
    expect(busy).toEqual([{ start: "2026-12-08T15:00:00.000Z", end: "2026-12-08T16:00:00.000Z" }, { start: "2026-12-09T15:00:00.000Z", end: "2026-12-09T16:00:00.000Z" }]);
    const evil = fake(() => ({ status: 200, json: { value: [], "@odata.nextLink": "https://evil.example/steal" } }));
    await microsoftCalendar({ http: evil }).listBusy({ from: "2026-12-08T00:00:00Z", to: "2026-12-10T00:00:00Z" }, o());
    expect(evil.seen).toHaveLength(1);
  });
  it("reads the contact's answer and cancellations", () => {
    const s = msState({ id: "AAMk1", subject: "Intro", isCancelled: true, start: { dateTime: "2026-12-08T15:00:00.0000000" }, end: { dateTime: "2026-12-08T15:30:00.0000000" },
      attendees: [{ emailAddress: { address: "Maria@Clinic.example" }, status: { response: "tentativelyAccepted" } }] });
    expect(s).toMatchObject({ status: "cancelled", start: "2026-12-08T15:00:00.000Z", attendees: [{ email: "maria@clinic.example", response: "tentative" }] });
  });
  it("subscribes to the person's events with our secret as clientState", async () => {
    const http = fake(() => ({ status: 201, json: { id: "sub-1", expirationDateTime: "2026-12-07T00:00:00Z" } }));
    const w = await microsoftCalendar({ http }).watch({ url: "https://app.test/n", secret: "s3cret", ttlMin: 4200 }, o());
    expect(w.channelId).toBe("sub-1");
    expect(JSON.parse(http.seen[0].body!)).toMatchObject({ resource: "me/events", clientState: "s3cret", changeType: "updated,deleted" });
  });
});
