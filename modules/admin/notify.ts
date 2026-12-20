/**
 * Alerts outside the console (Integration Rulebook: "Monitoring and alerts live").
 * The scheduled job sends each new security alert of medium severity or higher, and each new incident, to the
 * super admin's Slack channel and/or email, once. Messages carry the summary, the business name and a console link,
 * never the alert's detail (who, email, network address), because Slack and inboxes are outside our walls.
 *
 * Set up with Worker secrets:
 *   ALERT_SLACK_WEBHOOK_URL  a Slack incoming webhook (must be on hooks.slack.com)
 *   ALERT_EMAIL_TO           comma-separated addresses (sent as platform email once it is switched on)
 */
import "server-only";
import { withPlatform, SYSTEM_USER_ID } from "@/shared/db/tenant";
import { mailConfigured, sendMail } from "@/shared/mail/mailer";
import { appUrl } from "@/shared/config";
import { tenantNames } from "@/modules/identity/directory";

type Http = (url: string, init: RequestInit) => Promise<Response>;
let http: Http = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
/** Tests swap the HTTP client; null restores the real one. */
export function setAlertHttp(fn: Http | null) { http = fn ?? ((url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) })); }

const SLACK = /^https:\/\/hooks\.slack\.com\/[A-Za-z0-9/_-]+$/;
const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;
const MAX_AGE_HOURS = 24;
const BATCH = 50;

function slackUrl(): string | null {
  const u = (process.env.ALERT_SLACK_WEBHOOK_URL ?? "").trim();
  return SLACK.test(u) ? u : null;
}
function emailTo(): string[] {
  if (!mailConfigured()) return []; // otherwise every run would fail and repeat the Slack message
  return [...new Set((process.env.ALERT_EMAIL_TO ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((s) => EMAIL.test(s)))].slice(0, 10);
}

/** Which channels are set up, for the health page. Never returns the addresses themselves. */
export function alertChannels(): { slack: boolean; email: boolean } {
  return { slack: slackUrl() !== null, email: emailTo().length > 0 };
}

type Item = { table: "security_alerts" | "incidents"; id: string; severity: string; title: string; business: string | null; link: string; kind: "alert" | "incident" };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const slackEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function slackText(i: Item) {
  const icon = i.severity === "critical" ? ":rotating_light:" : i.severity === "high" || i.severity === "major" ? ":warning:" : ":information_source:";
  return `${icon} *${cap(i.severity)} ${i.kind}:* ${slackEscape(i.title)}${i.business ? `\nBusiness: ${slackEscape(i.business)}` : ""}\n<${i.link}|Open in the console>`;
}

async function pending(): Promise<Item[]> {
  return withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
    const a = (await q.query<{ id: string; severity: string; summary: string; tenant_id: string | null }>(
      `select id, severity, summary, tenant_id from admin.security_alerts
       where notified_at is null and severity in ('medium','high','critical') and created_at > now() - make_interval(hours => $1)
       order by created_at limit $2`, [MAX_AGE_HOURS, BATCH])).rows;
    const inc = (await q.query<{ id: string; severity: string; title: string }>(
      `select id, severity, title from admin.incidents
       where notified_at is null and started_at > now() - make_interval(hours => $1) order by started_at limit $2`, [MAX_AGE_HOURS, BATCH])).rows;
    const names = await tenantNames(q, a.map((x) => x.tenant_id).filter((x): x is string => !!x));
    const base = appUrl();
    return [
      ...inc.map((r): Item => ({ table: "incidents", kind: "incident", id: r.id, severity: r.severity, title: r.title.slice(0, 200), business: null, link: `${base}/console/health/${r.id}` })),
      ...a.map((r): Item => ({ table: "security_alerts", kind: "alert", id: r.id, severity: r.severity, title: r.summary.slice(0, 300),
        business: r.tenant_id ? (names.get(r.tenant_id) ?? null) : null, link: `${base}/console/security/${r.id}` })),
    ];
  });
}

async function send(i: Item, hook: string | null, to: string[]): Promise<boolean> {
  try {
    if (hook) {
      const res = await http(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: slackText(i) }) });
      if (!res.ok) throw new Error(`Slack answered ${res.status}`);
    }
    for (const addr of to) await sendMail({ to: addr, template: "security_alert", key: `alert:${i.id}:${addr}`.slice(0, 200).replace(/[^A-Za-z0-9:_.-]/g, "_"),
      data: { severity: i.severity, kind: i.kind, title: i.title, business: i.business, url: i.link } });
    return true;
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "alert delivery failed", kind: i.kind, id: i.id, error: (e as Error).message }));
    return false;
  }
}

/** Sends what's waiting. Anything that fails stays waiting and is tried again on the next run (until it's a day old). */
export async function deliverAlerts(): Promise<{ sent: number; failed: number }> {
  const hook = slackUrl(), to = emailTo();
  if (!hook && !to.length) return { sent: 0, failed: 0 };
  const items = await pending();
  const done: Item[] = [];
  let failed = 0;
  for (const i of items) {
    if (await send(i, hook, to)) done.push(i);
    else failed++;
  }
  if (done.length) {
    await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
      const ids = (t: Item["table"]) => done.filter((d) => d.table === t).map((d) => d.id);
      await q.query("update admin.security_alerts set notified_at = now() where id = any($1::uuid[])", [ids("security_alerts")]);
      await q.query("update admin.incidents set notified_at = now() where id = any($1::uuid[])", [ids("incidents")]);
    });
  }
  return { sent: done.length, failed };
}
