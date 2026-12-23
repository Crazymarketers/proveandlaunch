/**
 * Saleshandy behind the outreach contract (Open API reference at developer.saleshandy.com, read 2026-12-04).
 * Base https://open-api.saleshandy.com/v1, key in the `x-api-key` header. Each business connects its own key in
 * Company settings; the super admin can instead lend the platform's account (key in the vault), limited to the
 * business's Saleshandy "client" so one business never sees another's sequences.
 *
 *  - listSequences     → GET   /sequences                             (titles and steps)
 *  - sequenceReadiness → GET   /sequences/{id}/settings                (code 1 unsubscribe link, code 2 unsubscribe text)
 *                        POST  /email-accounts {sequenceIds}           (mailboxes, daily-sending-limit, available-quota)
 *  - upsertProspect    → GET   /prospects?search=<email>, else POST /prospects/import-with-field-name, then
 *                        GET   /prospects/import-status/{requestId} and the search again (imports are asynchronous)
 *  - addToSequence     → POST  /sequences/{id}/contacts {stepId: first step, contactIds}
 *  - pause / resume / remove → PATCH /prospects/status {prospectAndSequenceIds, status: paused | active | finished}
 *  - getActivity       → GET   /prospects/{id}/minimal/sequences       (status history; polling fallback)
 *  - blockAddress      → GET   /dnc, POST /dnc {items, dncListId}
 *  - registerWebhook   → POST  /webhook/create; webhookHealthy → GET /webhook/{id}
 *
 * Saleshandy doesn't sign webhooks. It sends back custom headers we choose, so each connected account gets a secret
 * address and a secret token header (WEBHOOK_TOKEN_HEADER), compared in constant time. Everything it returns is
 * untrusted: validated, trimmed and mapped into our own terms here.
 */
import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { hashSubject, isEmail, normalizeEmail } from "@/platform/privacy";
import { ProviderError } from "../errors";
import type { CallOpts, OutreachActivity, OutreachActivityKind, OutreachProvider, Sequence, SequenceReadiness } from "../ports";
import type { NormalizedWebhook, WebhookKind, WebhookSpec } from "../catalog";
import type { Http } from "./apollo";

/** Adapter key for Saleshandy email sequences. */
export const SALESHANDY_KEY = "saleshandy";
/** The email sequence provider's API base URL. */
export const SALESHANDY_BASE = "https://open-api.saleshandy.com/v1";
/** Header carrying our secret webhook token. */
export const WEBHOOK_TOKEN_HEADER = "x-proveandlaunch-token";
/** The events we register for. prospect-finished closes the sequence on the lead; the rest are the brief's list. */
export const SALESHANDY_EVENTS = ["email-sent", "email-opened", "email-link-clicked", "reply-received", "email-bounced", "prospect-unsubscribed", "prospect-outcome-updated",
  "prospect-finished"] as const;

/** Our key for a person on a Saleshandy account. Webhooks carry only the address, so links use its fingerprint, never the address itself. */
export const prospectKey = (email: string) => `eh:${hashSubject("email", email)}`;

const IMPORT_WAITS = [400, 900, 1600];
const clip = (s: string, n: number) => s.replace(/<[^>]*>/g, "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, n);
const str = (max: number) => z.coerce.string().transform((s) => clip(s, max));
const id = z.coerce.string().transform((s) => clip(s, 200)).pipe(z.string().min(1));

const SeqList = z.object({ payload: z.array(z.object({
  id, title: str(200).catch(""), active: z.boolean().catch(false),
  steps: z.array(z.object({ id }).passthrough()).max(200).catch([]),
}).passthrough()).max(1000).catch([]) }).passthrough();
const Prospects = z.object({ payload: z.array(z.object({ id, email: str(320).catch("") }).passthrough()).max(100).catch([]) }).passthrough();
const Setting = z.object({ code: z.union([z.number(), z.string()]), value: z.unknown() }).passthrough();
const Settings = z.object({ payload: z.union([z.array(Setting), z.object({ settings: z.array(Setting) }).passthrough().transform((x) => x.settings)]).catch([]) }).passthrough();
const Accounts = z.object({ emails: z.array(z.object({ status: z.coerce.number().catch(0), settings: z.array(Setting).max(100).catch([]) }).passthrough()).max(500).catch([]) }).passthrough();
const History = z.object({ status: str(40), createdAt: str(40) }).passthrough();

/** Thrown for an HTTP answer. Keeps Saleshandy's own message, trimmed, never the key or an address. */
function failure(status: number, body: string, retryAfter: string | null, key: string): ProviderError {
  let msg = `Saleshandy answered ${status}`;
  try { const j = JSON.parse(body) as { message?: unknown }; if (typeof j?.message === "string") msg = `${msg}: ${clip(j.message, 160)}`; } catch { /* not JSON */ }
  msg = msg.split(key).join("[key]").replace(/[^\s@]+@[^\s@]+/g, "[email]");
  if (status === 401 || status === 403) return new ProviderError("auth", msg);
  if (status === 429) { const s = Number(retryAfter); return new ProviderError("rate_limited", msg, Number.isFinite(s) && s > 0 ? s * 1000 : undefined); }
  if (status >= 500) return new ProviderError("server", msg);
  return new ProviderError("bad_request", msg);
}

const STATUS: Record<string, OutreachActivityKind> = { replied: "replied", bounced: "bounced", unsubscribed: "unsubscribed", finished: "finished", paused: "paused" };
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; };
const nonEmpty = (v: unknown) => typeof v === "string" && v.trim().length > 0;

/** The email sequence adapter: list sequences, enrol, pause, resume and remove prospects. */
export function saleshandyAdapter(d: { apiKey: () => Promise<string>; http?: Http; sleep?: (ms: number) => Promise<void> }): OutreachProvider {
  const http: Http = d.http ?? ((url, init) => fetch(url, init));
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  async function call<T>(o: CallOpts, method: string, path: string, body?: unknown): Promise<T> {
    const key = o.token ?? (await d.apiKey());
    let res;
    try {
      res = await http(`${SALESHANDY_BASE}${path}`, { method, signal: o.signal, body: body === undefined ? undefined : JSON.stringify(body),
        headers: { "x-api-key": key, "Content-Type": "application/json", Accept: "application/json" } });
    } catch (e) {
      if (o.signal.aborted) throw new ProviderError("timeout", "Request cancelled after the time limit");
      throw e instanceof ProviderError ? e : new ProviderError("network", "Could not reach Saleshandy");
    }
    const text = await res.text();
    if (res.status < 200 || res.status >= 300) throw failure(res.status, text, res.headers.get("retry-after"), key);
    if (!text) return {} as T;
    try { return JSON.parse(text) as T; } catch { throw new ProviderError("server", "Saleshandy sent an unreadable answer"); }
  }
  const client = (o: CallOpts) => (o.token ? "" : o.account?.clientId ? `&clientIds=${encodeURIComponent(o.account.clientId)}` : "");

  async function sequences(o: CallOpts): Promise<Sequence[]> {
    const r = SeqList.parse(await call(o, "GET", `/sequences?pageSize=1000&sortBy=sequence.title&sort=ASC${client(o)}`));
    return r.payload.map((s) => ({ id: s.id, name: s.title, active: s.active, firstStepId: s.steps[0]?.id ?? null }));
  }
  async function findByEmail(o: CallOpts, email: string): Promise<string | null> {
    const r = Prospects.parse(await call(o, "GET", `/prospects?search=${encodeURIComponent(email)}&pageSize=10`));
    return r.payload.find((p) => normalizeEmail(p.email) === email)?.id ?? null;
  }
  async function setStatus(o: CallOpts, prospectId: string, sequenceId: string, status: "paused" | "active" | "finished") {
    const r = await call<{ payload?: { success?: number; failed?: number } }>(o, "PATCH", "/prospects/status",
      { prospectAndSequenceIds: [{ prospectId, sequenceId }], status });
    if ((r.payload?.failed ?? 0) > 0 && !(r.payload?.success ?? 0)) throw new ProviderError("bad_request", `Saleshandy couldn't set that prospect to ${status}`);
  }

  return {
    listSequences: sequences,

    async sequenceReadiness(sequenceId, o) {
      const settings = Settings.parse(await call(o, "GET", `/sequences/${encodeURIComponent(sequenceId)}/settings`)).payload;
      const unsubscribeLink = settings.some((s) => (String(s.code) === "1" && nonEmpty(s.value) && String(s.value).includes("{{link}}")) || (String(s.code) === "2" && nonEmpty(s.value)));
      const accounts = Accounts.parse(await call(o, "POST", "/email-accounts", { sequenceIds: [sequenceId], pageSize: 100, ...(o.account?.clientId && !o.token ? { clientIds: [o.account.clientId] } : {}) }))
        .emails.filter((a) => a.status === 1);
      const sum = (code: string) => {
        const vals = accounts.map((a) => num(a.settings.find((s) => s.code === code)?.value));
        return vals.length && vals.every((v) => v !== null) ? vals.reduce((x, v) => x! + v!, 0) : null;
      };
      return { mailboxes: accounts.length, dailyLimit: sum("daily-sending-limit"), remainingToday: sum("available-quota"), unsubscribeLink } satisfies SequenceReadiness;
    },

    async upsertProspect(p, o) {
      const email = normalizeEmail(p.email);
      if (!isEmail(email)) throw new ProviderError("bad_request", "That isn't an email address");
      const existing = await findByEmail(o, email);
      if (existing) return { externalId: existing };
      const row: Record<string, string> = { "First Name": clip(p.firstName, 100), "Last Name": clip(p.lastName, 100), Email: email, Company: clip(p.company, 200) };
      if (p.title) row["Job Title"] = clip(p.title, 200);
      const imp = await call<{ payload?: { requestId?: unknown } }>(o, "POST", "/prospects/import-with-field-name", { prospectList: [row], conflictAction: "addMissingFields", verifyProspects: false });
      const requestId = typeof imp.payload?.requestId === "string" ? clip(imp.payload.requestId, 100) : null;
      for (const wait of IMPORT_WAITS) {
        if (o.signal.aborted) break;
        await sleep(wait);
        if (requestId) {
          const st = await call<{ isCompleted?: boolean; payload?: { isCompleted?: boolean } }>(o, "GET", `/prospects/import-status/${encodeURIComponent(requestId)}`);
          if (!(st.isCompleted ?? st.payload?.isCompleted)) continue;
        }
        const found = await findByEmail(o, email);
        if (found) return { externalId: found };
      }
      // Imports are asynchronous: the runtime retries, and a repeat import leaves an existing prospect as it is.
      throw new ProviderError("server", "Saleshandy is still importing the prospect");
    },

    async addToSequence(externalId, sequenceId, o) {
      const seq = (await sequences(o)).find((s) => s.id === sequenceId);
      if (!seq) throw new ProviderError("bad_request", "That sequence no longer exists");
      if (!seq.firstStepId) throw new ProviderError("bad_request", "That sequence has no steps yet");
      await call(o, "POST", `/sequences/${encodeURIComponent(sequenceId)}/contacts`, { stepId: seq.firstStepId, contactIds: [externalId] });
    },
    pauseProspect: (p, s, o) => setStatus(o, p, s, "paused"),
    resumeProspect: (p, s, o) => setStatus(o, p, s, "active"),
    removeProspect: (p, s, o) => setStatus(o, p, s, "finished"),

    async getActivity(externalId, since, o) {
      const r = await call<{ payload?: unknown }>(o, "GET", `/prospects/${encodeURIComponent(externalId)}/minimal/sequences`);
      // The answer nests its list one level down ({ payload: { payload: [...] } }); accept either shape.
      const inner = (r.payload as { payload?: unknown })?.payload ?? r.payload;
      const rows = z.array(History.catch({ status: "", createdAt: "" })).max(500).catch([]).parse(inner);
      const out: OutreachActivity[] = [];
      for (const h of rows) {
        const kind = STATUS[h.status.toLowerCase()];
        const at = new Date(h.createdAt);
        if (kind && !Number.isNaN(+at) && at.toISOString() >= since) out.push({ at: at.toISOString(), kind });
      }
      return out.sort((a, b) => a.at.localeCompare(b.at));
    },

    async blockAddress(email, o) {
      const r = await call<{ payload?: { payload?: { id?: unknown }[] } | { id?: unknown }[] }>(o, "GET", "/dnc?pageSize=1&sortBy=updatedAt&sort=DESC");
      const lists = Array.isArray(r.payload) ? r.payload : r.payload?.payload ?? [];
      const listId = typeof lists[0]?.id === "string" ? lists[0].id : null;
      if (!listId) return;
      await call(o, "POST", "/dnc", { items: [normalizeEmail(email)], dncListId: listId });
    },

    async registerWebhook(url, headers, o) {
      const r = await call<{ payload?: { id?: unknown } }>(o, "POST", "/webhook/create", { name: "ProveAndLaunch activity", webhookUrl: url, webhookEvent: [...SALESHANDY_EVENTS], headers });
      const hookId = typeof r.payload?.id === "string" ? clip(r.payload.id, 200) : "";
      if (!hookId) throw new ProviderError("server", "Saleshandy didn't return the webhook's id");
      return { id: hookId };
    },

    async webhookHealthy(hookId, o) {
      const r = await call<{ payload?: { status?: unknown; failed?: unknown } }>(o, "GET", `/webhook/${encodeURIComponent(hookId)}`);
      return r.payload?.status === "active" && r.payload?.failed !== true;
    },
  };
}

// ---------- Webhooks ----------

const KIND: Record<string, [WebhookKind, string]> = {
  "email-sent": ["email.sent", "emailSentAt"],
  "email-opened": ["email.opened", "emailOpenedAt"],
  "email-link-clicked": ["email.clicked", "linkClickedAt"],
  "reply-received": ["email.replied", "replyReceiveAt"],
  "email-bounced": ["email.bounced", "emailBouncedAt"],
  "prospect-unsubscribed": ["prospect.unsubscribed", "prospectUnsubscribedAt"],
  "prospect-outcome-updated": ["sequence.outcome_changed", "outcomeChangedAt"],
  "prospect-finished": ["sequence.finished", "prospectFinishedAt"],
};
const Hook = z.object({
  event: z.string().max(60),
  prospect: z.object({ email: z.string().max(320) }).passthrough(),
  sequence: z.object({ id: z.coerce.string().max(100).optional(), stepNumber: z.coerce.number().int().min(0).max(1000).optional().catch(undefined) }).passthrough().optional(),
  conversationId: z.coerce.string().max(200).optional(),
  newOutcome: z.coerce.string().max(60).optional(),
  openCount: z.coerce.string().max(12).optional(), clickCount: z.coerce.string().max(12).optional(),
}).passthrough();

/** How sequence webhooks are verified and read. */
export const saleshandyWebhook: WebhookSpec = {
  /** Our secret token header, compared in constant time. The address it arrives on is secret too. */
  verify(_raw, headers, secret) {
    const got = headers.get(WEBHOOK_TOKEN_HEADER);
    if (!got || !secret || secret.length < 16) return false;
    const a = createHash("sha256").update(got).digest(), b = createHash("sha256").update(secret).digest();
    return timingSafeEqual(a, b) && got.length === secret.length;
  },
  /** One event per delivery. Message text, bounce reasons, link addresses and the sender are never kept. */
  parse(raw): NormalizedWebhook[] {
    const json: unknown = JSON.parse(raw);
    const event = (json as { event?: unknown })?.event;
    if (typeof event !== "string" || !KIND[event]) return [];
    const h = Hook.safeParse(json);
    if (!h.success) return [];
    const email = normalizeEmail(h.data.prospect.email);
    if (!isEmail(email)) return [];
    const [kind, atField] = KIND[event];
    const stamp = (json as Record<string, unknown>)[atField];
    const at = typeof stamp === "string" && !Number.isNaN(+new Date(stamp)) ? new Date(stamp).toISOString() : new Date().toISOString();
    // Saleshandy sends no event id: the same delivery always hashes to the same id, so a retry is a duplicate.
    const eventId = "sh-" + createHash("sha256").update([event, email, h.data.sequence?.id ?? "", h.data.sequence?.stepNumber ?? "", String(stamp ?? ""), h.data.openCount ?? "",
      h.data.clickCount ?? "", h.data.conversationId ?? "", h.data.newOutcome ?? ""].join("|")).digest("hex").slice(0, 40);
    return [{
      eventId, kind, externalId: prospectKey(email), at,
      detail: { email, channel: "email", threadId: h.data.conversationId ? clip(h.data.conversationId, 200) : undefined,
        outcome: kind === "sequence.outcome_changed" && h.data.newOutcome ? clip(h.data.newOutcome, 40) : undefined,
        step: kind === "email.sent" ? h.data.sequence?.stepNumber : undefined },
    }];
  },
};
