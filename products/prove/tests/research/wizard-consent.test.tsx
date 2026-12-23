import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/app/app/research/consent/actions", () => ({ acceptDisclaimer: vi.fn() }));
vi.mock("@/app/marketing/research/actions", () => Object.fromEntries(["saveExperiment", "uploadAdImageAction", "prepareExperiment", "experimentStatus", "focusGroup", "approveGroup", "costEstimate",
  "runExperiment", "cancelExperiment", "experimentProgress", "startMediaUploadAction", "completeMediaUploadAction", "deleteMediaAction", "mediaStatusAction", "mediaEvidenceAction", "startBriefAction",
  "autofillBriefAction", "updateBriefAction", "answerBriefAction", "answerBriefAloudAction", "suggestBriefAction", "briefAction", "setBriefFieldAction", "briefPrefillAction", "experimentActivity"].map((k) => [k, vi.fn()])));

import { NewExperiment } from "@/app/marketing/research/new/NewExperiment";
import { RESEARCH_MODELS } from "@/products/prove/research/models";
import { DISCLAIMER, escapeHtml } from "@/products/prove/disclaimer/text";

/**
 * Regression (Ajibola, 2026-12-09): on the new experiment wizard the AI simulation notice was asked only when the draft was
 * saved, through a link to /marketing/consent (or /app/research/consent). Accepting there sent the person back to an empty
 * wizard: the brief, audience and uploaded ad images were gone. Now it is asked before anything is typed and accepted in
 * place, and a refusal part way shows the notice inside the wizard and saves once accepted.
 */
const limits = { maxExperimentsMonth: 50, maxPersonas: 50, maxRounds: 3, maxAdsPerTest: 6, usedThisMonth: 0, mediaAnalysis: true };
const ad = RESEARCH_MODELS.find((m) => m.key === "ad")!;
const render = (consent: { required: boolean; version: number; changed: boolean }) =>
  renderToStaticMarkup(<NewExperiment model={ad} models={[...RESEARCH_MODELS]} limits={limits} consent={consent} canApprove />);

describe("the AI simulation notice on the new experiment wizard", () => {
  it("is asked before anything is typed, in place, and the brief form waits for it", () => {
    const html = render({ required: true, version: 1, changed: false });
    expect(html).toContain("Before you start");
    expect(html).toContain(escapeHtml(DISCLAIMER.checkbox));
    expect(html).toContain("Accept and continue");
    expect(html).not.toContain('id="f-brief"');
    expect(html).not.toMatch(/href="\/(app\/research|marketing)\/consent/);
  });

  it("says so when the notice has changed since they last accepted", () => {
    expect(render({ required: true, version: 2, changed: true })).toContain("The notice has changed since you last accepted it");
  });

  it("isn't shown again once accepted: the wizard starts on the brief", () => {
    const html = render({ required: false, version: 1, changed: false });
    expect(html).toContain('id="f-brief"');
    expect(html).not.toContain(escapeHtml(DISCLAIMER.checkbox));
  });

  it("never sends the person to another page to accept (that page can't hand back what they typed)", () => {
    const src = readFileSync(join(__dirname, "../../../../app/marketing/research/new/NewExperiment.tsx"), "utf8");
    expect(src).not.toMatch(/\/consent\?next=/);
    expect(src).toContain(`r.field === "consent") { setErr({}); setNeedsConsent("midway"); }`);
    // Accepting part way saves the draft for them: the save is tried again with the form as it is.
    expect(src).toMatch(/if \(was === "midway"\) void next\(\)/);
    const step = readFileSync(join(__dirname, "../../../../components/research/ConsentStep.tsx"), "utf8");
    expect(step).toMatch(/if \(onAccepted\) onAccepted\(\); else router\.push/);
  });
});

describe("when files can't be looked at on this site", () => {
  it("doesn't offer video or sound ads, or file pickers that would never be used", async () => {
    const { ModelInputs, blankInputs } = await import("@/app/marketing/research/new/ModelInputs");
    const caps = { personas: 50, rounds: 3, ads: 5 };
    const m = (k: string) => RESEARCH_MODELS.find((x) => x.key === k)!;
    const off = renderToStaticMarkup(<ModelInputs model={m("ad")} i={blankInputs()} caps={caps} set={() => {}} update={() => {}} media={false} />);
    expect(off).not.toContain(">Video</option>");
    expect(off).not.toContain(">Sound</option>");
    expect(off).toContain(">Image</option>");
    expect(renderToStaticMarkup(<ModelInputs model={m("idea")} i={blankInputs()} caps={caps} set={() => {}} update={() => {}} media={false} />)).not.toContain('type="file"');
    expect(renderToStaticMarkup(<ModelInputs model={m("ad")} i={blankInputs()} caps={caps} set={() => {}} update={() => {}} />)).toContain(">Video</option>");
  });
});

describe("What's happening", () => {
  it("is on the build-and-run screen and the experiment page, and starts by checking", async () => {
    const { WhatsHappening } = await import("@/app/marketing/experiments/WhatsHappening");
    const html = renderToStaticMarkup(<WhatsHappening id="00000000-0000-4000-8000-000000000001" />);
    expect(html).toContain("What’s happening");
    expect(html).toMatch(/role="status"[^>]*>Checking…/);
    const src = (f: string) => readFileSync(join(__dirname, "../../../..", f), "utf8");
    expect(src("app/marketing/experiments/PrepareAndRun.tsx")).toContain("<WhatsHappening id={id}");
    expect(src("app/marketing/experiments/[experimentId]/LiveProgress.tsx")).toContain("<WhatsHappening id={p.id}");
  });
});

describe("Start again with this brief", () => {
  it("puts the brief, audience and ads back; a video ad comes back as a script when files can't be looked at", async () => {
    const { fromSaved } = await import("@/app/marketing/research/new/start-again");
    const { blankInputs } = await import("@/app/marketing/research/new/ModelInputs");
    const saved = { brief: "We place vetted tech talent and virtual assistants with US startups.", audience: { description: "US startup founders", jobTitles: ["Founder", "CTO"] },
      inputs: { goal: "sign_ups", personaCount: 30, rounds: 3, segments: ["Seed stage"], ads: [
        { id: "a", name: "Hire faster", format: "video", headline: "Hire in 72 hours", mediaAssetId: "00000000-0000-4000-8000-000000000009" },
        { id: "b", name: "Image ad", format: "image", body: "Top 1% talent", imageAssetId: "00000000-0000-4000-8000-00000000000a" }] } };
    const r = fromSaved(saved, "ad", blankInputs(), 50, false);
    expect(r.form).toMatchObject({ brief: saved.brief, who: "US startup founders", titles: "Founder, CTO" });
    expect(r.inputs).toMatchObject({ goal: "sign_ups", personas: 30, rounds: 3, segments: "Seed stage" });
    expect(r.inputs.ads.map((a) => [a.name, a.format, a.headline, a.imageAssetId])).toEqual([["Hire faster", "video_script", "Hire in 72 hours", ""], ["Image ad", "image", "", "00000000-0000-4000-8000-00000000000a"]]);
    expect(fromSaved(saved, "ad", blankInputs(), 50, true).inputs.ads[0].format).toBe("video");
  });
});

describe("experiment page after Run experiment (live bug: the cost card stayed and a second press said 'already running')", () => {
  const src = (f: string) => readFileSync(join(__dirname, "../../../..", f), "utf8");
  it("PrepareAndRun hands a started run to the page instead of re-pushing the same URL", () => {
    const s = src("app/marketing/experiments/PrepareAndRun.tsx");
    expect(s).toContain("onStarted ? onStarted() : router.push(");
  });
  it("LiveProgress swaps to live progress at once and follows newer server renders", () => {
    const s = src("app/marketing/experiments/[experimentId]/LiveProgress.tsx");
    expect(s).toContain("onStarted={started}");
    expect(s).toContain("if (initial !== seen) { setSeen(initial); setP(initial); }");
    expect(s).toContain('status: "queued"');
    expect(s).toContain('phase === "cost" ? "Ready to run"');
  });
});
