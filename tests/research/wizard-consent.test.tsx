import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/app/app/research/consent/actions", () => ({ acceptDisclaimer: vi.fn() }));
vi.mock("@/app/marketing/research/actions", () => Object.fromEntries(["saveExperiment", "uploadAdImageAction", "prepareExperiment", "experimentStatus", "focusGroup", "approveGroup", "costEstimate",
  "runExperiment", "cancelExperiment", "experimentProgress", "startMediaUploadAction", "completeMediaUploadAction", "deleteMediaAction", "mediaStatusAction", "mediaEvidenceAction", "startBriefAction",
  "autofillBriefAction", "updateBriefAction", "answerBriefAction", "answerBriefAloudAction", "suggestBriefAction", "briefAction", "setBriefFieldAction", "briefPrefillAction"].map((k) => [k, vi.fn()])));

import { NewExperiment } from "@/app/marketing/research/new/NewExperiment";
import { RESEARCH_MODELS } from "@/modules/research/models";
import { DISCLAIMER, escapeHtml } from "@/modules/disclaimer/text";

/**
 * Regression (Ajibola, 2026-12-09): on the new experiment wizard the AI simulation notice was asked only when the draft was
 * saved, through a link to /marketing/consent (or /app/research/consent). Accepting there sent the person back to an empty
 * wizard: the brief, audience and uploaded ad images were gone. Now it is asked before anything is typed and accepted in
 * place, and a refusal part way shows the notice inside the wizard and saves once accepted.
 */
const limits = { maxExperimentsMonth: 50, maxPersonas: 50, maxRounds: 3, maxAdsPerTest: 6, usedThisMonth: 0 };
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
    const src = readFileSync(join(__dirname, "../../app/marketing/research/new/NewExperiment.tsx"), "utf8");
    expect(src).not.toMatch(/\/consent\?next=/);
    expect(src).toContain(`r.field === "consent") { setErr({}); setNeedsConsent("midway"); }`);
    // Accepting part way saves the draft for them: the save is tried again with the form as it is.
    expect(src).toMatch(/if \(was === "midway"\) void next\(\)/);
    const step = readFileSync(join(__dirname, "../../components/research/ConsentStep.tsx"), "utf8");
    expect(step).toMatch(/if \(onAccepted\) onAccepted\(\); else router\.push/);
  });
});
