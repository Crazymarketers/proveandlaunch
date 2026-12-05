import { randomUUID } from "node:crypto";
import type { CalendarEventInput, CalendarEventState, CalendarProvider } from "../ports";

/** A demo calendar: free on the hour, 9am–5pm UTC on weekdays, minus anything booked here. Nothing leaves the server. */
const events = new Map<string, CalendarEventInput & { cancelled?: boolean }>();
const live = () => [...events.values()].filter((x) => !x.cancelled);

/** For tests: change or drop a demo event as if someone did it in their calendar app. */
export function demoCalendarEdit(eventId: string, change: Partial<CalendarEventInput> | "cancel" | "delete"): void {
  const cur = events.get(eventId);
  if (!cur) return;
  if (change === "delete") events.delete(eventId);
  else if (change === "cancel") events.set(eventId, { ...cur, cancelled: true });
  else events.set(eventId, { ...cur, ...change });
}

/** The demo calendar adapter. */
export const mockCalendar: CalendarProvider = {
  async listAvailability({ from, to, durationMin }) {
    const out: { start: string; end: string }[] = [];
    const end = Math.min(+new Date(to), +new Date(from) + 14 * 86400_000);
    for (let t = Math.ceil(+new Date(from) / 3600_000) * 3600_000; t + durationMin * 60_000 <= end && out.length < 50; t += 3600_000) {
      const d = new Date(t);
      if (d.getUTCDay() === 0 || d.getUTCDay() === 6 || d.getUTCHours() < 9 || d.getUTCHours() >= 17) continue;
      const s = d.toISOString(), e = new Date(t + durationMin * 60_000).toISOString();
      if (live().some((x) => x.start < e && x.end > s)) continue;
      out.push({ start: s, end: e });
    }
    return out;
  },
  async listBusy({ from, to }) {
    return live().filter((x) => x.start < to && x.end > from).map((x) => ({ start: x.start, end: x.end }));
  },
  async createEvent(e) {
    const eventId = "me-" + randomUUID();
    events.set(eventId, e);
    return { eventId, joinUrl: e.video ? `https://meet.demo.invalid/${eventId.slice(3, 15)}` : null };
  },
  async updateEvent(eventId, e) {
    const cur = events.get(eventId);
    if (!cur) throw new Error("Unknown event");
    events.set(eventId, { ...cur, ...e });
  },
  async cancelEvent(eventId) {
    const cur = events.get(eventId);
    if (cur) events.set(eventId, { ...cur, cancelled: true });
  },
  async getEvent(eventId): Promise<CalendarEventState | null> {
    const e = events.get(eventId);
    if (!e) return null;
    return { eventId, status: e.cancelled ? "cancelled" : "confirmed", start: e.start, end: e.end, title: e.title,
      joinUrl: e.video ? `https://meet.demo.invalid/${eventId.slice(3, 15)}` : null, attendees: e.attendees.map((email) => ({ email, response: "needs_action" })) };
  },
  async watch({ ttlMin }) {
    return { channelId: "mw-" + randomUUID(), resourceId: null, expiresAt: new Date(Date.now() + ttlMin * 60_000).toISOString() };
  },
  async stopWatch() {},
};
