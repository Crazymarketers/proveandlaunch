/**
 * Two-step sign-in status for the settings screens: the shape the server passes in, and the one-line label. Kept out of
 * the "use client" TwoStepOff file so server pages (console, Marketing → My account) can call the label while rendering.
 */

/** What the settings page knows about the person's two-step sign-in (from platform/identity/two-step.ts). */
export type TwoStepView = { on: boolean; required: boolean; why: "role" | "business" | null; recoveryLeft: number };

/** Short status, short enough for a tag at phone width. */
export function twoStepLabel(s: TwoStepView): string {
  if (!s.on) return s.required ? "Off · set up at next sign-in" : "Off";
  return "On · authenticator app";
}

/** The status with how many recovery codes are left, for a line of small text. */
export function twoStepDetail(s: TwoStepView): string {
  return `${twoStepLabel(s)}${s.on && s.recoveryLeft ? ` · ${s.recoveryLeft} recovery code${s.recoveryLeft === 1 ? "" : "s"} left` : ""}`;
}

