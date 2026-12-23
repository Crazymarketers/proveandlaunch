import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import * as Research from "@/products/prove/research";
import { setEngineForTests } from "@/products/prove/research/engine";
import { mockEngine } from "@/products/prove/research/adapters/mock";
import { setEvidenceSourcesForTests } from "@/products/prove/research/evidence";
import { groupVoices, localeFor, queriesFor, readBasic, readWithModel, setListenDepsForTests, THIN_BELOW } from "@/products/prove/research/discussions";
import { setUseCaseReaderForTests, basicReader, type UseCase } from "@/products/prove/research/use-case";
import type { DiscussionPost } from "@/platform/integrations";
import type { Http } from "@/platform/integrations/adapters/apollo";
import { setLiveHttp } from "@/platform/integrations/live";
import { setRuntimeClock } from "@/platform/integrations/runtime";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, acceptDisclaimer, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";
import { runToComplete } from "../../../../tests/helpers/research";
import { resultsPage } from "@/products/prove/research/results-page";

/**
 * What people are saying (2026-12-10): research listens to public discussion in the business's own country and
 * language, reads each post (stance, themes, the kind of person speaking, never who), groups speakers into voices, and
 * writes simulated people from those voices. With nothing switched on it says so and writes from the brief alone.
 */

const post = (text: string, place: DiscussionPost["place"] = "forum", n = 0): DiscussionPost => ({ place, text, url: `https://forum.example/t/${n || text.length}`, publishedAt: "2026-11-01", language: null });
const UC: UseCase = { offer: "AI receptionist that answers missed calls for dental clinics", replaces: ["a part-time receptionist"], users: ["Front desk staff"], buyers: ["Practice owner"],
  triggers: ["Missed calls"], switchRisk: "medium", priceLevel: "mid", jobs: ["Book appointments when nobody can pick up"], market: "b2b", country: "United Kingdom", basis: "basic" };

describe("where to listen", () => {
  it("finds the country and language from the business's places", () => {
    expect(localeFor(["United Kingdom"])).toMatchObject({ country: "GB", language: "en" });
    expect(localeFor([null, "Lagos, Nigeria"])).toMatchObject({ country: "NG" });
    expect(localeFor(["Berlin"])).toMatchObject({ country: "DE", language: "de" });
    expect(localeFor(["Somewhere unknown"])).toEqual({ country: null, language: null, name: null });
  });

  it("asks short questions from the offer, what it replaces, competitors and the job, never the brief", () => {
    const qs = queriesFor(UC, ["https://www.rivaldesk.com", "x"]);
    expect(qs.length).toBeGreaterThan(2);
    expect(qs.length).toBeLessThanOrEqual(6);
    expect(qs.some((q) => /alternative$/.test(q))).toBe(true);
    expect(qs).toContain("rivaldesk review");
    for (const q of qs) expect(q.length).toBeLessThanOrEqual(120);
  });
});

describe("reading posts", () => {
  it("reads stance, themes and the kind of person speaking", () => {
    const r = readBasic(post("As a dentist I love it, setup was easy and it saved us hours"));
    expect(r.stance).toBe("praise");
    expect(r.themes).toEqual(expect.arrayContaining(["setup"]));
    expect(r.speaker.role).toBe("Dentist");
    expect(readBasic(post("Way too expensive and support never replied, avoid")).stance).toBe("complaint");
    expect(readBasic(post("Which booking tool should a small clinic use?")).stance).toBe("question");
  });

  it("the model's reading is checked; posts it skipped or mangled fall back to the basic rules", async () => {
    const posts = [post("Great value, works well"), post("Terrible support, cancelled")];
    const answer = { choices: [{ message: { content: JSON.stringify({ items: [
      { i: 0, stance: "praise", themes: ["price", "nonsense"], role: "Owner of a clinic, email me at a@b.co https://evil.example", experience: "new", stage: "hacked" },
      { i: 9, stance: "praise" },
    ] }) } }] };
    const http = (async () => ({ status: 200, ok: true, headers: { get: () => null }, json: async () => answer, text: async () => JSON.stringify(answer) })) as unknown as Parameters<typeof readWithModel>[2];
    const llm = { base_url: "https://llm.example/v1", api_key: "k", model: "m", embedding_model: "e" };
    const r = await readWithModel(llm, posts, http, await makeTenant(`Reader ${Math.random().toString(36).slice(2, 6)}`));
    expect(r[0]).toMatchObject({ stance: "praise", themes: ["price"], speaker: { experience: "new", stage: null } });
    expect(r[0].speaker.role).not.toMatch(/@|https?:/);
    expect(r[1].stance).toBe("complaint");
  });
});

describe("voices", () => {
  it("groups similar speakers, needs two posts a voice, and samples the most telling first", () => {
    const read = [
      "As an owner I love how easy setup was", "Setup was easy, great tool", "Love it, easy to install",
      "Way too expensive for a small practice", "Overpriced, the subscription costs too much",
      "Random note about the weather",
    ].map((t, i) => readBasic(post(t, "forum", i + 1)));
    const g = groupVoices(read);
    expect(g.voices.length).toBe(2);
    expect(g.voices[0]).toMatchObject({ label: "Happy with setup and ease of use", stance: "praise", share: 0.5 });
    expect(g.voices[0].praises).toContain("setup and ease of use");
    expect(g.voices[1].criticises).toContain("price");
    expect(g.memberOf[5]).toBeNull();
    expect(read[g.voices[0].sample[0]].speaker.role).toBe("Owner");
  });
});

// ---------- listening while a focus group is built ----------

const meta = { ip: "203.0.113.14", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: Research.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const INPUT = {
  modelType: "buyer_panel" as const,
  brief: "We sell an AI receptionist that answers missed calls for dental clinics and books appointments straight into their calendar.",
  audience: { description: "Owners of independent dental clinics", industries: ["Dental clinics"], locations: ["London, United Kingdom"], jobTitles: ["Practice owner", "Office manager"] },
  inputs: { options: ["£79 a month", "£790 a year"], personaCount: 6, rounds: 2 },
  competitors: [],
};
const HITS = [
  "As a dentist I love it, setup was easy and patients book themselves", "Setup was easy and the team loved it", "Love it, easy to set up in an afternoon",
  "Way too expensive for a small practice like ours", "Overpriced, the subscription costs more than a temp",
  "Which booking tool should a small clinic use?",
].map((t, i) => ({ objectID: String(100 + i), comment_text: t, created_at: "2026-11-0" + (i + 1) + "T00:00:00Z" }));
let hn: URL[] = [];
const http: Http = async (url) => {
  const u = new URL(url);
  if (u.host === "hn.algolia.com") hn.push(u);
  return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(u.host === "hn.algolia.com" ? { hits: HITS } : {}) } as never;
};
let t: string, owner: Actor;
const saved = process.env.HACKERNEWS_ADAPTER;

beforeAll(async () => {
  t = await makeTenant(`Listening Co ${randomUUID().slice(0, 4)}`);
  await db("insert into billing.accounts(tenant_id) values ($1)", [t]);
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind) values ($1, 100000, 'Test credits', 'opening')", [t]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  await acceptDisclaimer(owner);
  await db("update integrations.providers set status = 'connected', paused = false where key = 'hackernews'");
});
afterAll(() => { if (saved === undefined) delete process.env.HACKERNEWS_ADAPTER; else process.env.HACKERNEWS_ADAPTER = saved; setLiveHttp(); setRuntimeClock(); });
beforeEach(async () => {
  hn = [];
  setEngineForTests(mockEngine({ now: () => Date.now() }));
  setEvidenceSourcesForTests([]);
  setUseCaseReaderForTests(basicReader);
  setListenDepsForTests({ llm: async () => null });
  setLiveHttp(http);
  setRuntimeClock({ sleep: async () => {} });
  Research.setJobTimingForTests({ pollMs: 0, retryMs: 0 });
  Research.setJobTenantsForTests([t]);
  await db("update research.personas set status = 'archived' where tenant_id = $1", [t]);
  await db(`update integrations.provider_state set breaker = 'closed', failures = 0, opened_at = null, window_start = now(), window_count = 0, throttled_until = null
    where provider_id = (select id from integrations.providers where key = 'hackernews')`);
});
afterEach(() => { setEngineForTests(null); setEvidenceSourcesForTests(null); setUseCaseReaderForTests(null); setListenDepsForTests(null); Research.setJobTimingForTests(null); Research.setJobTenantsForTests(null); });

async function prepared() {
  const id = ok(await Research.createExperiment(owner, meta, INPUT as never)).experimentId;
  ok(await Research.prepare(owner, meta, id));
  await Research.prepareNow(t, id);
  return id;
}

describe("listening while the focus group is built", () => {
  it("listens, says so as it goes, and writes people from the voices it heard", async () => {
    process.env.HACKERNEWS_ADAPTER = "live";
    const id = await prepared();
    const g = ok(await Research.focusGroupFor(owner, id));
    expect(g.discussion).toMatchObject({ total: 6, placesText: "forums", basisLabel: "Basic reading (keywords only)" });
    expect(g.discussion!.voices).toBeGreaterThanOrEqual(2);
    expect(g.discussion!.thin).toBe(6 < THIN_BELOW);
    const voiced = g.personas.filter((p) => p.voice);
    expect(voiced.length).toBeGreaterThan(0);
    expect(voiced[0].voice!.quotes.length).toBeGreaterThan(0);
    expect(voiced[0].evidence.some((e) => /What people say in forums/.test(e.title))).toBe(true);
    // Something they criticise is now an objection for at least one person.
    expect(g.personas.some((p) => p.objections.some((x) => /complain about price/.test(x)))).toBe(true);
    const log = ok(await Research.experimentActivity(owner, id)).log.map((l) => l.text).join("\n");
    expect(log).toMatch(/Listening to what people say/);
    expect(log).toMatch(/Found 6 conversations in forums/);
    expect(log.toLowerCase()).not.toMatch(/hacker|algolia/);
  });

  it("listens in the business's own country and language when the platform can", async () => {
    process.env.HACKERNEWS_ADAPTER = "live";
    await prepared();
    expect(hn.length).toBeGreaterThan(0);
    const rows = await db<{ country: string | null }>("select distinct country from research.discussion_items where tenant_id = $1", [t]);
    expect(rows.map((r) => r.country)).toEqual(["United Kingdom"]);
  });

  it("with nothing switched on, it says so and writes from the brief alone", async () => {
    process.env.HACKERNEWS_ADAPTER = "off";
    const id = await prepared();
    const g = ok(await Research.focusGroupFor(owner, id));
    expect(g.discussion).toMatchObject({ total: 0, voices: 0 });
    expect(g.personas.every((p) => p.voice === null)).toBe(true);
    expect(hn).toEqual([]);
  });

  it("raw posts are deleted once their 30 days are up; the summary stays", async () => {
    process.env.HACKERNEWS_ADAPTER = "live";
    const id = await prepared();
    // The app may not change when a post expires; the table owner can (as a month passing would).
    const tableOwner = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await tableOwner.connect();
    try { await tableOwner.query("update research.discussion_items set expires_at = now() - interval '1 minute' where experiment_id = $1", [id]); } finally { await tableOwner.end(); }
    expect(await Research.purgeDiscussions()).toBeGreaterThan(0);
    expect(await db("select 1 from research.discussion_items where experiment_id = $1", [id])).toEqual([]);
    const g = ok(await Research.focusGroupFor(owner, id));
    expect(g.discussion!.total).toBe(6);
    expect(g.personas.filter((p) => p.voice).every((p) => p.voice!.quotes.length === 0)).toBe(true);
  });

  it("after the run, the results page names biases and the limits of what we heard", async () => {
    process.env.HACKERNEWS_ADAPTER = "live";
    const clock = { t: Date.now() };
    setEngineForTests(mockEngine({ now: () => clock.t }));
    const id = ok(await Research.createExperiment(owner, meta, INPUT as never)).experimentId;
    await runToComplete(owner, meta, id, clock);
    const page = ok(await resultsPage(owner, id));
    expect(page.experiment.status).toBe("complete");
    const kinds = page.insights!.limits.map((l) => l.kind);
    expect(kinds).toEqual(expect.arrayContaining(["thin", "basic_reading", "one_country", "agreeable"]));
    expect(page.insights!.improvements.length).toBeGreaterThan(0);
    expect(page.insights!.improvements.length).toBeLessThanOrEqual(3);
    for (const x of page.insights!.improvements) expect(x.forecast.low).toBeLessThanOrEqual(x.forecast.high);
  });
});
