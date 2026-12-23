import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/app/marketing/research/actions", () => ({ uploadAdImageAction: vi.fn(), answerBriefAction: vi.fn(), answerBriefAloudAction: vi.fn(), briefAction: vi.fn(), briefPrefillAction: vi.fn(), setBriefFieldAction: vi.fn(), startBriefAction: vi.fn(), suggestBriefAction: vi.fn(), updateBriefAction: vi.fn(), startMediaUploadAction: vi.fn(), completeMediaUploadAction: vi.fn(), mediaStatusAction: vi.fn(), mediaEvidenceAction: vi.fn() }));

import { ModelInputs, blankInputs, checkInputs, toInputs, type Inputs } from "@/app/marketing/research/new/ModelInputs";
import { fileProblem, usable, type FileRef } from "@/app/marketing/research/new/MediaFiles";
import { kindOf, partRanges } from "@/app/marketing/research/upload-media";
import { BriefAssistant, Field } from "@/app/marketing/research/new/BriefAssistant";
import { CreateExperimentSchema } from "@/products/prove/research/types";
import { RESEARCH_MODELS } from "@/products/prove/research/models";

/**
 * Multimodal step 6, the wizard: video and sound ads and the Idea and Reaction tests' own files are uploaded on the
 * Inputs step, followed while they are checked, and sent as file ids the server schema accepts.
 */

const caps = { personas: 50, rounds: 3, ads: 5 };
const A = "00000000-0000-4000-8000-0000000000a1", B = "00000000-0000-4000-8000-0000000000b2";
const file = (assetId: string | null, status: FileRef["status"], kind: FileRef["kind"] = "video"): FileRef => ({ key: assetId ?? "k", name: "launch.mp4", kind, assetId, pct: 100, status });
const model = (k: string) => RESEARCH_MODELS.find((m) => m.key === k)!;
const BASE = { brief: "We sell an AI receptionist that answers missed calls for dental clinics.", audience: { description: "Owners of independent dental clinics" } };

describe("the wizard's files", () => {
  it("a video or sound ad needs its file, finished uploading and not refused", () => {
    const i: Inputs = { ...blankInputs(), ads: [{ ...blankInputs().ads[0], format: "video", file: [] }, { ...blankInputs().ads[1], format: "audio", file: [file(B, "ready", "audio")] }] };
    expect(checkInputs("ad", i, caps)).toBe("Upload the video for “Ad 1”.");
    i.ads[0].file = [file(null, "uploading")];
    expect(checkInputs("ad", i, caps)).toBe("Wait for “launch.mp4” to finish uploading.");
    i.ads[0].file = [file(A, "refused")];
    expect(checkInputs("ad", i, caps)).toMatch(/couldn’t be used/);
    i.ads[0].file = [file(A, "checking")];
    expect(checkInputs("ad", i, caps)).toBeNull();
    const out = toInputs("ad", i) as { ads: { format: string; mediaAssetId?: string; imageAssetId?: string }[] };
    expect(out.ads.map((a) => [a.format, a.mediaAssetId, a.imageAssetId])).toEqual([["video", A, undefined], ["audio", B, undefined]]);
    expect(CreateExperimentSchema.safeParse({ modelType: "ad_test", ...BASE, inputs: out }).success).toBe(true);
  });

  it("Idea and Reaction send their files' ids; Market sends none", () => {
    const i: Inputs = { ...blankInputs(), problem: "Clinics miss calls after hours and lose patients.", price: "99", media: [file(A, "ready", "image"), file(B, "checking")] };
    expect((toInputs("idea", i) as { media: string[] }).media).toEqual([A, B]);
    expect((toInputs("reaction", i) as { media: string[] }).media).toEqual([A, B]);
    expect(toInputs("market", i)).not.toHaveProperty("media");
    expect(CreateExperimentSchema.safeParse({ modelType: "idea_test", ...BASE, inputs: toInputs("idea", { ...i, personas: 24 }) }).success).toBe(true);
    expect(checkInputs("idea", { ...i, media: [file(null, "failed")] }, caps)).toMatch(/couldn’t be used/);
  });

  it("only uploaded files that weren't refused are sent", () => {
    const fs = [file(A, "ready"), file(null, "uploading"), file(B, "refused"), file(null, "failed")];
    expect(usable(fs)).toEqual([A]);
    expect(fileProblem([file(A, "ready")])).toBeNull();
  });

  it("files go up in 8 MB parts, and the kind comes from the browser's type (the server checks the bytes)", () => {
    expect(partRanges(20, 8)).toEqual([[0, 8], [8, 16], [16, 20]]);
    expect(partRanges(8, 8)).toEqual([[0, 8]]);
    expect([kindOf({ type: "video/mp4" }), kindOf({ type: "audio/webm" }), kindOf({ type: "image/png" }), kindOf({ type: "application/pdf" })]).toEqual(["video", "audio", "image", null]);
  });

  it("the Inputs step offers video and sound ads with an upload, and a file picker for Idea and Reaction, not Market", () => {
    const i: Inputs = { ...blankInputs(), ads: [{ ...blankInputs().ads[0], format: "video" }, blankInputs().ads[1]] };
    const ad = renderToStaticMarkup(<ModelInputs model={model("ad")} i={i} caps={caps} set={() => {}} update={() => {}} />);
    expect(ad).toContain(">Video</option>");
    expect(ad).toContain(">Sound</option>");
    expect(ad).toMatch(/id="ad-0-media"[^>]*accept="video\/mp4/);
    expect(ad).toContain("up to 200 MB and 3 minutes");
    expect(renderToStaticMarkup(<ModelInputs model={model("idea")} i={blankInputs()} caps={caps} set={() => {}} update={() => {}} />)).toContain("Pictures, video or sound of it");
    expect(renderToStaticMarkup(<ModelInputs model={model("reaction")} i={blankInputs()} caps={caps} set={() => {}} update={() => {}} />)).toContain("The post, video or recording");
    expect(renderToStaticMarkup(<ModelInputs model={model("market")} i={blankInputs()} caps={caps} set={() => {}} update={() => {}} />)).not.toContain('type="file"');
  });

  it("a ready file shows what we saw and heard, with problems and their times; a refused one says why", () => {
    const ready: FileRef = { ...file(A, "ready"), summary: { title: "Your video (0:30)", snippet: "On screen: \"Never miss a call\".", problems: [{ at: "0:09–0:12", severity: "high", message: "Your brand first appears after 9 seconds." }], limits: [], complete: true } };
    const refused: FileRef = { ...file(B, "refused"), name: "bad.mp4", error: "This file was flagged by our virus scan and has not been used." };
    const html = renderToStaticMarkup(<ModelInputs model={model("idea")} i={{ ...blankInputs(), media: [ready, refused] }} caps={caps} set={() => {}} update={() => {}} />);
    expect(html).toContain("What we saw and heard");
    expect(html).toContain("0:09–0:12");
    expect(html).toContain("flagged by our virus scan");
    expect(html).toContain("Not used");
  });
});

describe("the smart brief panel", () => {
  it("starts with one box: website or business name, then the one brief, then offers suggestions for every step", () => {
    // Ajibola, 2026-12-09: "two briefs". The brief field sits right under the website box; there is no second brief.
    const html = renderToStaticMarkup(<BriefAssistant modelType="ad_test" onUse={() => {}} onPickTest={() => {}} brief="" setBrief={() => {}}><textarea id="f-brief" /></BriefAssistant>);
    expect(html).toContain("Start with your website or business name");
    expect(html).toMatch(/<label for="af-target">Website or business name<\/label>/);
    expect(html).toContain("industry, company size, location and job titles");
    expect(html).toContain(">Fill in my brief<");
    expect(html).toContain("Get suggestions for every step from my brief");
    expect(html.indexOf("af-target")).toBeLessThan(html.indexOf('id="f-brief"'));
    expect(html.indexOf('id="f-brief"')).toBeLessThan(html.indexOf("Get suggestions for every step"));
    expect(html).not.toContain("What your business does");
    expect(html).not.toContain('id="sb-url"');
  });
  it("each suggestion is marked Suggested with where it came from, a rough guess says so, and can be kept or changed", () => {
    const f = { field: "team_size" as const, label: "Team size", suggested: { value: "5–20 staff", sources: ["estimate"], confidence: "low" as const, why: "Typical for clinics" }, sourceLabels: ["Our estimate"], kept: null };
    const html = renderToStaticMarkup(<ul><Field f={f} save={async () => true} /></ul>);
    expect(html).toContain("Suggested");
    expect(html).toContain("From: Our estimate · a rough guess, check it · Typical for clinics");
    expect(html).toContain(">Keep<");
    expect(html).toContain(">Change<");
    const kept = renderToStaticMarkup(<ul><Field f={{ ...f, kept: { value: "12 staff", edited: true } }} save={async () => true} /></ul>);
    expect(kept).toContain("Changed by you");
    expect(kept).toContain("12 staff");
    expect(kept).toContain("Use suggestion");
    expect(kept).not.toContain("From:");
  });
});
