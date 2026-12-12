import "server-only";
import { cleanText, neutralize } from "@/shared/security/prompt-guard";
import type { Queryable } from "@/shared/db/client";
import { SYSTEM_USER_ID, withPlatform, withSystem } from "@/shared/db/tenant";
import { runLlm } from "../adapters/llm";
import { Busy, RUN_ID, mediaCall, mediaConf, type MediaConf } from "../media/client";
import { evidenceForEngine } from "../media/analysis";
import { mediaEvidenceDraft } from "../media/evidence-source";
import { deleteAsset, readMediaParts } from "../media/store";
import { checkSuggestions } from "./fields";

/**
 * The smart brief's background work, on the media service (see /api/jobs/run):
 * - spoken answers: the recording goes to the `transcribe` scenario (scan, then our own speech-to-text); the words are
 *   kept as the answer and the recording is deleted, whatever the outcome;
 * - suggestions: the brief goes to the `brief` scenario (website read safely, one call to the research AI model);
 *   the answer is checked field by field (fields.ts) before it is kept.
 * Claimed with skip-locked rows, retried with back-off; the service's own words are never shown.
 */

const POLL_SECONDS = 10;
const MAX_ATTEMPTS = 5;
const TURN_REFUSALS: Record<string, string> = {
  virus: "This recording was flagged by our virus scan and has not been used.",
  length: "Keep each recording under 2 minutes.",
  unavailable: "Speech-to-text isn’t switched on yet. Type your answer instead.",
};
const TURN_FAILED = "We couldn’t write out this recording. Type your answer instead.";
const safe = (s: unknown, max: number) => (typeof s === "string" ? neutralize(cleanText(s, max)).text.trim() : "");
/** Puts a row's next check off. `table` and `set` are fixed SQL from this file; any value `set` uses comes in `extra` as $3, $4... */
const later = (q: Queryable, table: "briefs" | "brief_turns", id: string, seconds: number, set = "", extra: unknown[] = []) =>
  q.query(`update research.${table} set next_check_at = now() + make_interval(secs => $2)${set} where id = $1`, [id, seconds, ...extra]);

type View = { status?: string; result?: Record<string, unknown>; usage?: { total_tokens?: number } };

// ---------- spoken answers ----------

type DueTurn = { id: string; tenant_id: string; asset_id: string | null; engine_run_id: string | null; attempts: number; mime: string | null; bytes: string | null };

async function dropRecording(t: DueTurn) {
  if (!t.asset_id) return;
  await withSystem(t.tenant_id, async (q) => {
    try { await deleteAsset(q, { tenantId: t.tenant_id, assetId: t.asset_id!, userId: SYSTEM_USER_ID, mayDeleteAny: true }); } catch { /* already gone */ }
    await q.query("update research.brief_turns set asset_id = null where id = $1", [t.id]);
  });
}

async function refuseTurn(t: DueTurn, message: string) {
  await withSystem(t.tenant_id, (q) => q.query("update research.brief_turns set status = 'refused', refusal = $2, engine_run_id = null where id = $1", [t.id, message]));
  await dropRecording(t);
}

async function turnStep(c: MediaConf, t: DueTurn): Promise<"started" | "done" | "waiting"> {
  if (!t.asset_id || !t.mime || !t.bytes) { await refuseTurn(t, TURN_FAILED); return "done"; }
  if (!t.engine_run_id) {
    const created = await mediaCall<{ run_id?: unknown }>(c, "POST", "/runs", null, { tenant_id: t.tenant_id, scenario: "transcribe", start: false,
      inputs: { kind: "audio", mime: t.mime, bytes: Number(t.bytes) }, limits: { max_tokens: 1000, max_seconds: 300 } });
    const runId = created.run_id;
    if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new Error("The media service didn't return a run id");
    await withSystem(t.tenant_id, async (q) => {
      let n = 0;
      for await (const part of readMediaParts(q, t.tenant_id, t.asset_id!)) await mediaCall(c, "PUT", `/runs/${runId}/media/parts/${n++}`, t.tenant_id, undefined, part);
    });
    await mediaCall(c, "POST", `/runs/${runId}/start`, t.tenant_id, {});
    await withSystem(t.tenant_id, (q) => later(q, "brief_turns", t.id, POLL_SECONDS, `, engine_run_id = $3`, [runId]));
    return "started";
  }
  const v = await mediaCall<View>(c, "GET", `/runs/${t.engine_run_id}`, t.tenant_id);
  if (v.status === "created" || v.status === "running") { await withSystem(t.tenant_id, (q) => later(q, "brief_turns", t.id, POLL_SECONDS)); return "waiting"; }
  if (v.status !== "succeeded") throw new Error(`transcribe run ${v.status}`);
  const r = v.result ?? {};
  if (r.status !== "ready") { await refuseTurn(t, TURN_REFUSALS[String(r.reason)] ?? TURN_FAILED); return "done"; }
  const text = safe(r.text, 2000);
  if (!text) { await refuseTurn(t, "We didn’t hear any words in that recording. Try again, or type your answer."); return "done"; }
  await withSystem(t.tenant_id, (q) => q.query("update research.brief_turns set answer = $2, status = 'ready', engine_run_id = null where id = $1", [t.id, text]));
  await dropRecording(t);
  return "done";
}

// ---------- suggestions ----------

type DueBrief = { id: string; tenant_id: string; engine_run_id: string | null; attempts: number; description: string; url: string | null; audience: string | null; media: string[] };

/** What we send, and the names of the sources in the order the service numbers them (S1, S2...). */
async function briefInputs(b: DueBrief) {
  return withSystem(b.tenant_id, async (q) => {
    const turns = (await q.query<{ question: string; answer: string }>("select question, answer from research.brief_turns where brief_id = $1 and status = 'ready' order by n", [b.id])).rows;
    const notes: { label: string; text: string }[] = [];
    for (const id of b.media) {
      const e = await evidenceForEngine(q, b.tenant_id, id);
      if (!e) continue;
      const d = mediaEvidenceDraft(e, notes.length + 1);
      notes.push({ label: d.title.replace(/: what it shows and says$/, "").slice(0, 80), text: d.snippet });
    }
    return {
      inputs: { description: b.description, url: b.url, audience: b.audience, media: notes, turns: turns.map((t) => ({ question: t.question.slice(0, 300), answer: t.answer.slice(0, 2000) })) },
      labels: (siteRead: boolean) => ["What you told us", ...(b.audience ? ["Your audience"] : []), ...(siteRead ? ["Your website"] : []), ...notes.map((n) => n.label)],
    };
  });
}

async function briefStep(c: MediaConf, b: DueBrief): Promise<"started" | "done" | "waiting"> {
  if (!b.engine_run_id) {
    const { inputs } = await briefInputs(b);
    const created = await mediaCall<{ run_id?: unknown }>(c, "POST", "/runs", null, { tenant_id: b.tenant_id, scenario: "brief", start: true, inputs,
      limits: { max_tokens: 20_000, max_seconds: 300 }, ...(await runLlm(c.o)) });
    const runId = created.run_id;
    if (typeof runId !== "string" || !RUN_ID.test(runId)) throw new Error("The media service didn't return a run id");
    await withSystem(b.tenant_id, (q) => later(q, "briefs", b.id, POLL_SECONDS, `, engine_run_id = $3`, [runId]));
    return "started";
  }
  const v = await mediaCall<View>(c, "GET", `/runs/${b.engine_run_id}`, b.tenant_id);
  if (v.status === "created" || v.status === "running") { await withSystem(b.tenant_id, (q) => later(q, "briefs", b.id, POLL_SECONDS)); return "waiting"; }
  if (v.status !== "succeeded" || v.result?.status !== "ready") throw new Error(`brief run ${v.status}`);
  const r = v.result;
  const site = (r.site ?? {}) as { read?: unknown; title?: unknown };
  const siteRead = site.read === true && !!b.url;
  const { labels } = await briefInputs(b);
  const sources = labels(siteRead).map((label, i) => ({ id: `S${i + 1}`, label }));
  const suggestions = checkSuggestions(r.suggestions, new Set(sources.map((s) => s.id)));
  const next = (Array.isArray(r.next_questions) ? r.next_questions : []).map((x) => safe(x, 200)).filter(Boolean).slice(0, 3);
  const siteView = { read: siteRead, title: siteRead ? safe(site.title, 200) : "", message: b.url && !siteRead ? "We couldn’t read your website, so nothing was taken from it." : "" };
  const tokens = Math.max(0, Math.min(2_000_000_000, Math.round(Number(v.usage?.total_tokens) || 0)));
  await withSystem(b.tenant_id, (q) => q.query(`update research.briefs set status = 'ready', engine_run_id = null, attempts = 0, summary = $2, suggestions = $3, sources = $4,
    next_questions = $5, site = $6, tokens = tokens + $7, suggested_at = now(), updated_at = now() where id = $1`,
  [b.id, safe(r.summary, 600), JSON.stringify(suggestions), JSON.stringify(sources), JSON.stringify(next), JSON.stringify(siteView), tokens]));
  return "done";
}

// ---------- the tick ----------

async function backoff(table: "briefs" | "brief_turns", tenantId: string, id: string, attempts: number): Promise<boolean> {
  const n = attempts + 1;
  return withSystem(tenantId, async (q) => {
    if (n >= MAX_ATTEMPTS) return true;
    await later(q, table, id, Math.min(3600, 30 * 2 ** n), `, engine_run_id = null, attempts = ${n}`);
    return false;
  });
}

/** Scheduled: moves spoken answers and suggestion requests along. Nothing happens while the media service isn't configured. */
export async function runBriefJobs(limit = 5): Promise<{ turns: number; briefs: number; failed: number }> {
  const out = { turns: 0, briefs: 0, failed: 0 };
  const c = mediaConf();
  if (!c) return out;
  const platform = { userId: SYSTEM_USER_ID };
  const turns = await withPlatform(platform, async (q) => (await q.query<DueTurn>(
    `update research.brief_turns t set next_check_at = now() + interval '10 minutes' from (
       select bt.id, a.mime, a.bytes from research.brief_turns bt left join research.media_assets a on a.id = bt.asset_id and a.tenant_id = bt.tenant_id
       where bt.status = 'pending' and bt.next_check_at <= now() order by bt.next_check_at limit $1 for update of bt skip locked) d
     where t.id = d.id returning t.id, t.tenant_id, t.asset_id, t.engine_run_id, t.attempts, d.mime, d.bytes`, [limit])).rows);
  for (const t of turns) {
    try { if ((await turnStep(c, t)) === "done") out.turns++; } catch (e) {
      if (e instanceof Busy) { await withSystem(t.tenant_id, (q) => later(q, "brief_turns", t.id, 60)); continue; }
      if (await backoff("brief_turns", t.tenant_id, t.id, t.attempts)) { await refuseTurn(t, TURN_FAILED); out.failed++; }
    }
  }
  const briefs = await withPlatform(platform, async (q) => (await q.query<DueBrief>(
    `update research.briefs b set next_check_at = now() + interval '10 minutes'
     where b.id in (select id from research.briefs where status = 'suggesting' and next_check_at <= now() order by next_check_at limit $1 for update skip locked)
     returning b.id, b.tenant_id, b.engine_run_id, b.attempts, b.description, b.url, b.audience, b.media`, [limit])).rows);
  for (const b of briefs) {
    try { if ((await briefStep(c, b)) === "done") out.briefs++; } catch (e) {
      if (e instanceof Busy) { await withSystem(b.tenant_id, (q) => later(q, "briefs", b.id, 60)); continue; }
      if (await backoff("briefs", b.tenant_id, b.id, b.attempts)) {
        await withSystem(b.tenant_id, (q) => q.query("update research.briefs set status = 'failed', engine_run_id = null where id = $1", [b.id]));
        out.failed++;
      }
      console.error(JSON.stringify({ level: "error", msg: "smart brief step failed", brief: b.id, error: (e as Error).message.slice(0, 200) }));
    }
  }
  return out;
}
