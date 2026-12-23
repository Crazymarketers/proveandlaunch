import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { CodeInput } from "@/components/ui/CodeInput";
import { LogoField } from "@/app/app/settings/LogoField";

/**
 * The 6-digit code box after sign-in (two-step setup and code entry, and the email code at sign-up) looks the same for
 * every role: the super admin console's version, in JetBrains Mono at 22px with wide letter spacing (person, 2026-12-08).
 */
describe("the shared 6-digit code box", () => {
  const html = renderToStaticMarkup(<CodeInput id="c" value="123" onChange={() => {}} aria-invalid={false} aria-describedby="cx" />);

  it("uses the console's mono code style", () => {
    expect(html).toMatch(/<input[^>]*class="input num"/);
    expect(html).toMatch(/<input[^>]*style="font-size:22px;letter-spacing:.2em"/);
  });

  it("is a numeric one-time-code field of 6 digits, with the label and error links passed through", () => {
    expect(html).toMatch(/<input[^>]*inputMode="numeric"/);
    expect(html).toMatch(/<input[^>]*autoComplete="one-time-code"/);
    expect(html).toMatch(/<input[^>]*maxLength="6"/);
    expect(html).toMatch(/<input[^>]*spellCheck="false"/);
    expect(html).toMatch(/<input[^>]*id="c"/);
    expect(html).toMatch(/<input[^>]*aria-describedby="cx"/);
  });
});

describe("every 6-digit code box on the sign-in pages is the shared one", () => {
  const files = ["app/(auth)/staff-sign-in/StaffSignIn.tsx", "app/(auth)/sign-in/BizSignIn.tsx", "app/(auth)/sign-up/SignUp.tsx"];
  it.each(files)("%s uses CodeInput, not its own code input", (f) => {
    const src = readFileSync(f, "utf8");
    expect(src).toContain("<CodeInput");
    expect(src).not.toContain(`autoComplete="one-time-code"`);
  });
});

describe("Settings → Branding has a place to upload a logo", () => {
  it("offers a PNG, JPEG or WebP file picker with its hint, and no remove button before there's a logo", () => {
    const html = renderToStaticMarkup(<LogoField logo={null} name="Bright Smile" pending={false} error="" onPick={() => {}} onRemove={() => {}} />);
    expect(html).toMatch(/<label[^>]*for="slf"[^>]*>Logo<\/label>/);
    expect(html).toMatch(/<input[^>]*id="slf"[^>]*type="file"|<input[^>]*type="file"[^>]*id="slf"/);
    expect(html).toContain('accept="image/png,image/jpeg,image/webp"');
    expect(html).toContain("100 KB at most");
    expect(html).not.toContain("Remove logo");
  });

  it("shows the current logo with a remove button, and an error linked to the field", () => {
    const html = renderToStaticMarkup(<LogoField logo="data:image/png;base64,AAAA" name="Bright Smile" pending={false} error="Use a PNG, JPEG or WebP image." onPick={() => {}} onRemove={() => {}} />);
    expect(html).toMatch(/<img[^>]*alt="Bright Smile logo"/);
    expect(html).toContain("Remove logo");
    expect(html).toMatch(/<input[^>]*aria-invalid="true"/);
    expect(html).toMatch(/<p class="ferr" id="slfx" role="alert">Use a PNG, JPEG or WebP image.<\/p>/);
  });

  it("is on the Branding tab, and the branded app panel uses the same logo instead of a second picker", () => {
    expect(readFileSync("app/app/settings/SettingsView.tsx", "utf8")).toContain("<LogoField");
    expect(readFileSync("app/app/settings/BrandedAppPanel.tsx", "utf8")).not.toContain(`type="file"`);
  });

  it("the dashboard's 'Add your logo and colour' step opens the Branding tab", () => {
    const src = readFileSync("app/app/page.tsx", "utf8");
    expect(src).toMatch(/\["Add your logo and colour",[^\n]*"\/app\/settings\?tab=branding"/);
  });
});
