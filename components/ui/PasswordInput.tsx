/**
 * A password field with a show/hide eye. Starts hidden. The toggle is a real button (never submits the form),
 * keeps one label ("Show password") and reports its state with aria-pressed, so screen readers hear "pressed" when the text is visible.
 */
"use client";
import { useState, type InputHTMLAttributes } from "react";

type Props = Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & { id: string };

/** A password field with a show/hide button. */
export function PasswordInput({ className = "input", ...props }: Props) {
  const [shown, setShown] = useState(false);
  return (
    <span className="pw-wrap">
      <input {...props} className={className} type={shown ? "text" : "password"} spellCheck={false} autoCapitalize="none" autoCorrect="off" />
      <button type="button" className="pw-eye" aria-label="Show password" aria-pressed={shown} aria-controls={props.id}
        title={shown ? "Hide password" : "Show password"} onClick={() => setShown((v) => !v)}>
        <svg className="i" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" />
          <circle cx="12" cy="12" r="3" />
          {shown && <path d="M3 3l18 18" />}
        </svg>
      </button>
    </span>
  );
}
