import { timingSafeEqual } from "node:crypto";
import { runScheduled } from "@/modules/integrations/live";
import { myMailbox, renewPlatformSignIns } from "@/modules/integrations";
import { checkDeadlines } from "@/modules/privacy";
import { deliverAlerts } from "@/modules/admin/notify";
import { retryDueSubscriptions } from "@/modules/billing/stripe";
import { refreshSignalSearches, syncDueMeetings } from "@/modules/sales";
import { dispatchEvents } from "@/shared/events/consume";
import "@/modules/sales"; // registers the sales timeline consumer
import "@/modules/billing/receipts"; // registers the receipt email consumer
import "@/modules/marketing"; // registers the ad-copy approval consumer
import * as AI from "@/modules/ai"; // registers the call-summary consumer
import { runAutopilot } from "@/modules/ai/autopilot";
import { purgeAdImages, purgeMedia, runBriefJobs, runMediaJobs, runResearchJobs } from "@/modules/research";
import "@/modules/ads"; // registers the ad-approval consumer
import "@/modules/learning"; // registers the learning loop consumer (sales signals, ad results, calibration, grounding)
import { purgeExpiredMemory, runAgentJobs, startDuePlanning } from "@/modules/agents";

/**
 * Scheduled background work: live provider key checks and credit sync, due job retries, cache retention, saved signal
 * searches that are due (new matches notify the salesperson who saved them), calendar sync, replies to emails sent from
 * people's own mailboxes, alerts for
 * deletion requests close to their 30-day deadline, then sending new alerts and incidents to Slack/email, and handing new
 * events to the modules that consume them (sequence activity and calls onto lead timelines), writing call summaries, Autopilot's
 * approval queue (it prepares work for a person; it never sends), and moving
 * research runs along (start, check progress, store results, stop cancelled runs). Polling for email-sequence activity
 * whose webhooks aren't delivering runs inside runScheduled.
 * Partner sign-ins made on the console ("Sign in with <partner>") are renewed weekly so refresh tokens never lapse.
 * Called every few minutes by the Worker's Cron Trigger (worker.ts) with `Authorization: Bearer $JOBS_SECRET`.
 */
export async function POST(req: Request) {
  const want = process.env.JOBS_SECRET ?? "";
  const got = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  const a = Buffer.from(got), b = Buffer.from(want);
  if (want.length < 32 || a.length !== b.length || !timingSafeEqual(a, b)) return new Response("Not allowed", { status: 401 });
  try {
    const jobs = await runScheduled();
    // Two-way calendar sync: anyone whose calendar sent a notice, or is due a check, and channel renewals.
    const meetings = await syncDueMeetings().catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "meeting sync failed", error: e.message.slice(0, 200) })); return { people: 0, changed: 0, failed: 1 }; });
    // Replies to emails people sent from their own mailboxes (every 15 minutes per mailbox; ids older than 180 days are deleted).
    const mail = await myMailbox.syncReplies().catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "mailbox reply sync failed", error: e.message.slice(0, 200) })); return { people: 0, replies: 0, optOuts: 0, failed: 1 }; });
    const searches = await refreshSignalSearches();
    // Partner sign-ins not renewed for a week (refresh tokens like Resend's lapse after 60 days unused).
    const signIns = await renewPlatformSignIns().catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "partner sign-in renewal failed", error: e.message.slice(0, 200) })); return { renewed: 0, failed: 1 }; });
    // Subscriptions a Stripe outage left behind a plan change.
    const subs = await retryDueSubscriptions().catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "subscription retry failed", error: e.message.slice(0, 200) })); return { synced: 0, failed: 1 }; });
    const privacy = await checkDeadlines();
    const delivered = await deliverAlerts();
    const events = await dispatchEvents();
    // Call summaries queued by the events just applied, then their own events (the summary appears on the lead).
    const summaries = await AI.runCallSummaries(10);
    if (summaries.written) await dispatchEvents(50);
    // Autopilot prepares follow-ups, replies, texts, stage changes and reassignments for a person to approve. It never sends.
    const autopilot = await runAutopilot().catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "autopilot failed", error: e.message.slice(0, 200) })); return { businesses: 0, queued: 0 }; });
    // Research runs: engines are only ever called from here, never while a person's request waits.
    const research = await runResearchJobs(20).catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "research jobs failed", error: e.message.slice(0, 200) })); return { done: 0, failed: 1 }; });
    const adImagesPurged = await purgeAdImages().catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "ad image purge failed", error: e.message.slice(0, 200) })); return 0; });
    // Uploaded images, video and sound go to the media service; its records come back on later ticks.
    const media = await runMediaJobs(5).catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "media analysis failed", error: e.message.slice(0, 200) })); return { started: 0, finished: 0, refused: 0, waiting: 0 }; });
    const briefs = await runBriefJobs(5).catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "smart brief jobs failed", error: e.message.slice(0, 200) })); return { turns: 0, briefs: 0, failed: 0 }; });
    const mediaPurged = await purgeMedia().catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "research media purge failed", error: e.message.slice(0, 200) })); return 0; });
    // Run (agents): planning and task steps on our own durable queue, then agent memory past its retention.
    const planned = await startDuePlanning().catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "agent planning failed", error: e.message.slice(0, 200) })); return 0; });
    const agents = await runAgentJobs(20).catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "agent jobs failed", error: e.message.slice(0, 200) })); return { done: 0, failed: 1 }; });
    const memoryPurged = await purgeExpiredMemory().catch((e: Error) => { console.error(JSON.stringify({ level: "error", msg: "agent memory purge failed", error: e.message.slice(0, 200) })); return 0; });
    // Finished runs tell learning (and later the research layer) straight away rather than on the next tick.
    if (research.done) await dispatchEvents(50);
    return Response.json({ agentRunsStarted: planned, agentJobs: agents.done, agentJobsFailed: agents.failed, agentMemoryPurged: memoryPurged, adImagesPurged, mediaPurged, mediaStarted: media.started, mediaFinished: media.finished, mediaRefused: media.refused, briefTurns: briefs.turns, briefsSuggested: briefs.briefs, briefsFailed: briefs.failed, ...jobs, subscriptionsSynced: subs.synced, signInsRenewed: signIns.renewed, signInsFailed: signIns.failed, searchesRefreshed: searches.ran, searchMatches: searches.matches, callSummaries: summaries.written, autopilotQueued: autopilot.queued, researchJobs: research.done, researchJobsFailed: research.failed, meetingsSynced: meetings.people, meetingsChanged: meetings.changed, mailboxesChecked: mail.people, mailboxReplies: mail.replies, privacyAlerts: privacy.alerts, alertsSent: delivered.sent, alertsFailed: delivered.failed, eventsApplied: events.applied, eventsFailed: events.failed });
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "scheduled jobs failed", error: (e as Error).message }));
    return new Response("Try again", { status: 500 });
  }
}
