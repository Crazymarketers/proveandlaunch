/**
 * The calendar contract: free/busy, booking, moving and cancelling events on a person's own calendar, and watching it
 * for changes. Google and Microsoft adapters implement it; the demo calendar does too.
 */

import type { CallOpts } from "./common";

/** An event to create or move. */
export type CalendarEventInput = {
  title: string; start: string; end: string; attendees: string[]; description?: string;
  /** IANA zone the meeting is shown in ("America/Chicago"). Times stay ISO 8601 with an offset. */
  timeZone?: string;
  /** Add the calendar's own video link (Meet or Teams) and invite the attendees by email. */
  video?: boolean;
};
/** An attendee's answer. */
export type AttendeeResponse = "needs_action" | "accepted" | "declined" | "tentative";
/** One event as the calendar holds it now, in our own terms. */
export type CalendarEventState = {
  eventId: string; status: "confirmed" | "cancelled"; start: string; end: string; title: string;
  joinUrl: string | null; attendees: { email: string; response: AttendeeResponse }[];
};
/** A busy period. */
export type Busy = { start: string; end: string };
/** A change subscription on a calendar. */
export type Watch = { channelId: string; resourceId: string | null; expiresAt: string };

/**
 * A calendar a person or business connects: free slots, and meetings we book, move, cancel and read back. Times are ISO 8601.
 * listAvailability is the business-routed demo shape; the per-person booking flow reads busy times and works out free slots
 * itself (slots.ts), so every provider offers the same choice of times.
 */
export interface CalendarProvider {
  listAvailability(p: { from: string; to: string; durationMin: number }, o: CallOpts): Promise<{ start: string; end: string }[]>;
  createEvent(e: CalendarEventInput, o: CallOpts): Promise<{ eventId: string; joinUrl?: string | null }>;
  updateEvent(eventId: string, e: Partial<CalendarEventInput>, o: CallOpts): Promise<void>;
  /** Busy times on the person's main calendar. */
  listBusy(p: { from: string; to: string }, o: CallOpts): Promise<Busy[]>;
  /** Cancels the event and tells the attendees. Already gone counts as done. */
  cancelEvent(eventId: string, o: CallOpts): Promise<void>;
  /** The event now, or null when it no longer exists. */
  getEvent(eventId: string, o: CallOpts): Promise<CalendarEventState | null>;
  /** Asks the calendar to tell `url` when events change. `secret` comes back with every notification. */
  watch(p: { url: string; secret: string; ttlMin: number }, o: CallOpts): Promise<Watch>;
  stopWatch(p: { channelId: string; resourceId: string | null }, o: CallOpts): Promise<void>;
}
