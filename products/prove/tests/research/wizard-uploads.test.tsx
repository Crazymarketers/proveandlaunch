/**
 * Uploads that finish after the person has moved on (five-product review, 23 Dec 2026). An image upload used to write
 * back the ads as they were when it started, wiping anything typed meanwhile, and going back a step in the middle of a
 * file upload left the file "Uploading" for ever with no way to remove it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { isValidElement, type ReactNode } from "react";

const uploadAdImageAction = vi.fn(), uploadMedia = vi.fn();
vi.mock("@/app/marketing/research/actions", () => ({ uploadAdImageAction: (f: FormData) => uploadAdImageAction(f), mediaStatusAction: vi.fn(), mediaEvidenceAction: vi.fn() }));
vi.mock("@/app/marketing/research/new/fit-ad-image", () => ({ fitAdImage: async (f: File) => f }));
vi.mock("@/app/marketing/research/upload-media", async (orig) => ({ ...(await orig<object>()), uploadMedia: (...a: unknown[]) => uploadMedia(...a) }));

import { ModelInputs, blankInputs, type Inputs } from "@/app/marketing/research/new/ModelInputs";
import { addFiles, type FileRef } from "@/app/marketing/research/new/MediaFiles";
import { RESEARCH_MODELS } from "@/products/prove/research/models";

/** The props of the element with this id in a tree that hasn't been rendered. */
function find(node: ReactNode, id: string): Record<string, unknown> | null {
  if (Array.isArray(node)) { for (const n of node) { const f = find(n, id); if (f) return f; } return null; }
  if (!isValidElement<{ id?: string; children?: ReactNode }>(node)) return null;
  if (node.props.id === id && node.type === "input") return node.props;
  return find(node.props.children, id);
}

beforeEach(() => { uploadAdImageAction.mockReset(); uploadMedia.mockReset(); });

describe("an ad's image upload", () => {
  it("keeps what was typed while it was uploading", async () => {
    let state: Inputs = { ...blankInputs(), ads: blankInputs().ads.map((a) => ({ ...a, format: "image" as const })) };
    let finish: (v: unknown) => void = () => {};
    uploadAdImageAction.mockReturnValue(new Promise((r) => { finish = r; }));
    const tree = ModelInputs({ model: RESEARCH_MODELS.find((m) => m.key === "ad")!, i: state, caps: { personas: 50, rounds: 3, ads: 5 },
      set: (p) => { state = { ...state, ...p }; }, update: (fn) => { state = { ...state, ...fn(state) }; } });
    const input = find(tree, "ad-0-img")!;
    const done = (input.onChange as (e: unknown) => Promise<void>)({ target: { files: [new File(["x"], "a.png", { type: "image/png" })] } });
    await vi.waitFor(() => expect(uploadAdImageAction).toHaveBeenCalled());
    state = { ...state, ads: state.ads.map((a, n) => (n === 0 ? { ...a, headline: "Never miss a call" } : a)) };
    finish({ ok: true, data: { assetId: "asset-1" }, message: "" });
    await done;
    expect(state.ads[0]).toMatchObject({ headline: "Never miss a call", imageAssetId: "asset-1", imageName: "a.png" });
  });
});

describe("a file picker's uploads", () => {
  const video = (name: string) => new File(["x"], name, { type: "video/mp4" });
  it("finish and take the next file even when the step they started on is gone", async () => {
    let files: FileRef[] = [];
    uploadMedia.mockResolvedValueOnce({ ok: true, assetId: "a1" }).mockResolvedValueOnce({ ok: false, error: "The upload stopped part way." });
    await addFiles([video("one.mp4"), video("two.mp4"), video("three.mp4")], { room: 2, kinds: ["video"], update: (fn) => { files = fn(files); } });
    expect(files.map((f) => [f.name, f.status, f.assetId])).toEqual([["one.mp4", "checking", "a1"], ["two.mp4", "failed", null]]);
  });
  it("say which kinds are taken when a file is another kind", async () => {
    let files: FileRef[] = [];
    await addFiles([new File(["x"], "a.pdf", { type: "application/pdf" })], { room: 1, kinds: ["image", "audio"], update: (fn) => { files = fn(files); } });
    expect(files[0]).toMatchObject({ status: "failed", error: "Upload a picture or a sound file." });
    expect(uploadMedia).not.toHaveBeenCalled();
  });
});
