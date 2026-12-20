/**
 * The six-digit code box used by every two-step sign-in, so all roles see the same input (decision 2026-12-11).
 * It keeps digits only and moves focus for the person; the server still checks the code.
 */
import type { InputHTMLAttributes } from "react";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange" | "className" | "style" | "maxLength" | "inputMode" | "autoComplete"> & {
  id: string;
  value: string;
  /** Called with the digits only: anything else typed or pasted is dropped. */
  onChange: (digits: string) => void;
};

/**
 * The 6-digit code box shown after sign-in (two-step setup and code entry) and for the email code at sign-up.
 * One component, so every role sees the super admin console's version: JetBrains Mono (`.num`) at 22px with wide
 * letter spacing, so each digit is easy to check against the authenticator app. Numeric keypad on phones, and
 * `one-time-code` lets the phone offer a code it just received.
 */
export function CodeInput({ id, value, onChange, ...rest }: Props) {
  return (
    <input {...rest} id={id} className="input num" style={{ fontSize: "22px", letterSpacing: ".2em" }} value={value}
      onChange={(e) => onChange(e.target.value.replace(/[^0-9]/g, ""))}
      inputMode="numeric" autoComplete="one-time-code" maxLength={6} spellCheck={false} />
  );
}
