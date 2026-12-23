/**
 * Demo data for the platform console, taken from the approved design. Everything here is fictional.
 * Runs as the migration owner. Usage: npm run db:seed [-- --reset]
 * Needs SEED_ADMIN_PASSWORD (the demo super admin's password; MFA is set up at first sign-in).
 */
import { Client } from "pg";
import { hashPassword } from "../../platform/identity/passwords";
import type { RouteChoices } from "../../platform/integrations/routing";
import { loadSalesDemo } from "./demo-sales";

const DAY = 86_400_000;
const at = (daysAgo: number, hhmm = "12:00") => {
  const [h, m] = hhmm.split(":").map(Number);
  const d = new Date(Date.now() - daysAgo * DAY);
  d.setHours(h, m, 0, 0);
  return d;
};

// key, name, city, country, plan, users, owner, balance, credits used this month, partner cost ($), renews (days from now | null)
const BUSINESSES: [string, string, string, string, string, number, string, number, number, number, number | null][] = [
  ["northlake", "Northlake Digital", "Dallas, TX", "United States", "growth", 7, "Morgan Ellis", 12450, 9550, 420, 26],
  ["kora", "Kora Foods", "Lagos", "Nigeria", "growth", 64, "Ada Okafor", 48250, 30100, 1380, 33],
  ["harbor", "Harbor Logistics", "Houston, TX", "United States", "enterprise", 140, "Dana Wright", 210000, 88000, 4150, 90],
  ["lumen", "Lumen Clinics", "Accra", "Ghana", "starter", 11, "Kwame Asante", 640, 2100, 95, 11],
  ["tamu", "Tamu Snacks", "Kampala", "Uganda", "growth", 18, "Grace Namu", 0, 0, 0, null],
];
/** Product switches per demo business (migrations 0068, 0076): Prove is research, Launch is sales, Run is agents, SMS is texting. Harbor tries Run; Northlake texts. */
const PRODUCTS: Record<string, { prove: boolean; launch: boolean; run: boolean; sms?: boolean }> = {
  northlake: { prove: true, launch: true, run: false, sms: true }, kora: { prove: true, launch: true, run: false }, harbor: { prove: true, launch: true, run: true },
  lumen: { prove: false, launch: true, run: false }, tamu: { prove: true, launch: true, run: false },
};
const ROUTES: Record<string, Partial<RouteChoices>> = {
  northlake: { voice: "Customer RingCentral" },
  kora: { con: "Lusha → Apollo", ver: "ZeroBounce", voice: "Customer RingCentral", ai: "Claude" },
  lumen: { sig: "Off", con: "Apollo only" },
  harbor: { sig: "TheirStack + Trigify", ai: "Grok" },
  tamu: { sig: "Off", con: "Apollo only" },
};
// Named people who appear in the design's alerts and audit trail.
const NAMED: Record<string, string[]> = {
  northlake: ["Lucas Moreau", "Priya Raman"], harbor: ["R. Castillo"], lumen: ["T. Owusu"],
};
const FIRST = ["Adaeze", "Bola", "Chidi", "Dana", "Emeka", "Femi", "Grace", "Hana", "Ife", "Jide", "Kofi", "Lara"];
const LAST = ["Okoro", "Mensah", "Wright", "Balogun", "Asante", "Reyes", "Kamau", "Osei"];

const PLANS: [string, string, number, number, number][] = [
  ["starter", "Starter", 99, 15, 1000], ["growth", "Growth", 499, 75, 6000], ["scale", "Scale", 1490, 150, 20000], ["enterprise", "Enterprise", 4000, 250, 100000],
];
// key, name, description, credits, partner cost ($)
const OPS: [string, string, string, number, number][] = [
  ["research", "Research run", "One virtual-audience test", 120, 4.2], ["lookup", "Contact lookup", "Find one decision-maker", 2, 0.09],
  ["phone_lookup", "Phone lookup", "Find one direct or mobile number", 10, 0.63],
  ["verify", "Email or phone check", "Verify one contact", 1, 0.03], ["minute", "Call minute", "Outbound calling", 3, 0.12],
  ["sms", "Text message", "One text sent", 2, 0.05], ["ai", "AI summary or draft", "Call summary, opener or reply", 1, 0.02],
  ["number", "Phone number", "One business number, each month", 20, 1.0],
];
// Usage mix by operation (share of credits)
const MIX: [string, number][] = [["lookup", 0.34], ["verify", 0.22], ["minute", 0.24], ["ai", 0.14], ["sms", 0.06]];
// key, name, category, pillar, businesses see, key type, used for, backup, share of partner cost, key prefix, last4, rotates in days
const PROVIDERS: [string, string, string, string, string, string, string, string, number, string, string, number | null][] = [
  ["TheirStack", "TheirStack", "signals", "Sales data", "Signals", "Platform key", "Buying signals and job data", "None", 0.31, "ts_live_", "9c1e", 44],
  ["Apollo", "Apollo", "contacts", "Sales data", "Contact Network", "Platform key", "Decision-makers and contact data", "Lusha", 0.27, "ap_live_", "41b2", 63],
  ["Lusha", "Lusha", "contacts", "Sales data", "Backup Network", "Platform key", "Backup contact data", "Apollo", 0.09, "lu_live_", "77ad", 19],
  ["treg", "treg", "verification", "Sales data", "Verify", "Platform key", "Verification, backup contacts and company details", "ZeroBounce", 0.08, "tr_live_", "0f3a", 35],
  ["Telnyx", "Telnyx", "voice", "Voice", "Voice", "Platform key", "Calls and text messages", "Customer RingCentral", 0.15, "KEY01", "0A9F", 27],
  ["OpenAI", "OpenAI", "ai", "AI", "Assistant", "Platform key", "Summaries, openers and replies", "Claude", 0.06, "sk-", "kQm2", 40],
  ["Claude", "Claude", "ai", "AI", "Assistant", "Platform key", "Summaries and research reasoning", "OpenAI", 0.04, "sk-ant-", "01r8", 40],
  ["saleshandy", "Saleshandy", "outreach", "Sales data", "Email sequences", "Customer sign-in", "Email sequences from each business's own account", "None", 0, "", "", null],
  ["Meta Marketing API", "Meta Marketing API", "ads", "Marketing", "Their own Meta Ads account", "Customer sign-in", "Facebook and Instagram campaigns", "None", 0, "", "", null],
  ["Google Ads API", "Google Ads API", "ads", "Marketing", "Their own Google Ads account", "Customer sign-in", "Search and YouTube campaigns", "None", 0, "", "", null],
  ["RingCentral", "RingCentral", "voice", "Voice", "Their own phone system", "Customer sign-in", "Customer-owned calling", "Telnyx", 0, "", "", null],
  ["Stripe", "Stripe", "payments", "Payments", "Their own card page", "Server secret", "Plans, credit packs and card payments", "None", 0, "", "", null], // key is a Worker secret, not in the vault
  ["TinyTroupe", "TinyTroupe", "research", "Research engine", "Ad Model", "Self-hosted", "Ad tests", "None", 0, "", "", null],
  ["Concordia", "Concordia", "research", "Research engine", "Idea Model", "Self-hosted", "Price and idea tests", "None", 0, "", "", null],
  ["AgentSociety", "AgentSociety", "research", "Research engine", "Market Model", "Self-hosted", "Market expansion tests", "None", 0, "", "", null],
];
// Month factors for the revenue chart (5 months ago … this month)
const MONTHS = [0.58, 0.66, 0.74, 0.83, 0.91, 1];

async function main() {
  const url = process.env.MIGRATION_DATABASE_URL;
  const pw = process.env.SEED_ADMIN_PASSWORD;
  if (!url) throw new Error("Set MIGRATION_DATABASE_URL");
  if (!pw || pw.length < 12) throw new Error("Set SEED_ADMIN_PASSWORD (12+ characters) for the demo super admin");
  const db = new Client({ connectionString: url });
  await db.connect();
  const q = (sql: string, p: unknown[] = []) => db.query(sql, p);
  try {
    await q("begin");
    const existing = (await q("select count(*)::int n from identity.tenants")).rows[0].n;
    if (existing && !process.argv.includes("--reset")) throw new Error("There is already data. Run with --reset to replace it.");
    if (process.argv.includes("--reset")) {
      await q(`truncate identity.tenants, identity.users, identity.sessions, identity.invitations, identity.login_attempts, identity.recovery_codes,
        platform.audit_log, platform.events_outbox, platform.failed_jobs, platform.webhook_deliveries, platform.queues,
        admin.plans, admin.price_book, admin.operation_prices, admin.platform_settings, admin.security_alerts, admin.incidents, admin.incident_updates,
        admin.support_access, billing.credit_ledger, integrations.providers, integrations.provider_keys, integrations.routing, integrations.provider_calls cascade`);
    }

    // Price book: v12 and v13 replaced, v14 live
    for (const [v, note, starts, ago] of [[12, "Verification lowered to 1 credit", "1 May", 210], [13, "Text messages added", "1 Aug", 120], [14, "Quarterly review", "1 Nov", 30]] as const) {
      await q("insert into admin.price_book(version, unit_price_cents, note, starts, published_at) values ($1, 10, $2, $3, $4)", [v, note, starts, at(ago)]);
    }
    for (const [i, [key, name, desc, credits, cost]] of OPS.entries()) {
      await q("insert into admin.operation_prices(version, key, name, description, credits, partner_cost_cents, sort) values (14,$1,$2,$3,$4,$5,$6)", [key, name, desc, credits, cost * 100, i]);
    }
    const planId: Record<string, string> = {};
    for (const [i, [key, name, fee, seats, credits]] of PLANS.entries()) {
      planId[key] = (await q("insert into admin.plans(key, name, price_cents, seats_included, credits_included, version, published_at, sort) values ($1,$2,$3,$4,$5,14, now(), $6) returning id",
        [key, name, fee * 100, seats, credits, i])).rows[0].id;
    }

    // Platform staff
    const nia = (await q("insert into identity.users(tenant_id, email, name, role, password_hash, status) values (null, 'nia@platform.example', 'Nia Adeyemi', 'super_admin', $1, 'active') returning id",
      [await hashPassword(pw)])).rows[0].id;

    // Partners and keys
    const prov: Record<string, string> = {};
    for (const [i, [key, name, category, pillar, sees, keyType, usedFor, backup, , prefix, last4, rot]] of PROVIDERS.entries()) {
      prov[key] = (await q(`insert into integrations.providers(key, display_name, category, status, pillar, business_label, key_type, used_for, backup, sort, last_sync_at)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
        on conflict (key) do update set display_name = excluded.display_name, sort = excluded.sort returning id`, // migrations add some rows already
        [key, name, category, key === "Apollo" ? "degraded" : "connected", pillar, sees, keyType, usedFor, backup, i])).rows[0].id;
      if (last4) {
        await q("insert into integrations.provider_keys(provider_id, prefix, last4, vault_ref, rotate_by) values ($1,$2,$3,$4,$5)",
          [prov[key], prefix, last4, `vault://providers/${key.toLowerCase()}/production`, new Date(Date.now() + (rot ?? 90) * DAY)]);
      }
    }

    // Businesses, people, wallets, usage
    const biz: Record<string, string> = {};
    const people: Record<string, Record<string, string>> = {};
    const unusable = "!unusable-until-invitation-accepted";
    for (const [key, name, city, country, plan, users, owner, bal, used, cost, renew] of BUSINESSES) {
      const status = key === "tamu" ? "suspended" : "active";
      const t = (await q(`insert into identity.tenants(name, slug, city, country, status, plan_id, plan_key, seats, products, renews_on, suspended_at, created_at)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) returning id`,
        [name, key, city, country, status, planId[plan], plan, PLANS.find((p) => p[0] === plan)![3], PRODUCTS[key], renew === null ? null : new Date(Date.now() + renew * DAY),
         status === "suspended" ? at(3, "09:00") : null, at(200)])).rows[0].id;
      biz[key] = t;
      people[key] = {};
      const email = (n: string) => n.toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.|\.$/g, "") + "@" + key + ".example";
      people[key][owner] = (await q("insert into identity.users(tenant_id, email, name, role, password_hash, status, mfa_enabled, last_login_at) values ($1,$2,$3,'owner',$4,'active', true, $5) returning id",
        [t, email(owner), owner, unusable, at(0, "08:00")])).rows[0].id;
      const named = NAMED[key] ?? [];
      for (let i = 0; i < users - 1; i++) {
        const n = named[i] ?? `${FIRST[(i * 5 + key.length) % 12]} ${LAST[(i * 3 + key.length) % 8]} ${i >= 12 ? i : ""}`.trim();
        const invited = i === 3;
        people[key][n] = (await q("insert into identity.users(tenant_id, email, name, role, password_hash, status, mfa_enabled, last_login_at) values ($1,$2,$3,'sales',$4,$5,$6,$7) returning id",
          [t, email(n), n, unusable, invited ? "invited" : "active", i % 4 !== 2, invited ? null : at(0, `${String(8 + (i % 9)).padStart(2, "0")}:15`)])).rows[0].id;
      }
      // Wallet: opening purchase, then this month's usage
      await q("insert into billing.credit_ledger(tenant_id, delta, reason, kind, created_at) values ($1,$2,'Opening balance','opening',$3)", [t, bal + used, at(40)]);
      // This month's usage, split by kind the way the usage writers record it (op + units), so billing shows it by type
      if (used) {
        let left = used;
        for (const [i, [op, share]] of MIX.entries()) {
          const credits = i === MIX.length - 1 ? left : Math.round(used * share);
          left -= credits;
          if (credits <= 0) continue;
          const per = OPS.find(([k]) => k === op)?.[3] ?? 1;
          await q("insert into billing.credit_ledger(tenant_id, delta, reason, kind, op, units, created_at) values ($1,$2,$3,'usage',$4,$5,$6)",
            [t, -credits, `Usage this month: ${op}`, op, Math.max(1, Math.round(credits / per)), new Date(Date.now() - 60_000)]);
        }
      }
      // Only a business's own choices are saved; the rest follows the platform default (migration 0076).
      await q("insert into integrations.routing(tenant_id, choices) values ($1,$2)", [t, ROUTES[key] ?? {}]);
      // Provider calls for the last six months (aggregated rows), so revenue and margin come from data
      if (used) {
        for (const [mi, f] of MONTHS.entries()) {
          const monthsAgo = MONTHS.length - 1 - mi;
          const d = new Date(); d.setDate(10); d.setMonth(d.getMonth() - monthsAgo);
          if (d.getTime() > Date.now()) d.setTime(Date.now() - 60_000); // never date usage in the future
          for (const [op, share] of MIX) {
            await q("insert into integrations.provider_calls(tenant_id, provider_id, operation, cost_cents, result, units, credits, at) values ($1,$2,$3,0,'ok',$4,$5,$6)",
              [t, prov.Apollo, op, Math.max(1, Math.round(used * share * f)), Math.round(used * share * f), d]);
          }
          for (const [pk, , , , , , , , pshare] of PROVIDERS) {
            if (!pshare) continue;
            await q("insert into integrations.provider_calls(tenant_id, provider_id, operation, cost_cents, result, units, credits, at) values ($1,$2,'partner_cost',$3,'ok',1,0,$4)",
              [t, prov[pk], Math.round(cost * pshare * f * 100), d]);
          }
        }
      }
    }

    // Security alerts
    const alerts: [string, string, string, string, string, string, string, string, number, string, [string, string][]][] = [
      ["mass_export", "high", "1,840 contacts exported in 6 minutes", "harbor", "R. Castillo · Sales", "45.66.10.2", "Unknown network", "Mass export", 0, "08:52",
        [["08:46", "Signed in from a new device"], ["08:49", "Opened Contacts"], ["08:52", "Exported 1,840 contacts in 4 files"]]],
      ["unusual_login", "high", "Owner signed in from two countries in 20 minutes", "kora", "Ada Okafor · Owner", "185.220.1.9", "Lagos, then Bucharest", "Unusual login", 0, "07:15",
        [["06:55", "Signed in from Lagos, usual device"], ["07:15", "Signed in from Bucharest, new device"], ["07:16", "Opened Billing"]]],
      ["failed_permission_check", "medium", "23 attempts to open another business’s records", "lumen", "T. Owusu · Sales", "41.215.3.20", "Accra", "Failed permission checks", 1, "18:40",
        [["18:31", "First refused request"], ["18:40", "23rd refused request"], ["18:40", "Session slowed automatically"]]],
      ["brute_force", "low", "6 wrong codes, then a correct one", "northlake", "Priya Raman · Sales", "102.134.9.8", "Dallas, usual network", "Failed logins", 1, "09:03",
        [["09:01", "6 wrong codes"], ["09:03", "Signed in with a correct code"]]],
    ];
    for (const [kind, sev, summary, org, who, ip, loc, label, ago, hhmm, ev] of alerts) {
      const personName = who.split(" · ")[0];
      await q("insert into admin.security_alerts(tenant_id, kind, severity, summary, detail, created_at) values ($1,$2,$3,$4,$5,$6)",
        [biz[org], kind, sev, summary, { who, ip, location: loc, label, timeline: ev, userId: people[org][personName] ?? null }, at(ago, hhmm)]);
    }

    // Incident
    const inc = (await q("insert into admin.incidents(title, severity, status, started_at, summary, affected) values ('Contact lookups are slow','major','investigating',$1,$2,$3) returning id",
      [at(0, "09:12"), "New lookups use a backup. 3 businesses affected.",
       JSON.stringify([{ tenantId: biz.harbor, waiting: 188 }, { tenantId: biz.kora, waiting: 97 }, { tenantId: biz.northlake, waiting: 27 }])])).rows[0].id;
    await q("insert into admin.incident_updates(incident_id, body, author_id, at) values ($1,$2,$3,$4),($1,$5,$3,$6)",
      [inc, "Contact lookups slowed to 6–9 seconds. Investigating.", nia, at(0, "09:12"), "Cause found: Apollo is slow. New lookups now go to Lusha first.", at(0, "09:20")]);

    // Support access
    for (const [org, why, st] of [["kora", "Calls not syncing to their CRM", "approved"], ["lumen", "Low-balance alerts not arriving", "waiting"], ["harbor", "Routing review they asked for", "ended"]]) {
      await q("insert into admin.support_access(tenant_id, requested_by, reason, scope, status) values ($1,$2,$3,'activity',$4)", [biz[org], nia, why, st]);
    }

    // Background work
    for (const [id, org, provider, err, tries] of [["enrich-9031", "northlake", "Apollo", "Sign-in expired", 3], ["enrich-9027", "harbor", "Lusha", "Rate limited", 2],
      ["listen-5512", "harbor", "TheirStack", "Signature mismatch", 3], ["transcribe-771", "kora", "RingCentral", "Recording not available", 1]] as const) {
      await q("insert into platform.failed_jobs(id, tenant_id, provider_key, error, attempts) values ($1,$2,$3,$4,$5)", [id, biz[org], provider, err, tries]);
    }
    for (const [id, ev, target, err, tries, mins, org] of [["h1", "call.completed", "Kora Foods CRM", "Server error 500", 3, 12, "kora"], ["h2", "lead.verified", "Harbor Logistics", "Timed out", 2, 40, "harbor"],
      ["h3", "campaign.updated", "Meta Ads sync", "Rate limited", 1, 60, null]] as const) {
      await q("insert into platform.webhook_deliveries(id, tenant_id, event, target, error, attempts, created_at) values ($1,$2,$3,$4,$5,$6,$7)",
        [id, org ? biz[org] : null, ev, target, err, tries, new Date(Date.now() - mins * 60_000)]);
    }
    for (const [i, [key, name, metric, detail, health]] of ([["ls", "Signal listening", "1,204", "jobs an hour · on time", "ok"], ["eq", "Contact enrichment", "318", "waiting · 6 min delay", "warn"],
      ["wh", "Webhook delivery", "2", "waiting", "ok"], ["bw", "Background workers", "24 of 24", "running", "ok"]] as const).entries()) {
      await q("insert into platform.queues(key, name, metric, detail, health, sort) values ($1,$2,$3,$4,$5,$6)", [key, name, metric, detail, health, i]);
    }
    await q("insert into admin.platform_settings(key, value) values ('routing_rules', $1)", [{ failover: true, weekly: true }]);

    // Audit trail from the design
    const trail: [number, string, string | null, string, string | null, string, string, string, string, string, string][] = [
      [0, "10:42", nia, "super_admin", "kora", "routing.changed", "Verification costs", "Verification", "MillionVerifier", "ZeroBounce", "102.89.4.12"],
      [0, "10:15", people.northlake["Lucas Moreau"], "sales", "northlake", "campaign.approved", "Ad B · sign-ups", "Campaign", "Waiting for approval", "Live", "197.210.8.3"],
      [0, "09:20", null, "system", null, "routing.failover_started", "Apollo slow for 8 minutes", "Contact data", "Apollo", "Lusha", "internal"],
      [0, "09:12", nia, "super_admin", "lumen", "credits.promo_added", "Service credit for engine outage", "Wallet", "140 credits", "640 credits", "102.89.4.12"],
      [1, "16:30", nia, "super_admin", "lumen", "support_access.requested", "Low-balance alerts not arriving", "Access", "Closed", "Waiting for consent", "41.58.1.77"],
      [1, "11:05", people.tamu["Grace Namu"], "owner", "tamu", "billing.payment_failed", "Card declined three times", "Subscription", "Active", "Overdue", "102.134.9.8"],
      [3, "09:00", nia, "super_admin", "tamu", "business.suspended", "Payment overdue 14 days", "Status", "Active", "Suspended", "102.89.4.10"],
      [4, "15:20", nia, "super_admin", null, "pricing.published", "Quarterly review", "Price book", "v13", "v14", "102.89.4.10"],
    ];
    for (const [ago, hhmm, actor, role, org, action, why, field, before, after, ip] of trail) {
      await q("insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, reason, ip, metadata, at) values ($1,$2,$3,$4,$5,$6,$7,$8)",
        [org ? biz[org] : null, actor, role, action, why, ip, { field, before, after }, at(ago, hhmm)]);
    }

    // Sales workspace demo (leads, calls, replies, meetings) for Northlake Digital, marked "(demo)".
    await loadSalesDemo(db, biz.northlake);

    await q("commit");
    console.log(`Seeded ${BUSINESSES.length} demo businesses. Super admin: nia@platform.example (set up MFA at first sign-in).`);
  } catch (e) {
    await q("rollback").catch(() => {});
    throw e;
  } finally {
    await db.end();
  }
}

main().catch((e) => { console.error(e.message ?? e); process.exit(1); });
