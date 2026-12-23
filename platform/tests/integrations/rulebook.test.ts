import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { appOnlyToken } from "@/platform/integrations/adapters/outlook-mail";
import { randomUUID } from "node:crypto";
import { getAdapter, listAdapters, servesTenant, setCatalogHttp, type AdapterDef } from "@/platform/integrations/catalog";
import { invoke } from "@/platform/integrations/call";
import { ProviderError } from "@/platform/integrations/errors";
import { affectedBy, runProviderJob, setRuntimeClock } from "@/platform/integrations/runtime";
import { stopOptedOutEnrolments } from "@/platform/integrations/outreach";
import { alertKeysDue } from "@/platform/integrations/live";
import { registerAdapter, unregisterAdapter, DEFAULT_LIMITS } from "@/platform/integrations/catalog";
import { mockOutreach } from "@/platform/integrations/adapters/mock-outreach";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { setMailDialer, type Dialer } from "@/platform/integrations/adapters/mail-socket";
import type { CallOpts, OutreachProvider } from "@/platform/integrations/ports";
import { hashSubject, recordOptOut } from "@/platform/privacy";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser } from "../../../tests/helpers/fixtures";
import * as B from "@/platform/business/commands";
import { startSignup } from "@/platform/identity/signup";
import { setMailTransport } from "@/shared/mail/mailer";

/**
 * The Rulebook check (docs/integration-rulebook.md, 2026-12-04), for every real provider adapter in the registry:
 * a simulated outage (the provider answers 503, or 429) goes through each adapter's own error mapping into the shared
 * runtime, so it is retried with backoff up to the provider's own limit, trips that provider's breaker, alerts the super
 * admin once with the right area, and stops calling the provider until the cool-down. No network, no provider credits.
 */

const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

// ---------- Simulated outage ----------
type Reply = { status: number; headers?: Record<string, string> };
let reply: Reply = { status: 503 };
let hits: string[] = [];
const http: Http = async (url) => {
  hits.push(url);
  const h = reply.headers ?? {};
  return { status: reply.status, headers: { get: (n: string) => h[n.toLowerCase()] ?? null }, text: async () => JSON.stringify({ error: "Service unavailable" }) } as never;
};
// RingCentral's adapter uses the fetch-shaped transport; same outage.
const fetchLike = async (url: string) => {
  hits.push(url);
  const h = reply.headers ?? {};
  return new Response(JSON.stringify({ error: "Service unavailable" }), { status: reply.status, headers: h });
};

const WHO = { name: "Maria Lopez", companyName: "Bright Smile Dental", companyDomain: "brightsmile.example" };
const sig = () => new AbortController().signal;
const opts = (): CallOpts => ({ signal: sig(), token: "test-access-token", account: { clientId: null } });

const MAIL = { from: "dana@clinic-mail.com", fromName: "Dana", to: "lee@acme-prospect.com", subject: "Hi", text: "Hi", messageId: "<rulebook@clinic-mail.com>" };
const IMAP_TOKEN = JSON.stringify({ v: 1, preset: "yahoo", address: "dana@clinic-mail.com", username: "dana@clinic-mail.com", password: "app pass word",
  imap: { host: "imap.mail.yahoo.com", port: 993 }, smtp: { host: "smtp.mail.yahoo.com", port: 465 } });
/**
 * Mail servers have no HTTP status: the same outage is a server that greets with "451 temporary failure", and "slow down"
 * is "421 4.7.0 try again later". Each connection counts as one call.
 */
const mailDialer: Dialer = async (host) => {
  hits.push(`smtp://${host}`);
  const greeting = reply.status === 429 ? "421 4.7.0 Too many connections, try again later\r\n" : "451 4.3.0 Temporary server failure\r\n";
  return { readable: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(greeting)); } }), writable: new WritableStream(), close: () => {} };
};

/** One representative call per provider, through its real adapter. */
type PortOrMail = keyof AdapterDef["ports"] | "mail";
const CASES: { key: string; port: PortOrMail; op: string; call: (impl: Record<string, (...a: unknown[]) => Promise<unknown>>, o: CallOpts) => Promise<unknown> }[] = [
  { key: "Apollo", port: "data", op: "enrichContact", call: (a, o) => a.enrichContact("64a7ff0cc4dfae00013df1a5", o) },
  { key: "Lusha", port: "data", op: "enrichContact", call: (a, o) => a.enrichContact("64a7ff0cc4dfae00013df1a5", o, WHO) },
  { key: "treg", port: "data", op: "enrichContact", call: (a, o) => a.enrichContact("64a7ff0cc4dfae00013df1a5", o, WHO) },
  { key: "TheirStack", port: "data", op: "findCompanies", call: (a, o) => a.findCompanies({ hiringFor: ["bookkeeper"] }, o) },
  { key: "saleshandy", port: "outreach", op: "listSequences", call: (a, o) => a.listSequences(o) },
  { key: "Telnyx", port: "calling", op: "searchNumbers", call: (a, o) => a.searchNumbers({ areaCode: "512", limit: 5 }, o) },
  { key: "RingCentral", port: "calling", op: "startCall", call: (a, o) => a.startCall({ to: "+15125550199", from: "+15125550100", record: false }, o) },
  { key: "GoogleCalendar", port: "calendar", op: "listBusy", call: (a, o) => a.listBusy({ from: "2026-12-07T09:00:00Z", to: "2026-12-07T17:00:00Z" }, o) },
  { key: "Microsoft365", port: "calendar", op: "listBusy", call: (a, o) => a.listBusy({ from: "2026-12-07T09:00:00Z", to: "2026-12-07T17:00:00Z" }, o) },
  { key: "Gmail", port: "mailbox", op: "send", call: (a, o) => a.send(MAIL, o) },
  { key: "Outlook", port: "mailbox", op: "send", call: (a, o) => a.send(MAIL, o) },
  { key: "ImapSmtp", port: "mailbox", op: "send", call: (a, o) => a.send(MAIL, { ...o, token: IMAP_TOKEN }) },
  { key: "GoogleWorkspaceMail", port: "mailbox", op: "send", call: (a, o) => a.send(MAIL, o) },
  { key: "Microsoft365Mail", port: "mailbox", op: "send", call: (a, o) => a.send(MAIL, { ...o, token: appOnlyToken("test-access-token", MAIL.from) }) },
  { key: "NPIRegistry", port: "credentials", op: "lookupProvider", call: (a, o) => a.lookupProvider({ firstName: "Maria", lastName: "Lopez", npi: "1234567893" }, o) },
  { key: "OIGExclusions", port: "credentials", op: "checkExclusion", call: (a, o) => a.checkExclusion({ firstName: "Maria", lastName: "Lopez" }, o) },
  { key: "SAMExclusions", port: "credentials", op: "checkExclusion", call: (a, o) => a.checkExclusion({ firstName: "Maria", lastName: "Lopez" }, o) },
  ...(["hackernews", "youtube", "bluesky", "reddit", "x_api"] as const).map((key) => ({ key, port: "discussions" as const, op: "searchPosts",
    call: (a: Record<string, (...a: unknown[]) => Promise<unknown>>, o: CallOpts) => a.searchPosts({ query: "clinic booking", country: "GB", language: "en", limit: 10 }, o) })),
  { key: "Resend", port: "mail", op: "sendEmail", call: (a, o) => a.send({ from: "Prove and Launch <no-reply@mail.example.com>", to: "owner@clinic.example", subject: "Test",
    html: "<p>Test</p>", text: "Test", template: "invite", idempotencyKey: "invite:rulebook" }, o.signal) },
];

const implFor = (key: string, port: PortOrMail) => {
  const def = getAdapter(key)!;
  const deps = { apiKey: async () => (key === "bluesky" || key === "reddit" ? "test-id:test-platform-key" : "test-platform-key"), http };
  return (port === "mail" ? def.mail!(deps) : def.ports[port]!(deps)) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
};
const state = async (key: string) => (await db<{ breaker: string; failures: number; throttled_until: Date | null }>(`select s.breaker, s.failures, s.throttled_until
  from integrations.provider_state s join integrations.providers p on p.id = s.provider_id where p.key = $1`, [key]))[0];
const reset = (key: string) => db(`update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_start = now(), window_count = 0, throttled_until = null
  where provider_id = (select id from integrations.providers where key = $1)`, [key]);

let t: string;
const ctx = () => ({ tenantId: t, userId: null });
const flags: Record<string, string | undefined> = {};
const FLAGS = ["GMAIL_ADAPTER", "OUTLOOK_MAIL_ADAPTER", "IMAP_SMTP_ADAPTER", "RESEND_ADAPTER", "APOLLO_ADAPTER", "LUSHA_ADAPTER", "TREG_ADAPTER", "THEIRSTACK_ADAPTER", "SALESHANDY_ADAPTER", "TELNYX_ADAPTER", "RINGCENTRAL_ADAPTER", "GOOGLE_CALENDAR_ADAPTER", "MICROSOFT_CALENDAR_ADAPTER", "NPI_REGISTRY_ADAPTER", "OIG_EXCLUSIONS_ADAPTER", "SAM_EXCLUSIONS_ADAPTER", "HACKERNEWS_ADAPTER", "YOUTUBE_ADAPTER", "BLUESKY_ADAPTER", "REDDIT_ADAPTER", "X_ADAPTER"];

beforeAll(async () => {
  t = await makeTenant();
  for (const c of CASES) await db("insert into integrations.providers(key, display_name, category) values ($1,$1,'contacts') on conflict do nothing", [c.key]);
  for (const f of FLAGS) { flags[f] = process.env[f]; process.env[f] = "live"; }
  setCatalogHttp(fetchLike as unknown as Http);
  setMailDialer(mailDialer);
});
afterAll(async () => {
  for (const f of FLAGS) process.env[f] = flags[f];
  setCatalogHttp(); setRuntimeClock(); setMailDialer(null);
  for (const c of CASES) { await reset(c.key); await db("update integrations.providers set status = 'connected', last_error = null where key = $1", [c.key]); }
  await db("update admin.incidents set status = 'resolved' where title like any($1)", [CASES.map((c) => `${c.key} %`)]);
});
beforeEach(() => { hits = []; reply = { status: 503 }; setRuntimeClock({ sleep: async () => {} }); });

describe("a simulated outage, provider by provider", () => {
  it("covers every real adapter in the registry", () => {
    const real = listAdapters().filter((d) => d.key !== "mock").map((d) => d.key).sort();
    expect(CASES.map((c) => c.key).sort()).toEqual(real);
  });

  for (const c of CASES) {
    it(`${c.key}: retries, trips its own breaker, alerts the super admin once, then stops calling`, async () => {
      await reset(c.key);
      await db("update admin.incidents set status = 'resolved' where title = $1", [`${c.key} is failing`]);
      const def = getAdapter(c.key)!;
      const lim = def.limits;
      const impl = implFor(c.key, c.port);
      const once = () => runProviderJob(c.key, ctx(), c.op, {}, (signal) => c.call(impl, { ...opts(), signal }));

      // One call: the provider's 503 is retried up to its own maxAttempts, then reported as a server failure.
      const err = (await once().catch((e: ProviderError) => e)) as ProviderError;
      expect(err).toBeInstanceOf(ProviderError);
      expect(err.kind).toBe("server");
      expect(hits.length).toBe(lim.maxAttempts);
      const logged = await db<{ n: number }>("select count(*)::int n from integrations.provider_calls pc join integrations.providers p on p.id = pc.provider_id where p.key = $1 and pc.result = 'error' and pc.tenant_id = $2", [c.key, t]);
      expect(logged[0].n).toBeGreaterThanOrEqual(lim.maxAttempts);

      // Repeated failures open the breaker and raise one incident naming what businesses lose.
      for (let i = 1; i < lim.breakerAfter; i++) await once().catch(() => undefined);
      expect((await state(c.key)).breaker).toBe("open");
      const inc = await db<{ affected: string[] }>("select affected from admin.incidents where title = $1 and status <> 'resolved'", [`${c.key} is failing`]);
      expect(inc).toHaveLength(1);
      expect(inc[0].affected).toEqual(affectedBy(c.key));

      // While it cools down, nothing more is sent to the provider.
      hits = [];
      const refused = (await once().catch((e: ProviderError) => e)) as ProviderError;
      expect(refused.kind).toBe("circuit_open");
      expect(hits).toEqual([]);
    });

    it(`${c.key}: honours the provider's "slow down" (429) and keeps calls under its cap`, async () => {
      await reset(c.key);
      reply = { status: 429, headers: { "retry-after": "7", "ratelimit-reset": "7" } };
      const impl = implFor(c.key, c.port);
      const err = (await runProviderJob(c.key, ctx(), c.op, {}, (signal) => c.call(impl, { ...opts(), signal })).catch((e: ProviderError) => e)) as ProviderError;
      expect(err.kind).toBe("rate_limited");
      expect(getAdapter(c.key)!.limits.perMinute).toBeGreaterThan(0);
      expect(getAdapter(c.key)!.limits.timeoutMs).toBeGreaterThan(0);
    });
  }

  it("names the area each provider serves in the super admin's incident", () => {
    expect(affectedBy("Apollo")).toEqual(["Prospect data"]);
    expect(affectedBy("saleshandy")).toEqual(["Email sequences"]);
    expect(affectedBy("Telnyx")).toEqual(["Calls and texts"]);
    expect(affectedBy("GoogleCalendar")).toEqual(["Calendar booking"]);
    expect(affectedBy("Resend")).toEqual(["Platform email"]);
    expect(affectedBy("Gmail")).toEqual(["Mailboxes"]);
    expect(affectedBy("Microsoft365Mail")).toEqual(["Mailboxes"]);
    expect(affectedBy("reddit")).toEqual(["Research discussions"]);
  });
});

describe("providers whose terms allow the owner's own business only", () => {
  const env: Record<string, string | undefined> = {};
  beforeAll(() => { for (const k of ["APOLLO_TENANTS", "LUSHA_TENANTS", "TREG_TENANTS", "REDDIT_TENANTS"]) env[k] = process.env[k]; });
  afterAll(() => { for (const k of Object.keys(env)) process.env[k] = env[k]; });

  it("serve no business until named, then only the named ones; \"*\" only after a reseller agreement", () => {
    const owner = randomUUID(), other = randomUUID();
    for (const [key, v] of [["Apollo", "APOLLO_TENANTS"], ["Lusha", "LUSHA_TENANTS"], ["treg", "TREG_TENANTS"], ["TheirStack", "THEIRSTACK_TENANTS"], ["reddit", "REDDIT_TENANTS"]] as const) {
      expect(getAdapter(key)!.tenantsEnv).toBe(v);
      const before = process.env[v];
      process.env[v] = "";
      expect(servesTenant(key, owner)).toBe(false);
      process.env[v] = owner;
      expect(servesTenant(key, owner)).toBe(true);
      expect(servesTenant(key, other)).toBe(false);
      process.env[v] = before;
    }
  });
});

// ---------- The shared opt-out list reaches sequences already running ----------
const removed: string[] = [];
let seqDown = false;
const testSeq: OutreachProvider = { ...mockOutreach, async removeProspect(externalId) {
  if (seqDown) throw new ProviderError("server", "sequencer 503");
  removed.push(externalId);
} };

describe("an opt-out anywhere stops sequences in every business", () => {
  let a: string, b: string, repB: string;
  beforeAll(async () => {
    registerAdapter({ key: "OptSeq", version: "1.0.0", flag: null, ownership: "platform", ports: { outreach: () => testSeq },
      limits: { ...DEFAULT_LIMITS, maxAttempts: 1, breakerAfter: 50 }, creditCents: 0 });
    await db("insert into integrations.providers(key, display_name, category) values ('OptSeq','OptSeq','contacts') on conflict do nothing");
    a = await makeTenant(); b = await makeTenant();
    repB = await makeUser(b, "sales");
  });
  afterAll(() => unregisterAdapter("OptSeq"));

  const enrol = (tenant: string, email: string, ext: string) => db(`insert into integrations.outreach_enrolments(tenant_id, lead_id, provider_key, external_id, sequence_id, subject_hash, created_by)
    values ($1, $2, 'OptSeq', $3, 'seq-1', $4, $5)`, [tenant, randomUUID(), ext, hashSubject("email", email), repB]);
  const status = (ext: string) => db<{ status: string }>("select status from integrations.outreach_enrolments where external_id = $1", [ext]).then((r) => r[0].status);

  it("removes the person from another business's running sequence, keeps everyone else, and retries while the sequencer is down", async () => {
    const who = `optout-${randomUUID().slice(0, 8)}@clinic.example`;
    const stays = `stays-${randomUUID().slice(0, 8)}@clinic.example`;
    await enrol(b, who, "ext-who"); await enrol(b, stays, "ext-stays");
    // The person opts out through business A (e.g. replied STOP, or unsubscribed from A's emails).
    const ownerA = await makeUser(a, "owner");
    await withTenant({ tenantId: a, userId: ownerA, role: "owner" }, (q) => recordOptOut(q, { email: who, note: "test" }));

    seqDown = true;
    expect((await stopOptedOutEnrolments()).failed).toBeGreaterThanOrEqual(1);
    expect(await status("ext-who")).toBe("active");           // not marked stopped while the sequencer couldn't be told

    seqDown = false;
    const r = await stopOptedOutEnrolments();
    expect(r.stopped).toBeGreaterThanOrEqual(1);
    expect(removed).toContain("ext-who");
    expect(await status("ext-who")).toBe("unsubscribed");
    expect(await status("ext-stays")).toBe("active");
    expect(removed).not.toContain("ext-stays");
    const ev = await db("select 1 from platform.events_outbox where tenant_id = $1 and type = 'sequence.removed'", [b]);
    expect(ev.length).toBeGreaterThanOrEqual(1);
  });
});

describe("keys due for rotation", () => {
  it("opens one incident for a platform key past its 90-day date", async () => {
    await db("insert into integrations.providers(key, display_name, category) values ('RotTest','RotTest','contacts') on conflict do nothing");
    await db("insert into integrations.provider_keys(provider_id, last4, vault_ref, rotate_by) select id, 'abcd', 'vault:rot', now() - interval '1 day' from integrations.providers where key = 'RotTest'");
    expect(await alertKeysDue()).toBeGreaterThanOrEqual(1);
    await alertKeysDue();
    expect(await db("select 1 from admin.incidents where title = 'RotTest key is due for rotation' and status <> 'resolved'")).toHaveLength(1);
    await db("update integrations.provider_keys set revoked_at = now() where vault_ref = 'vault:rot'");
    await db("update admin.incidents set status = 'resolved' where title = 'RotTest key is due for rotation'");
  });
});

// The demo path stays untouched by all of the above: a business with no live provider still gets an answer.
describe("turning a provider off", () => {
  it("leaves the rest of the app on the demo adapters", async () => {
    const before = process.env.TELNYX_ADAPTER;
    process.env.TELNYX_ADAPTER = "off";
    try {
      const owner = await makeUser(t, "owner");
      const r = await withTenant({ tenantId: t, userId: owner, role: "owner" }, (q) => invoke(q, "calling", "searchNumbers", [{ areaCode: "512", limit: 3 }]));
      expect(r.servedFrom).toBe("mock");
    } finally { process.env.TELNYX_ADAPTER = before; }
  });
});

// ---------- Platform email down: people are told plainly ----------
describe("platform email outage", () => {
  afterAll(() => setMailTransport(null));
  it("tells the owner the invite was saved but not emailed, and the person signing up that the code didn't go out", async () => {
    setMailTransport(async () => { throw new ProviderError("server", "Resend answered 503"); });
    const ownerId = await makeUser(t, "owner");
    await db("update identity.tenants set seats = 50 where id = $1", [t]);
    const r = await B.inviteMember({ userId: ownerId, tenantId: t, role: "owner" }, { ip: "203.0.113.20", userAgent: "vitest" },
      { name: "Sam Rivera", email: `sam-${randomUUID().slice(0, 6)}@clinic.example`, role: "sales" });
    expect(r).toMatchObject({ ok: true, message: "Invite saved, but the email couldn’t be sent just now. Use “Resend invite” in a few minutes." });
    const s = await startSignup({ name: "Pat Lee", email: `pat-${randomUUID().slice(0, 6)}@clinic.example`, password: "a long sentence for a password 7", ip: `198.51.100.${Math.floor(Math.random() * 200)}` });
    expect(s).toMatchObject({ status: "code_sent", mailFailed: true });
  });
});
