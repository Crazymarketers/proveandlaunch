import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { PasswordInput } from "@/components/ui/PasswordInput";

describe("show-password eye", () => {
  const html = renderToStaticMarkup(<PasswordInput id="p" className="input" value="secret" onChange={() => {}} autoComplete="current-password" aria-describedby="ph" />);

  it("starts hidden, as a password field with the props passed through", () => {
    expect(html).toMatch(/<input[^>]*type="password"/);
    expect(html).toMatch(/<input[^>]*id="p"/);
    expect(html).toMatch(/<input[^>]*autoComplete="current-password"|<input[^>]*autocomplete="current-password"/);
    expect(html).toMatch(/<input[^>]*aria-describedby="ph"/);
  });

  it("has a keyboard-reachable toggle button that never submits the form", () => {
    expect(html).toMatch(/<button[^>]*type="button"/);
    expect(html).not.toMatch(/<button[^>]*tabindex="-1"/i);
  });

  it("names the toggle for screen readers and says whether it is on", () => {
    expect(html).toMatch(/<button[^>]*aria-label="Show password"/);
    expect(html).toMatch(/<button[^>]*aria-pressed="false"/);
    expect(html).toMatch(/<button[^>]*aria-controls="p"/);
  });

  it("keeps the icon out of the accessibility tree", () => {
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
  });
});

describe("every password field on the sign-in and password pages has the eye", () => {
  const files = [
    "app/(auth)/sign-in/BizSignIn.tsx",
    "app/(auth)/staff-sign-in/StaffSignIn.tsx",
    "app/(auth)/sign-up/SignUp.tsx",
    "app/(auth)/invite/[token]/Join.tsx",
    "app/(auth)/reset/[token]/NewPassword.tsx",
    "app/(auth)/ChooseOwnPassword.tsx",
    "components/console/CreateLoginDialog.tsx",
    "app/app/team/TeamView.tsx",
  ];
  it.each(files)("%s uses PasswordInput, not a bare password input", (f) => {
    const src = readFileSync(f, "utf8");
    expect(src).toContain("<PasswordInput");
    expect(src).not.toContain(`type="password"`);
  });
});
