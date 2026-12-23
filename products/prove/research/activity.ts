/**
 * "What's happening": everything going on behind an experiment, in the business's own words, for the screen that
 * builds and runs it. Read-only, research.workspace, inside the business's own transaction (RLS).
 *
 * Shows each file and whether it has been looked at, each step from saving to results with its state, and the
 * background job's turn (when it next runs, which try it is on). Never shows engine, provider or model names, or a
 * job's raw error text (that can name a provider): only that a try didn't work and when the next one is.
 */
import "server-only";
import { can, type Actor } from "@/platform/identity";
import { mediaConf } from "./media/client";
import { ok, refuse, tx, type Result } from "./tx";
import * as R from "./repo";
import * as L from "./layer-repo";
import { isActive, mediaIdsOf, STATUS_LABELS, type Status } from "./types";

/** Where one step of the live research activity stands. */
export type StepState = "done" | "now" | "waiting" | "failed" | "skipped";
/** One step from saving the experiment to results, with its state. */
export type ActivityStep = { key: "files" | "saved" | "evidence" | "personas" | "approval" | "run" | "results"; label: string; state: StepState; detail: string | null };
/** One uploaded file and how far its check has got. */
export type ActivityFile = { kind: "image" | "video" | "audio"; state: "uploading" | "waiting" | "checking" | "ready" | "refused" | "not_checked" | "missing"; detail: string | null };
/** One line of the live preparation log, in the business's own words (never a provider, engine or source name). */
export type ActivityLine = { at: string; step: L.PrepareStep; text: string; done: number | null; total: number | null };
/** Everything the "What's happening" panel shows for one experiment, in the business's own words. */
export type Activity = {
  /** final: nothing is happening in the background, so there's no need to look again. */
  status: Status; label: string; percent: number; updatedAt: string; final: boolean;
  steps: ActivityStep[]; files: ActivityFile[];
  /** What the person should do now, in one sentence. Always set: when there's nothing to do, it says so and why. */
  next: string;
  /** Offer "Start again with this brief" (a new experiment filled in from this one): it can't go ahead as it is. */
  restart: boolean;
  /** What building the focus group has done so far, oldest first: the screen shows it as a live feed. */
  log: ActivityLine[];
  /** Still building, but no new line for two minutes: the screen says so honestly instead of looking busy. */
  quiet: boolean;
  /** The background worker's turn for this experiment, when one is waiting or working. */
  job: { state: "waiting" | "working" | "retrying" | "gave_up"; attempt: number; maxAttempts: number; nextAt: string | null } | null;
};

/** No new log line for this long while preparing counts as quiet. */
export const QUIET_MS = 120_000;

/** How often the scheduled worker runs (wrangler.jsonc triggers): the honest "it starts within" figure. */
export const WORKER_EVERY_MINUTES = 5;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BEFORE_RUN: Status[] = ["draft", "preparing", "awaiting_approval"];

/** The activity of one experiment of the signed-in person's business. */
export function experimentActivity(actor: Actor, experimentId: string): Promise<Result<Activity>> {
  return tx(actor, async (c) => {
    if (!UUID.test(experimentId)) refuse("That experiment wasn’t found.");
    const e = await R.get(c.q, c.tenantId, experimentId);
    if (!e) refuse("That experiment wasn’t found.");
    const x = e!;

    // Files: the experiment's own (video and sound ads, an Idea or Reaction test's pictures, video and sound).
    const ids = mediaIdsOf(x.inputs);
    const analysing = mediaConf() !== null;
    // Video and sound ads need their file looked at; with nothing to look at files they can't be tested at all.
    const adIds = new Set(Array.isArray((x.inputs as { ads?: unknown }).ads)
      ? ((x.inputs as { ads: { mediaAssetId?: unknown }[] }).ads).flatMap((a) => (typeof a?.mediaAssetId === "string" ? [a.mediaAssetId] : [])) : []);
    const rows = ids.length ? (await c.q.query<{ id: string; kind: ActivityFile["kind"]; status: string; refusal: string | null }>(
      "select id, kind, status, refusal from research.media_assets where tenant_id = $1 and id = any($2::uuid[]) and purpose = 'research'", [c.tenantId, ids])).rows : [];
    const files: ActivityFile[] = ids.map((id) => {
      const r = rows.find((y) => y.id === id);
      if (!r) return { kind: "image", state: "missing", detail: "This file has been deleted." };
      if (r.status === "ready") return { kind: r.kind, state: "ready", detail: null };
      if (r.status === "refused") return { kind: r.kind, state: "refused", detail: r.refusal ?? "It couldn’t be used." };
      if (r.status === "uploading") return { kind: r.kind, state: "uploading", detail: "The upload didn’t finish." };
      if (!analysing && adIds.has(id)) return { kind: r.kind, state: "not_checked", detail: "Video and sound ads can’t be tested yet. Use an image ad or a video script instead." };
      if (!analysing) return { kind: r.kind, state: "not_checked", detail: "Files can’t be looked at yet, so this test goes ahead without it." };
      return { kind: r.kind, state: r.status === "checking" ? "checking" : "waiting", detail: null };
    });

    const g = await L.focusGroup(c.q, c.tenantId, x.id);
    const lines = await L.prepareLog(c.q, c.tenantId, x.id);
    const lastPeople = [...lines].reverse().find((l) => l.step === "personas" && l.total);
    const evidence = (await c.q.query<{ n: number }>("select count(*)::int n from research.evidence where tenant_id = $1 and experiment_id = $2", [c.tenantId, x.id])).rows[0].n;
    const job = (await c.q.query<{ status: string; attempts: number; max_attempts: number; run_after: Date; last_error: string | null }>(
      `select status, attempts, max_attempts, run_after, last_error from research.jobs where tenant_id = $1 and experiment_id = $2 and operation <> 'ask'
       order by id desc limit 1`, [c.tenantId, x.id])).rows[0];

    const s = x.status;
    const failed = s === "failed", ran = R.gotToRun(x, g);
    // Failed or stopped before any run: the focus group has to be built again, so nothing after it counts as done.
    const endedEarly = (failed || s === "cancelled") && !ran;
    const beforeRun = BEFORE_RUN.includes(s) || endedEarly;
    const groups = g ? new Set(g.members.map((m) => m.groupName)).size : 0;
    const steps: ActivityStep[] = [];
    if (ids.length) {
      const bad = files.filter((f) => f.state === "refused" || f.state === "missing" || f.state === "uploading").length;
      const busy = files.filter((f) => f.state === "waiting" || f.state === "checking").length;
      steps.push({ key: "files", label: "Look at and listen to your files", ...(bad ? { state: "failed" as const, detail: `${bad} of ${files.length} can’t be used. Replace ${bad === 1 ? "it" : "them"} and copy the experiment.` }
        : !analysing && adIds.size ? { state: "failed" as const, detail: "Video and sound ads can’t be tested yet. Start again with this brief and use an image ad or a video script instead." }
        : !analysing ? { state: "skipped" as const, detail: "Files can’t be looked at yet, so this test goes ahead without them." }
        : busy ? { state: "now" as const, detail: `${files.length - busy} of ${files.length} done. Each file takes a few minutes.` }
        : { state: "done" as const, detail: `${files.length} ${files.length === 1 ? "file" : "files"} ready.` }) });
    }
    steps.push({ key: "saved", label: "Save your brief", state: "done", detail: null });
    const prepDone = s !== "draft" && s !== "preparing" && !(endedEarly && !g);
    steps.push({ key: "evidence", label: "Gather evidence about your audience",
      state: s === "preparing" ? (evidence || lastPeople ? "done" : "now") : prepDone || evidence ? "done" : endedEarly ? "failed" : "waiting",
      detail: evidence ? `${evidence} ${evidence === 1 ? "source" : "sources"} found.` : s === "preparing" ? (lastPeople ? "Done." : "Searching now.") : null });
    steps.push({ key: "personas", label: "Draft the focus group",
      state: g ? "done" : s === "preparing" ? (evidence || lastPeople ? "now" : "waiting") : endedEarly ? "failed" : "waiting",
      detail: g ? `${g.members.length} simulated people in ${groups} ${groups === 1 ? "group" : "groups"}.`
        : s === "preparing" && lastPeople ? `${lastPeople.done} of ${lastPeople.total} written.` : null });
    const approved = !endedEarly && (g?.status === "approved" || !beforeRun);
    steps.push({ key: "approval", label: "Approve the focus group", state: approved ? "done" : g && s === "awaiting_approval" ? "now" : "waiting",
      detail: approved ? null : g && s === "awaiting_approval" ? "Waiting for a marketing lead or the owner to approve it." : null });
    steps.push({ key: "run", label: "Run the simulation",
      state: s === "complete" ? "done" : isActive(s) ? "now" : (failed || s === "cancelled") && ran ? "failed" : "waiting",
      detail: isActive(s) ? `${STATUS_LABELS[s]} · ${x.percent}%` : s === "cancelled" && ran ? "You stopped it. The approved focus group is kept." : null });
    steps.push({ key: "results", label: "Results ready", state: s === "complete" ? "done" : "waiting", detail: null });
    if (failed) { const now = steps.find((t) => t.state === "failed"); if (now) now.detail = x.error ?? "It didn’t work. Nothing was charged for the run."; }

    const canApprove = can(c.actor, "research.approve", { tenantId: c.tenantId });
    const badFiles = files.some((f) => f.state === "refused" || f.state === "missing" || f.state === "uploading");
    const busyFiles = files.some((f) => f.state === "waiting" || f.state === "checking");
    const avBlocked = !analysing && adIds.size > 0 && beforeRun;
    const next = avBlocked ? "Press Start again with this brief, then change the video or sound ad to an image ad or a video script."
      : badFiles && beforeRun ? "Press Start again with this brief and use a different file."
      : s === "draft" ? (busyFiles ? "Nothing to do yet. Your files are being looked at; press Build focus group in a few minutes." : "Press Build focus group.")
      : s === "preparing" ? "Nothing to do. This takes a few minutes; you can leave this page and come back from Experiments."
      : s === "awaiting_approval" && !approved ? (canApprove ? "Look through the people below, then press Approve focus group." : "Ask a marketing lead or the owner to approve the focus group.")
      : s === "awaiting_approval" ? "Check what it costs, then press Run experiment."
      : isActive(s) ? "Nothing to do. Results show here when the run finishes."
      : s === "complete" ? "Open the results."
      : endedEarly ? "Press Build focus group to try again."
      : "Check what it costs, then press Run experiment again. To change the brief, press Start again with this brief.";
    const restart = avBlocked || (badFiles && beforeRun) || s === "cancelled" || (s === "failed" && ran);
    const live = job && (job.status === "queued" || job.status === "running" || job.status === "failed") && !(job.status === "failed" && !failed);
    return ok({
      status: s, label: STATUS_LABELS[s], percent: x.percent, updatedAt: x.updatedAt.toISOString(), final: s !== "preparing" && !isActive(s) && !files.some((f) => f.state === "waiting" || f.state === "checking"),
      steps, files, next, restart,
      quiet: s === "preparing" && lines.length > 0 && Date.now() - lines[lines.length - 1].at.getTime() > QUIET_MS,
      log: lines.map((l) => ({ at: l.at.toISOString(), step: l.step, text: l.text, done: l.done, total: l.total })),
      job: live ? {
        state: job.status === "running" ? "working" : job.status === "failed" ? "gave_up" : job.last_error ? "retrying" : "waiting",
        attempt: Math.max(1, job.attempts), maxAttempts: job.max_attempts, nextAt: job.status === "queued" ? job.run_after.toISOString() : null,
      } : null,
    });
  });
}
