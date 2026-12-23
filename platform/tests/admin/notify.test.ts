import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { deliverAlerts, alertChannels, setAlertHttp } from "@/platform/admin/notify";
import { sentMail } from "@/shared/mail/mailer";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant } from "../../../tests/helpers/fixtures";

const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const HOOK = "https://hooks.slack.com/services/T000/B000/XXXX";
type Call = { url: string; body: { text: string } };
let calls: Call[];
let fail = false;

beforeEach(async () => {
  calls = []; fail = false;
  setAlertHttp(async (url, init) => { calls.push({ url, body: JSON.parse(String(init.body)) }); return new Response(fail ? "no" : "ok", { status: fail ? 500 : 200 }); });
  // start each test with nothing waiting
  await db("update admin.security_alerts set notified_at = now() where notified_at is null");
  await db("update admin.incidents set notified_at = now() where notified_at is null");
  process.env.APP_URL = "https://app.example";
});
afterEach(() => { setAlertHttp(null); delete process.env.ALERT_SLACK_WEBHOOK_URL; delete process.env.ALERT_EMAIL_TO; });

async function alert(severity: string, summary: string, detail: Record<string, unknown> = {}, tenantId: string | null = null) {
  return (await db<{ id: string }>("insert into admin.security_alerts(tenant_id, kind, severity, summary, detail) values ($1,'unusual_login',$2,$3,$4::jsonb) returning id",
    [tenantId, severity, summary, JSON.stringify(detail)]))[0].id;
}

describe("alerts outside the console", () => {
  it("does nothing, and keeps alerts waiting, when no channel is set up", async () => {
    const id = await alert("high", "Owner signed in from two countries");
    expect(alertChannels()).toEqual({ slack: false, email: false });
    expect(await deliverAlerts()).toEqual({ sent: 0, failed: 0 });
    expect((await db("select notified_at from admin.security_alerts where id = $1", [id]))[0].notified_at).toBeNull();
  });

  it("sends each new medium-or-higher alert and incident to Slack once, with a console link and no personal details", async () => {
    process.env.ALERT_SLACK_WEBHOOK_URL = HOOK;
    const t = await makeTenant("Harbor Dental " + randomUUID().slice(0, 4));
    const high = await alert("high", "Owner signed in from two countries", { who: "Ada Okafor", email: "ada@harbor.example", ip: "185.220.1.9" }, t);
    const low = await alert("low", "One refused request");
    const inc = (await db<{ id: string }>("insert into admin.incidents(title, severity, summary) values ('Apollo is failing','major','Calls are timing out') returning id"))[0].id;
    expect(await deliverAlerts()).toEqual({ sent: 2, failed: 0 });
    expect(calls.map((c) => c.url)).toEqual([HOOK, HOOK]);
    const text = calls.map((c) => c.body.text).join("\n");
    expect(text).toContain("Owner signed in from two countries");
    expect(text).toContain(`https://app.example/console/security/${high}`);
    expect(text).toContain(`https://app.example/console/health/${inc}`);
    expect(text).toContain("Harbor Dental");
    expect(text).not.toMatch(/ada@harbor|185\.220|Ada Okafor/);
    expect(text).not.toContain("One refused request");
    expect((await db("select notified_at from admin.security_alerts where id = $1", [low]))[0].notified_at).toBeNull();
    expect(await deliverAlerts()).toEqual({ sent: 0, failed: 0 });
    expect(calls.length).toBe(2);
  });

  it("keeps an alert waiting when Slack refuses it, and sends it on the next run", async () => {
    process.env.ALERT_SLACK_WEBHOOK_URL = HOOK;
    await alert("critical", "Key may have leaked");
    fail = true;
    expect(await deliverAlerts()).toEqual({ sent: 0, failed: 1 });
    fail = false;
    expect(await deliverAlerts()).toEqual({ sent: 1, failed: 0 });
  });

  it("ignores a webhook address that isn't Slack's", async () => {
    process.env.ALERT_SLACK_WEBHOOK_URL = "https://evil.example/hook";
    await alert("high", "Something");
    expect(alertChannels().slack).toBe(false);
    expect(await deliverAlerts()).toEqual({ sent: 0, failed: 0 });
    expect(calls).toEqual([]);
  });

  it("emails the alert addresses when email is set up", async () => {
    process.env.ALERT_EMAIL_TO = "ops@platform.example, Nia@Platform.example";
    const before = sentMail().length;
    await alert("medium", "Many exports in an hour");
    expect(await deliverAlerts()).toEqual({ sent: 1, failed: 0 });
    const mails = sentMail().slice(before);
    expect(mails.map((m) => m.to).sort()).toEqual(["nia@platform.example", "ops@platform.example"]);
    expect(mails[0].subject).toBe("[Prove and Launch] Medium alert: Many exports in an hour");
  });

  it("doesn't replay alerts older than a day", async () => {
    process.env.ALERT_SLACK_WEBHOOK_URL = HOOK;
    const id = await alert("high", "Old news");
    await db("update admin.security_alerts set created_at = now() - interval '2 days' where id = $1", [id]);
    expect(await deliverAlerts()).toEqual({ sent: 0, failed: 0 });
  });

  it("leaves email off in production until a mail provider is set up, so Slack isn't sent the same alert every run", async () => {
    process.env.ALERT_SLACK_WEBHOOK_URL = HOOK;
    process.env.ALERT_EMAIL_TO = "ops@platform.example";
    const env = process.env as Record<string, string | undefined>;
    const was = env.NODE_ENV;
    env.NODE_ENV = "production";
    try {
      expect(alertChannels()).toEqual({ slack: true, email: false });
      await alert("high", "Key may have leaked");
      expect(await deliverAlerts()).toEqual({ sent: 1, failed: 0 });
      expect(await deliverAlerts()).toEqual({ sent: 0, failed: 0 });
      expect(calls.length).toBe(1);
    } finally { env.NODE_ENV = was; }
  });
});
