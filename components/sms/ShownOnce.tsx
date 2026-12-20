"use client";
/**
 * A secret shown once (an API key, a webhook signing secret, an SMPP password) with a copy button. Shared by the
 * business's Developers page and the console's SMPP & HTTP tab, because both must say the same thing: we keep only a
 * fingerprint, so it can't be shown again.
 */

import { useState } from "react";
import { FormDialog } from "@/components/console/FormDialog";

/** Renders the dialog. `line` says what to do with the secret. */
export function ShownOnce({ title, value, line, onClose }: { title: string; value: string; line: string; onClose: () => void }) {
  const [copied, setCopied] = useState<"" | "yes" | "no">("");
  return (
    <FormDialog eyebrow="Shown once" title={title} verb="I’ve saved it" hideCancel onClose={onClose} onSubmit={async () => { onClose(); }}>
      <div className="field"><label htmlFor="sh-v">Copy it now</label>
        <input id="sh-v" className="input num" readOnly value={value} onFocus={(e) => e.currentTarget.select()} /></div>
      <div><button type="button" className="btn ghost sm" onClick={() => (navigator.clipboard ? navigator.clipboard.writeText(value) : Promise.reject()).then(() => setCopied("yes"), () => setCopied("no"))}>{copied === "yes" ? "Copied" : "Copy"}</button></div>
      <p className="small" aria-live="polite">{copied === "no" ? "Your browser didn’t let us copy it. Select the text above and copy it yourself. " : ""}{line}</p>
    </FormDialog>
  );
}
