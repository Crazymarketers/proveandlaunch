import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/app/marketing/research/actions", () => ({}));

/**
 * Live test 2026-12-11 (Reaction model):
 * 1. The person picked several stakeholder groups by kind (customers, media, …) and the room came out as all Customers:
 *    rows with no typed name were dropped, and changing the first row's kind kept its "Customers" name.
 * 2. "Approve focus group" failed and stayed active: the page was opened before a deploy, so its server action ids were
 *    stale ("Server Action unavailable", 409). The page now reloads itself into the new version.
 * 3. A 50-person room was one long list: people are now grouped, counted and shown a few at a time.
 */
describe("every stakeholder group picked is in the room", () => {
  it("a row picked only by kind keeps its kind's name instead of being dropped", async () => {
    const { stakeholderGroups, toInputs } = await import("@/app/marketing/research/new/ModelInputs");
    const rows = [{ kind: "customers", label: "Customers" }, { kind: "media", label: "" }, { kind: "investors", label: " " }, { kind: "other", label: "CEO" }];
    expect(stakeholderGroups(rows).map((r) => r.label)).toEqual(["Customers", "Media", "Investors", "CEO"]);
    const inputs = toInputs("reaction", { stakeholders: rows, channels: [], announcementType: "launch", personas: 20, rounds: 3, media: [], questions: "", segments: "" } as never);
    expect((inputs.stakeholders as { kind: string; label: string }[]).map((s) => s.kind)).toEqual(["customers", "media", "investors", "other"]);
  });

  it("changing a row's kind renames it unless the person typed a name", async () => {
    const { withKind } = await import("@/app/marketing/research/new/ModelInputs");
    expect(withKind({ kind: "customers", label: "Customers" }, "media")).toEqual({ kind: "media", label: "Media" });
    expect(withKind({ kind: "customers", label: "" }, "competitors")).toEqual({ kind: "competitors", label: "Competitors" });
    expect(withKind({ kind: "customers", label: "Church treasurers" }, "communities")).toEqual({ kind: "communities", label: "Church treasurers" });
  });

  it("a new row starts as the next kind not used yet, already named", async () => {
    const { nextStakeholder } = await import("@/app/marketing/research/new/ModelInputs");
    expect(nextStakeholder([{ kind: "customers", label: "Customers" }])).toEqual({ kind: "employees", label: "Staff" });
  });

  it("two rows with the same name both stay, numbered", async () => {
    const { stakeholderGroups } = await import("@/app/marketing/research/new/ModelInputs");
    expect(stakeholderGroups([{ kind: "media", label: "" }, { kind: "media", label: "Media" }]).map((r) => r.label)).toEqual(["Media", "Media 2"]);
  });
});

describe("a page older than the deploy loads the new version", () => {
  it("spots a stale server action answer, and only for server actions", async () => {
    const { isStaleActionResponse, isActionRequest } = await import("@/components/ui/NewVersionReload");
    expect(isStaleActionResponse(409, true, "Server Action unavailable.")).toBe(true);
    expect(isStaleActionResponse(404, true, "Server action not found.")).toBe(true);
    expect(isStaleActionResponse(404, true, "Not found")).toBe(false);
    expect(isStaleActionResponse(409, false, "")).toBe(false);
    expect(isActionRequest({ headers: { "Next-Action": "abc" } })).toBe(true);
    expect(isActionRequest({ headers: new Headers({ "next-action": "abc" }) })).toBe(true);
    expect(isActionRequest({ headers: { Accept: "text/x-component" } })).toBe(false);
    expect(isActionRequest(undefined)).toBe(false);
  });

  it("reloads at most once a minute, so a refusal can't loop", async () => {
    const { mayReload } = await import("@/components/ui/NewVersionReload");
    const m = new Map<string, string>();
    const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    expect(mayReload(100_000, store)).toBe(true);
    expect(mayReload(130_000, store)).toBe(false);
    expect(mayReload(161_000, store)).toBe(true);
  });
});

describe("a big room is grouped, not one long list", () => {
  const person = (n: number, group: string, mindset: string) => ({ id: `p${n}`, label: `${group}, Lagos · ${mindset}`, groupName: group }) as never;
  const people = [...Array.from({ length: 30 }, (_, n) => person(n, "Customers", n % 2 ? "Sceptic" : "Needs proof")), ...Array.from({ length: 20 }, (_, n) => person(100 + n, "Media", "Early adopter"))];

  it("shows each group with its count and mindset mix, collapsed when the room is big", async () => {
    const { PeopleByGroup } = await import("@/app/marketing/experiments/PrepareAndRun");
    const html = renderToStaticMarkup(<PeopleByGroup personas={people} groups={[{ name: "Customers", count: 30 }, { name: "Media", count: 20 }]} row={(p) => <div key={p.id} data-person>{p.label}</div>} />);
    expect(html).toContain("<b>Customers</b>");
    expect(html).toContain("30 people");
    expect(html).toContain("20 people");
    expect(html).toContain("15 needs proof · 15 sceptic");
    expect(html).not.toContain("data-person");
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
  });

  it("a small room opens every group but shows only the first few of each", async () => {
    const { PeopleByGroup, FIRST_SHOWN } = await import("@/app/marketing/experiments/PrepareAndRun");
    const small = people.slice(0, 10);
    const html = renderToStaticMarkup(<PeopleByGroup personas={small} groups={[]} row={(p) => <div key={p.id} data-person>{p.label}</div>} />);
    expect(html.match(/data-person/g)).toHaveLength(FIRST_SHOWN);
    expect(html).toContain("Show all 10");
  });
});
