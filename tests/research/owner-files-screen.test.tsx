import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/app/marketing/research/actions", () => ({ deleteMediaAction: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));

import { MediaStorage } from "@/app/app/research/MediaStorage";

/** Multimodal step 6, owner: research files kept, storage used and the date each is deleted. */
const day = (d: string) => new Date(`${d}T12:00:00Z`);
describe("owner's research files", () => {
  it("shows storage used of the allowance and each file's kind, size and delete date, with a named delete", () => {
    const html = renderToStaticMarkup(<MediaStorage quotaBytes={5 * 1024 **3} files={[
      { assetId: "a", kind: "video", bytes: 12 * 1024 ** 2, status: "ready", createdAt: day("2026-12-01"), deleteAfter: day("2027-03-01") },
      { assetId: "b", kind: "audio", bytes: 800 * 1024, status: "refused", createdAt: day("2026-12-02"), deleteAfter: day("2027-03-02") },
    ]} />);
    expect(html).toContain("12.8 MB of 5.00 GB used");
    expect(html).toContain("Video · 12.0 MB");
    expect(html).toContain("deleted on Mar 1, 2027");
    expect(html).toContain("not used: it didn’t pass our checks");
    expect(html).toMatch(/Delete<span class="sr-only"> Video uploaded/);
  });
  it("has an empty state", () => {
    expect(renderToStaticMarkup(<MediaStorage quotaBytes={5 * 1024 ** 3} files={[]} />)).toContain("No files yet");
  });
});
